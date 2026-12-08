import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { updateContent } from "./content";
import { cleanCommand } from "./diskUse";
import {
  buildIndex,
  indexFileOf,
  keptDownloadFolders,
  linkKeptDownloads,
  linkedDownloadFolders,
  profileDownloadsDir,
  readIndex,
  recordKeptDownloadsRoot,
  resolveKeptDownloadsRoot,
  restoreKeptDownloads,
  restorePlan,
  saveKeptDownloadIndexes,
  type DownloadRecord,
  type KeptIndex,
} from "./keptDownloads";
import type { VortexMcpClient } from "./mcpClient";

let root: string;
let live: string;
let kept: string;
let contentFile: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "kept-downloads-"));
  live = path.join(root, "cache", "live");
  kept = path.join(root, "copies", "downloads");
  contentFile = path.join(root, "content.json");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function write(file: string, text = "archive"): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

/** A fake MCP client: `files` is what Vortex holds; dispatches are recorded and applied. */
function fakeVortex(files: Record<string, DownloadRecord>) {
  const dispatched: { action: string; args: unknown[] }[] = [];
  const call = vi.fn(async (tool: string, args: Record<string, unknown>) => {
    if (tool === "vortex_query") return files;
    if (tool === "vortex_dispatch") {
      const { action, args: list } = args as { action: string; args: unknown[] };
      dispatched.push({ action, args: list });
      const id = list[0] as string;
      if (action === "setDownloadHash") files[id] = { ...files[id], fileMD5: list[1] as string };
      if (action === "mergeDownloadModInfo")
        files[id] = {
          ...files[id],
          modInfo: { ...files[id]?.modInfo, ...(list[1] as Record<string, unknown>) },
        };
      return null;
    }
    throw new Error(`unexpected tool ${tool}`);
  });
  return { mcp: { call } as unknown as VortexMcpClient, dispatched, files };
}

describe("resolveKeptDownloadsRoot", () => {
  it("is off without the flag", () => {
    expect(resolveKeptDownloadsRoot(undefined, contentFile)).toBeUndefined();
  });

  it("defaults to the game-copy folder's downloads", () => {
    updateContent((content) => {
      content.copyFolder = path.join(root, "copies");
    }, contentFile);
    expect(resolveKeptDownloadsRoot(true, contentFile)).toBe(kept);
  });

  it("refuses the bare flag when no copy folder is stored, naming both ways out", () => {
    expect(() => resolveKeptDownloadsRoot(true, contentFile)).toThrow(
      /doodlebot game folder <dir>.*--keep-downloads=<dir>/,
    );
  });

  it("takes a folder given with =", () => {
    expect(resolveKeptDownloadsRoot(path.join(root, "x"), contentFile)).toBe(path.join(root, "x"));
  });
});

describe("linkKeptDownloads", () => {
  it("makes the profile's game download folder a junction to <root>/<gameId>", () => {
    const result = linkKeptDownloads(live, "fallout4", kept);
    expect(result).toEqual({ folder: path.join(kept, "fallout4"), created: true });
    const link = profileDownloadsDir(live, "fallout4");
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    write(path.join(link, "a.7z"));
    expect(fs.existsSync(path.join(kept, "fallout4", "a.7z"))).toBe(true);
    expect(linkedDownloadFolders(live)).toEqual([
      { gameId: "fallout4", folder: path.join(kept, "fallout4") },
    ]);
  });

  it("is idempotent on a profile already linked to the same folder", () => {
    linkKeptDownloads(live, "fallout4", kept);
    expect(linkKeptDownloads(live, "fallout4", kept).created).toBe(false);
  });

  it("replaces an empty folder of the profile's own", () => {
    fs.mkdirSync(profileDownloadsDir(live, "fallout4"), { recursive: true });
    expect(linkKeptDownloads(live, "fallout4", kept).created).toBe(true);
  });

  it("refuses a profile that downloaded into its own folder, asking for --fresh", () => {
    write(path.join(profileDownloadsDir(live, "fallout4"), "own.7z"));
    expect(() => linkKeptDownloads(live, "fallout4", kept)).toThrow(/Add --fresh/);
  });

  it("refuses a profile linked to another folder", () => {
    linkKeptDownloads(live, "fallout4", kept);
    expect(() => linkKeptDownloads(live, "fallout4", path.join(root, "other"))).toThrow(
      /Add --fresh/,
    );
  });

  it("a --fresh reset (recursive remove of the profile) leaves the kept archives", () => {
    linkKeptDownloads(live, "fallout4", kept);
    write(path.join(kept, "fallout4", "a.7z"));
    fs.rmSync(live, { recursive: true, force: true });
    expect(fs.existsSync(path.join(kept, "fallout4", "a.7z"))).toBe(true);
  });
});

