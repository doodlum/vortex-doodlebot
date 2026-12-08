/**
 * `--keep-downloads`: downloaded archives that outlive `up --fresh`.
 *
 * A fresh profile starts with an empty download folder, so a collection installed on it downloads
 * every archive again (A StoryWealth: 127 GB). For work on collections that has nothing to do with
 * downloading, `up --keep-downloads` makes the working profile's download folder for the game,
 * `live/userData/downloads/<gameId>`, a junction to a folder outside every cache,
 * `<root>/<gameId>` (default root: the game-copy folder's `downloads`). `--fresh` deletes the
 * junction, never what it points to.
 *
 * The archives alone are not enough. On start Vortex registers an archive it has no record of,
 * but without its MD5 or Nexus ids, and a collection matches its downloads by those, so it would
 * download them all again. So the kit keeps what Vortex knew about each archive in an index
 * beside the folder, `<root>/<gameId>.index.json` (not inside it: Vortex deletes every file in a
 * download folder that is not an archive). The index is written before every harness stop
 * (`down`, and `up` stopping its own cache's Vortex) and put back over MCP after the next start.
 */
import fs from "node:fs";
import path from "node:path";

import { readContent, updateContent } from "./content";
import { ConfigError } from "./errors";
import { readJsonFile } from "./jsonFile";
import type { VortexMcpClient } from "./mcpClient";
import { CONTENT_FILE, normalizedPath } from "./paths";

/** The fields of a Vortex download record this module reads. */
export interface DownloadRecord {
  state?: string;
  game?: string | string[];
  localPath?: string;
  size?: number;
  fileMD5?: string;
  modInfo?: Record<string, unknown>;
}

/** What the index keeps of one archive: enough for a collection to match it again. */
export interface KeptDownload {
  localPath: string;
  size?: number;
  fileMD5: string;
  modInfo?: Record<string, unknown>;
}

export interface KeptIndex {
  gameId: string;
  savedAt: string;
  /** By lower-cased file name. */
  files: Record<string, KeptDownload>;
}

/** A game's download folder in a profile: where `downloadPathForGame` resolves by default. */
export function profileDownloadsDir(liveDir: string, gameId: string): string {
  return path.join(liveDir, "userData", "downloads", gameId);
}

export function indexFileOf(folder: string): string {
  return path.join(path.dirname(folder), `${path.basename(folder)}.index.json`);
}

/**
 * The root the flag names: `--keep-downloads=<dir>`, or for a bare `--keep-downloads` the
 * game-copy folder's `downloads`. Undefined when the flag is absent.
 */
export function resolveKeptDownloadsRoot(
  flag: string | boolean | undefined,
  contentFile = CONTENT_FILE,
): string | undefined {
  if (flag === undefined || flag === false) return undefined;
  if (typeof flag === "string") {
    if (flag.trim() === "") throw new ConfigError("--keep-downloads= needs a folder.");
    return path.resolve(flag);
  }
  const copyFolder = readContent(contentFile).copyFolder;
  if (copyFolder === undefined)
    throw new ConfigError(
      "--keep-downloads keeps archives beside the game copies, and no copy folder is stored. " +
        "Store one with `doodlebot game folder <dir>`, or name the folder: --keep-downloads=<dir>.",
    );
  return path.join(copyFolder, "downloads");
}

/** Remember a root in content.json, so `clean` lists it. */
export function recordKeptDownloadsRoot(root: string, contentFile = CONTENT_FILE): void {
  const known = readContent(contentFile).downloadFolders;
  if (known.some((folder) => normalizedPath(folder) === normalizedPath(root))) return;
  updateContent((content) => {
    content.downloadFolders = [...content.downloadFolders, root];
  }, contentFile);
}

function isLink(file: string): boolean {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Make the profile's download folder for `gameId` a junction to `<root>/<gameId>`. Done before
 * Vortex starts, so it registers the kept archives as it starts. A profile that already
 * downloaded into a folder of its own is refused rather than merged: `--fresh` starts it linked.
 */
export function linkKeptDownloads(
  liveDir: string,
  gameId: string,
  root: string,
): { folder: string; created: boolean } {
  const folder = path.join(root, gameId);
  fs.mkdirSync(folder, { recursive: true });
  const link = profileDownloadsDir(liveDir, gameId);
  if (isLink(link)) {
    const target = fs.readlinkSync(link);
    if (normalizedPath(target) === normalizedPath(folder)) return { folder, created: false };
    throw new ConfigError(
      `The working profile keeps its ${gameId} downloads in ${target}, not ${folder}. ` +
        "Add --fresh to start a profile on the new folder.",
    );
  }
  if (fs.existsSync(link)) {
    if (fs.readdirSync(link).length > 0)
      throw new ConfigError(
        `The working profile was started without --keep-downloads and has its own ${gameId} ` +
          "downloads. Add --fresh to start a profile that keeps them.",
      );
    fs.rmdirSync(link);
  }
  fs.mkdirSync(path.dirname(link), { recursive: true });
  // A junction needs no privilege on Windows; elsewhere the type is ignored.
  fs.symlinkSync(folder, link, "junction");
  return { folder, created: true };
}

/** The game download folders of a profile that are kept ones (junctions), with their targets. */
export function linkedDownloadFolders(liveDir: string): { gameId: string; folder: string }[] {
  const downloads = path.join(liveDir, "userData", "downloads");
  let entries: string[];
  try {
    entries = fs.readdirSync(downloads);
  } catch {
    return [];
  }
  return entries
    .filter((name) => isLink(path.join(downloads, name)))
    .map((name) => ({
      gameId: name,
      folder: path.resolve(downloads, fs.readlinkSync(path.join(downloads, name))),
    }));
}

const gamesOf = (record: DownloadRecord): string[] =>
  Array.isArray(record.game) ? record.game : record.game === undefined ? [] : [record.game];

const keyOf = (fileName: string): string => fileName.toLowerCase();

export function readIndex(file: string): KeptIndex | undefined {
  try {
    const value = readJsonFile<KeptIndex>(file);
    return typeof value.files === "object" && value.files !== null ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The index after a stop: every finished download of the game Vortex holds an MD5 for, plus the
 * earlier entries whose archive is still on disk (a crash or a cold start may have left Vortex
 * not knowing some). An archive that is gone leaves the index.
 */
export function buildIndex(
  gameId: string,
  files: Record<string, DownloadRecord>,
  previous: KeptIndex | undefined,
  onDisk: Set<string>,
  now = new Date(),
): KeptIndex {
  const kept: Record<string, KeptDownload> = {};
  for (const [key, entry] of Object.entries(previous?.files ?? {}))
    if (onDisk.has(key)) kept[key] = entry;
  for (const record of Object.values(files)) {
    if (record.state !== "finished" || !gamesOf(record).includes(gameId)) continue;
    if (record.localPath === undefined || record.fileMD5 === undefined) continue;
    const key = keyOf(record.localPath);
    if (!onDisk.has(key)) continue;
    kept[key] = {
      localPath: record.localPath,
      fileMD5: record.fileMD5,
      ...(record.size === undefined ? {} : { size: record.size }),
      ...(record.modInfo === undefined ? {} : { modInfo: record.modInfo }),
    };
  }
  return { gameId, savedAt: now.toISOString(), files: kept };
}

function archivesIn(folder: string): Set<string> {
  try {
    return new Set(
      fs
        .readdirSync(folder, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => keyOf(entry.name)),
    );
  } catch {
    return new Set();
  }
}

async function downloadFiles(mcp: VortexMcpClient): Promise<Record<string, DownloadRecord>> {
  return (
    (await mcp.call<Record<string, DownloadRecord> | null>("vortex_query", {
      path: ["persistent", "downloads", "files"],
    })) ?? {}
  );
}

/**
 * Before a stop: write the index of every kept download folder of the profile. Returns one line
 * per folder for the caller to print.
 */
export async function saveKeptDownloadIndexes(
  mcp: VortexMcpClient,
  liveDir: string,
): Promise<string[]> {
  const linked = linkedDownloadFolders(liveDir);
  if (linked.length === 0) return [];
  const files = await downloadFiles(mcp);
  return linked.map(({ gameId, folder }) => {
    const file = indexFileOf(folder);
    const index = buildIndex(gameId, files, readIndex(file), archivesIn(folder));
    fs.writeFileSync(file, `${JSON.stringify(index, null, 2)}\n`);
    return `kept downloads: saved what Vortex knows of ${String(Object.keys(index.files).length)} archive(s) to ${file}`;
  });
}

/** The Nexus mod id wherever Vortex keeps it (as `lookupFromDownload` reads it). */
function nexusModId(modInfo: Record<string, unknown> | undefined): unknown {
  const info = modInfo as
    | {
        meta?: { details?: { modId?: unknown } };
        nexus?: { ids?: { modId?: unknown } };
        ids?: { modId?: unknown };
      }
    | undefined;
  return info?.meta?.details?.modId ?? info?.nexus?.ids?.modId ?? info?.ids?.modId;
}

/**
 * The records to repair, matched to the index by file name: one Vortex registered without an MD5,
 * and one of the same archive (same MD5) whose Nexus ids it does not have but the index does.
 * Some Vortex versions hash an archive they register; its Nexus lookup can still fail.
 */
export function restorePlan(
  gameId: string,
  files: Record<string, DownloadRecord>,
  index: KeptIndex,
): { id: string; entry: KeptDownload }[] {
  const plan: { id: string; entry: KeptDownload }[] = [];
  for (const [id, record] of Object.entries(files)) {
    if (record.localPath === undefined || !gamesOf(record).includes(gameId)) continue;
    const entry = index.files[keyOf(record.localPath)];
    if (entry === undefined) continue;
    const bare = record.fileMD5 === undefined;
    const missingIds =
      record.fileMD5 === entry.fileMD5 &&
      nexusModId(record.modInfo) === undefined &&
      nexusModId(entry.modInfo) !== undefined;
    if (bare || missingIds) plan.push({ id, entry });
  }
  return plan;
}

/** Index entries whose archive is on disk but which Vortex has not registered yet. */
export function unregistered(
  gameId: string,
  files: Record<string, DownloadRecord>,
  index: KeptIndex,
  onDisk: Set<string>,
): string[] {
  const registered = new Set(
    Object.values(files)
      .filter((record) => gamesOf(record).includes(gameId) && record.localPath !== undefined)
      .map((record) => keyOf(record.localPath!)),
  );
  return Object.keys(index.files).filter((key) => onDisk.has(key) && !registered.has(key));
}

/**
 * After a start: wait for Vortex to register the kept archives, then give each the MD5 and Nexus
 * information it had, so a collection finds them instead of downloading them again.
 */
export async function restoreKeptDownloads(
  mcp: VortexMcpClient,
  liveDir: string,
  gameId: string,
  options: { timeoutMs?: number; report?: (message: string) => void } = {},
): Promise<{ restored: number; unknown: number } | undefined> {
  const report = options.report ?? ((): void => undefined);
  const linked = linkedDownloadFolders(liveDir).find((entry) => entry.gameId === gameId);
  if (linked === undefined) return undefined;
  const onDisk = archivesIn(linked.folder);
  const index = readIndex(indexFileOf(linked.folder)) ?? {
    gameId,
    savedAt: "",
    files: {},
  };
  const deadline = Date.now() + (options.timeoutMs ?? 120_000);
  let files = await downloadFiles(mcp);
  while (unregistered(gameId, files, index, onDisk).length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    files = await downloadFiles(mcp);
  }
  const missing = unregistered(gameId, files, index, onDisk);
  if (missing.length > 0)
    report(
      `kept downloads: Vortex has not registered ${String(missing.length)} kept archive(s) yet (e.g. ${missing[0]!}); they will download again`,
    );
  const plan = restorePlan(gameId, files, index);
  for (const { id, entry } of plan) {
    await mcp.call("vortex_dispatch", { action: "setDownloadHash", args: [id, entry.fileMD5] });
    if (entry.modInfo !== undefined)
      await mcp.call("vortex_dispatch", {
        action: "mergeDownloadModInfo",
        args: [id, entry.modInfo],
      });
  }
  const known = new Set(Object.keys(index.files));
  const unknown = [...onDisk].filter((key) => !known.has(key)).length;
  report(
    `kept downloads: ${linked.folder} holds ${String(onDisk.size)} file(s); gave ${String(plan.length)} back their MD5 and Nexus information` +
      (unknown > 0 ? `; ${String(unknown)} not in the index stay unknown to collections` : ""),
  );
  return { restored: plan.length, unknown };
}

/** For `clean`: each kept game folder under the recorded roots, with its index. */
export function keptDownloadFolders(
  contentFile = CONTENT_FILE,
): { root: string; gameId: string; folder: string; index: string }[] {
  return readContent(contentFile).downloadFolders.flatMap((root) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        const folder = path.join(root, entry.name);
        return { root, gameId: entry.name, folder, index: indexFileOf(folder) };
      });
  });
}