describe("the index", () => {
  const finished = (localPath: string, md5: string, game = "fallout4"): DownloadRecord => ({
    state: "finished",
    game: [game],
    localPath,
    size: 7,
    fileMD5: md5,
    modInfo: { nexus: { ids: { modId: 1, fileId: 2 } } },
  });

  it("keeps finished downloads of the game that are on disk, with MD5 and Nexus info", () => {
    const index = buildIndex(
      "fallout4",
      {
        a: finished("A.7z", "aaa"),
        b: finished("gone.7z", "bbb"),
        c: finished("other.7z", "ccc", "skyrimse"),
        d: { ...finished("partial.7z", "ddd"), state: "paused" },
        e: { state: "finished", game: ["fallout4"], localPath: "nohash.7z" },
      },
      undefined,
      new Set(["a.7z", "partial.7z", "nohash.7z", "other.7z"]),
    );
    expect(Object.keys(index.files)).toEqual(["a.7z"]);
    expect(index.files["a.7z"]).toMatchObject({ localPath: "A.7z", fileMD5: "aaa", size: 7 });
  });

  it("keeps earlier entries whose archive is still on disk and drops those that are gone", () => {
    const previous: KeptIndex = {
      gameId: "fallout4",
      savedAt: "",
      files: {
        "old.7z": { localPath: "old.7z", fileMD5: "o" },
        "deleted.7z": { localPath: "deleted.7z", fileMD5: "d" },
      },
    };
    const index = buildIndex("fallout4", {}, previous, new Set(["old.7z"]));
    expect(Object.keys(index.files)).toEqual(["old.7z"]);
  });

  it("restores only downloads Vortex registered without an MD5, matched by file name", () => {
    const index: KeptIndex = {
      gameId: "fallout4",
      savedAt: "",
      files: { "a.7z": { localPath: "A.7z", fileMD5: "aaa" } },
    };
    const plan = restorePlan(
      "fallout4",
      {
        scanned: { state: "finished", game: ["fallout4"], localPath: "a.7z" },
        known: { state: "finished", game: ["fallout4"], localPath: "a.7z", fileMD5: "aaa" },
        other: { state: "finished", game: "skyrimse", localPath: "a.7z" },
      },
      index,
    );
    expect(plan.map((entry) => entry.id)).toEqual(["scanned"]);
  });

  it("also restores Nexus ids Vortex lacks for the same archive, never for another one", () => {
    const ids = { nexus: { ids: { modId: 1, fileId: 2 } } };
    const index: KeptIndex = {
      gameId: "fallout4",
      savedAt: "",
      files: {
        "a.7z": { localPath: "a.7z", fileMD5: "aaa", modInfo: ids },
        "b.7z": { localPath: "b.7z", fileMD5: "bbb", modInfo: ids },
        "c.7z": { localPath: "c.7z", fileMD5: "ccc", modInfo: ids },
      },
    };
    const plan = restorePlan(
      "fallout4",
      {
        hashedNoIds: { game: ["fallout4"], localPath: "a.7z", fileMD5: "aaa", modInfo: {} },
        complete: { game: ["fallout4"], localPath: "b.7z", fileMD5: "bbb", modInfo: ids },
        otherFile: { game: ["fallout4"], localPath: "c.7z", fileMD5: "zzz" },
      },
      index,
    );
    expect(plan.map((entry) => entry.id)).toEqual(["hashedNoIds"]);
  });
});

describe("save at stop, restore at start", () => {
  it("round-trips MD5 and Nexus info from one profile to the next fresh one", async () => {
    linkKeptDownloads(live, "fallout4", kept);
    write(path.join(kept, "fallout4", "Mod A-1-2.7z"));
    const before = fakeVortex({
      x1: {
        state: "finished",
        game: ["fallout4"],
        localPath: "Mod A-1-2.7z",
        size: 7,
        fileMD5: "aaa",
        modInfo: { nexus: { ids: { modId: 1, fileId: 2 } }, referenceTag: "t" },
      },
    });
    const lines = await saveKeptDownloadIndexes(before.mcp, live);
    expect(lines[0]).toMatch(/1 archive\(s\)/);
    const indexFile = indexFileOf(path.join(kept, "fallout4"));
    expect(indexFile).toBe(path.join(kept, "fallout4.index.json"));
    expect(readIndex(indexFile)?.files["mod a-1-2.7z"]?.fileMD5).toBe("aaa");

    // --fresh: a new profile, linked again; Vortex registers the archive under a new id, bare.
    fs.rmSync(live, { recursive: true, force: true });
    linkKeptDownloads(live, "fallout4", kept);
    const after = fakeVortex({
      y9: { state: "finished", game: ["fallout4"], localPath: "Mod A-1-2.7z", size: 7 },
    });
    const messages: string[] = [];
    const result = await restoreKeptDownloads(after.mcp, live, "fallout4", {
      report: (m) => messages.push(m),
    });
    expect(result).toEqual({ restored: 1, unknown: 0 });
    expect(after.dispatched.map((d) => d.action)).toEqual([
      "setDownloadHash",
      "mergeDownloadModInfo",
    ]);
    expect(after.files.y9).toMatchObject({
      fileMD5: "aaa",
      modInfo: { nexus: { ids: { modId: 1, fileId: 2 } }, referenceTag: "t" },
    });
    expect(messages.at(-1)).toMatch(/gave 1 back their MD5/);
  });

  it("waits for Vortex to register the kept archives before restoring", async () => {
    linkKeptDownloads(live, "fallout4", kept);
    write(path.join(kept, "fallout4", "a.7z"));
    fs.writeFileSync(
      path.join(kept, "fallout4.index.json"),
      JSON.stringify({
        gameId: "fallout4",
        savedAt: "",
        files: { "a.7z": { localPath: "a.7z", fileMD5: "aaa" } },
      }),
    );
    const vortex = fakeVortex({});
    let queries = 0;
    const call = vortex.mcp.call as unknown as ReturnType<typeof vi.fn>;
    const inner = call.getMockImplementation()!;
    call.mockImplementation(async (tool: string, args: Record<string, unknown>) => {
      if (tool === "vortex_query" && ++queries === 2)
        vortex.files.late = { state: "finished", game: ["fallout4"], localPath: "a.7z" };
      return inner(tool, args);
    });
    const result = await restoreKeptDownloads(vortex.mcp, live, "fallout4", { timeoutMs: 5000 });
    expect(result?.restored).toBe(1);
    expect(vortex.files.late?.fileMD5).toBe("aaa");
  });

  it("does nothing for a profile without kept downloads", async () => {
    const vortex = fakeVortex({});
    expect(await restoreKeptDownloads(vortex.mcp, live, "fallout4")).toBeUndefined();
    expect(await saveKeptDownloadIndexes(vortex.mcp, live)).toEqual([]);
    expect(vortex.mcp.call).not.toHaveBeenCalled();
  });
});

describe("clean and kept downloads", () => {
  beforeEach(() => {
    recordKeptDownloadsRoot(kept, contentFile);
    recordKeptDownloadsRoot(kept, contentFile);
    write(path.join(kept, "fallout4", "a.7z"), "x".repeat(2048));
    write(path.join(kept, "fallout4.index.json"), "{}");
  });
  const deps = () => ({
    artifactDir: path.join(root, "artifacts"),
    cacheDir: path.join(root, "cache"),
    releasesDir: path.join(root, "releases"),
    contentFile,
    running: () => undefined,
  });

  it("records a root once", () => {
    expect(keptDownloadFolders(contentFile).map((k) => k.folder)).toEqual([
      path.join(kept, "fallout4"),
    ]);
  });

  it("lists them with their size and keeps them with --yes alone", () => {
    const result = cleanCommand({ yes: true }, deps());
    expect(result.text).toMatch(/Kept downloads \(.*deleted only with --downloads --yes\)/);
    expect(result.text).toContain(path.join(kept, "fallout4"));
    expect(fs.existsSync(path.join(kept, "fallout4", "a.7z"))).toBe(true);
  });

  it("deletes them and their index with --downloads --yes", () => {
    const result = cleanCommand({ yes: true, downloads: true }, deps());
    expect(result.text).toMatch(/Deleted 1 item/);
    expect(fs.existsSync(path.join(kept, "fallout4"))).toBe(false);
    expect(fs.existsSync(path.join(kept, "fallout4.index.json"))).toBe(false);
  });

  it("refuses --downloads while a harness Vortex runs", () => {
    expect(() =>
      cleanCommand(
        { yes: true, downloads: true },
        {
          ...deps(),
          running: () =>
            ({
              pid: 42,
              cacheDir: path.join(root, "c"),
              userDataDir: path.join(root, "c"),
            }) as never,
        },
      ),
    ).toThrow(/doodlebot down/);
    expect(fs.existsSync(path.join(kept, "fallout4", "a.7z"))).toBe(true);
  });
});
