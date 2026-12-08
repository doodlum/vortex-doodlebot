import { afterEach, describe, expect, it, vi } from "vitest";
import {
  installCollection,
  isTransientDownloadFailure,
  parseRetries,
  type InstallCollectionOptions,
} from "./collections";
import type { VortexMcpClient } from "./mcpClient";

vi.mock("./uiDriver", async (original) => ({
  ...(await original<typeof import("./uiDriver")>()),
  clickByName: vi.fn(async () => undefined),
}));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const REVIEW =
  "Collection installation incompleteIncompleteRevision 2Fixture1 mod could not be installed";
const TIMED_OUT = "Request timed out";

/**
 * A one-member collection installed in passes. Each resume starts the next pass: a failing pass
 * leaves the member's download failed with `cause` and opens the incomplete review; Close ends
 * the review and leaves the driver idle at it, as Vortex's InstallDriver.close does, so the next
 * resume is what the collection page's Resume button sends. A succeeding pass installs it.
 */
function passes(outcomes: Array<{ cause: string } | "installs">) {
  let resumes = 0;
  let runningAt = 0;
  let closed = false;
  const resumedAt: number[] = [];
  const closedAt: number[] = [];
  const failedDownloads: Array<{ downloadId: string; reference: string; cause: string }> = [];
  const outcome = () => outcomes[Math.min(resumes, outcomes.length) - 1];
  const settled = () => resumes > 0 && Date.now() >= runningAt + 1_000;
  const installed = () => settled() && outcome() === "installs";
  const reviewOpen = () => settled() && outcome() !== "installs" && !closed;
  const mod = {
    id: "pinned",
    type: "collection",
    attributes: { collectionSlug: "wanted", revisionNumber: 2 },
    rules: [{ type: "requires", reference: { tag: "required" } }],
  };
  const call = vi.fn(async (tool: string, args?: Record<string, unknown>) => {
    // A failing pass records its failed transfer once it settles.
    const current = outcome();
    if (settled() && current !== undefined && current !== "installs") {
      const downloadId = `download-${String(resumes)}`;
      if (!failedDownloads.some((failure) => failure.downloadId === downloadId))
        failedDownloads.push({ downloadId, reference: "required", cause: current.cause });
    }
    if (tool === "nexus_auth_status") return { oauthPresent: true, oauthRefreshable: true };
    if (tool === "list_notifications") return [];
    if (tool === "collection_download_failures") return installed() ? [] : failedDownloads;
    if (tool === "vortex_query") {
      if (args?.selector === "activeGameId") return "skyrimse";
      const route = ((args?.path ?? []) as string[]).join("/");
      if (route.endsWith("isPremium")) return true;
      if (route.endsWith("maxParallelDownloads")) return 10;
      return { pinned: mod };
    }
    if (tool === "vortex_dispatch") {
      if (args?.action === "resume-collection") {
        resumes += 1;
        runningAt = Date.now();
        resumedAt.push(runningAt);
        closed = false;
      }
      return;
    }
    if (tool === "collection_status")
      return [
        {
          collectionModId: "pinned",
          required: 1,
          satisfied: installed() ? 1 : 0,
          complete: installed(),
          unsatisfied: installed() ? [] : [{ reference: "required" }],
          optional: 0,
          optionalSelected: 0,
          optionalIgnored: 0,
          optionalSatisfied: 0,
        },
      ];
    if (tool === "collection_install_state") {
      const idle = resumes === 0 || closed;
      return {
        driver: {
          found: true,
          step: resumes === 0 ? "prepare" : "review",
          collectionId: idle ? undefined : "pinned",
          lastCollectionId: "pinned",
          preparing: false,
          postprocessing: false,
          installDone: closed,
        },
        session: {
          collectionId: "pinned",
          gameId: "skyrimse",
          statusCounts: !settled()
            ? { pending: 1 }
            : outcome() === "installs"
              ? { installed: 1 }
              : { failed: 1 },
          outstanding: [],
        },
        dialogs: reviewOpen()
          ? [{ collectionId: "pinned", via: "driver", step: "review", text: REVIEW }]
          : [],
      };
    }
    const dialogs = reviewOpen()
      ? [
          {
            text: REVIEW,
            tree: [
              { ref: "view", role: "button", name: "View failed mods" },
              { ref: "close", role: "button", name: "Close" },
            ],
          },
        ]
      : [];
    if (tool === "ui_active_dialogs") return dialogs.map((d) => d.text);
    if (tool === "ui_snapshot") {
      const dialog =
        args?.selector === '[role="dialog"]' ? dialogs[Number(args.index ?? 0)] : undefined;
      if (args?.selector !== undefined && dialog === undefined)
        throw new Error(`No element matches selector ${String(args.selector)}`);
      return {
        generation: 1,
        title: "Fixture",
        viewport: { width: 800, height: 600 },
        nodeCount: dialog?.tree.length ?? 0,
        truncated: false,
        activeDialogs: dialog === undefined ? dialogs.map((d) => d.text) : [],
        rootText: dialog?.text ?? "",
        tree: dialog?.tree ?? [],
      };
    }
    if (tool === "ui_click") {
      if (args?.ref === "close") {
        closed = true;
        closedAt.push(Date.now());
        return { name: "Close", role: "button" };
      }
      return { name: "View failed mods", role: "button" };
    }
    throw new Error(`Unexpected tool ${tool}`);
  });
  return {
    mcp: { call } as unknown as VortexMcpClient,
    call,
    resumedAt,
    closedAt,
    clicks: () => call.mock.calls.filter(([tool]) => tool === "ui_click").map(([, a]) => a?.ref),
  };
}

async function install(
  fake: ReturnType<typeof passes>,
  options: Partial<InstallCollectionOptions> = {},
) {
  vi.useFakeTimers();
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(
      JSON.stringify({
        data: {
          collection: {
            id: 1,
            name: "Fixture",
            currentRevision: { id: 2, revisionNumber: 2, modCount: 1 },
          },
          requested: { id: 2, revisionNumber: 2, modCount: 1 },
        },
      }),
    ),
  );
  const progress: string[] = [];
  const outcome = installCollection(
    fake.mcp,
    "nxm://skyrimspecialedition/collections/wanted/revisions/2",
    {
      autoAnswer: true,
      warningsAsErrors: false,
      optionalMods: "skip",
      timeoutMs: 10 * 60_000,
      onProgress: (message) => progress.push(message),
      verifyCompletion: async () => undefined,
      ...options,
    },
  ).then(
    (value) => ({ value, error: undefined }),
    (error: unknown) => ({ value: undefined, error }),
  );
  await vi.advanceTimersByTimeAsync(300_000);
  return { ...(await outcome), progress };
}

describe("collection retries a member that failed to download transiently", () => {
  it("closes the review, waits 30 s, resumes once, and reports the member it recovered", async () => {
    const fake = passes([{ cause: TIMED_OUT }, "installs"]);
    const { value, error, progress } = await install(fake);

    expect(error).toBeUndefined();
    expect(value?.complete).toBe(true);
    expect(value?.retries).toEqual([
      {
        pass: 1,
        outcome: "recovered",
        members: [{ reference: "required", cause: TIMED_OUT, outcome: "installed" }],
      },
    ]);
    // The failure stays on record as a warning, and the review is answered once.
    expect(value?.warnings.some((w) => w.message.includes("required"))).toBe(true);
    expect(fake.clicks()).toEqual(["close"]);
    expect(fake.resumedAt).toHaveLength(2);
    expect(fake.resumedAt[1]! - fake.closedAt[0]!).toBeGreaterThanOrEqual(30_000);
    expect(progress).toContain(
      `retry 1/1 in 30s: 1 members failed transiently (${TIMED_OUT}): required`,
    );
    expect(progress).toContain("retried required: installed");
  });

  it("reports the failure after the last pass, with what each member came to", async () => {
    const fake = passes([{ cause: TIMED_OUT }, { cause: TIMED_OUT }, "installs"]);
    const { error, progress } = await install(fake);

    expect(String(error)).toMatch(
      /installation incomplete: 0\/1 required members[\s\S]*Retries: the limit of 1 pass\(es\) is used\./,
    );
    expect(progress).toContain(`still failed: required: ${TIMED_OUT}`);
    expect(fake.resumedAt).toHaveLength(2);
    expect(fake.clicks()).toEqual(["close", "close"]);
  });

  it("runs as many passes as --retries allows", async () => {
    const fake = passes([{ cause: TIMED_OUT }, { cause: "ECONNRESET" }, "installs"]);
    const { value, progress } = await install(fake, { retries: 2, retryDelayMs: 5_000 });

    expect(value?.complete).toBe(true);
    expect(value?.retries.map((pass) => pass.outcome)).toEqual(["still failed", "recovered"]);
    // The first pass's failed record stays in Vortex, so both causes are named.
    expect(progress).toContain(
      `retry 2/2 in 5s: 1 members failed transiently (${TIMED_OUT}; ECONNRESET): required`,
    );
    expect(fake.resumedAt).toHaveLength(3);
  });

  it.each([
    {
      name: "a failure that is not transient",
      outcomes: [{ cause: "HTTP (404) - Not Found" }, "installs" as const],
      options: {},
      why: /Retries: none, because not every failed member failed to download transiently: required \(HTTP \(404\) - Not Found\)/,
    },
    {
      name: "--retries 0",
      outcomes: [{ cause: TIMED_OUT }, "installs" as const],
      options: { retries: 0 },
      why: /Retries: off \(--retries 0\)\./,
    },
  ])("does not retry $name, and says why", async ({ outcomes, options, why }) => {
    const fake = passes(outcomes);
    const { error, value } = await install(fake, options);

    expect(value).toBeUndefined();
    expect(String(error)).toMatch(/installation incomplete: 0\/1 required members/);
    expect(String(error)).toMatch(why);
    expect(fake.resumedAt).toHaveLength(1);
  });

  it("does not retry with --warnings-as-errors, which fails on the first warning", async () => {
    const fake = passes([{ cause: TIMED_OUT }, "installs"]);
    const { error } = await install(fake, { warningsAsErrors: true });

    expect(error).toBeDefined();
    expect(fake.resumedAt).toHaveLength(1);
  });
});

describe("isTransientDownloadFailure", () => {
  it.each([
    TIMED_OUT,
    "Timeout awaiting 'socket' for 15000ms",
    "ETIMEDOUT",
    "read ECONNRESET",
    "connect ECONNREFUSED 1.2.3.4:443",
    "socket hang up",
    "HTTP (503) - Service Unavailable",
    "HTTP (429) - Too Many Requests",
    "502 Bad Gateway",
  ])("retries %s", (cause) => expect(isTransientDownloadFailure(cause)).toBe(true));

  it.each([
    undefined,
    "HTTP (404) - Not Found",
    "HTTP (403) - Forbidden",
    "Download was canceled by the user",
    "File hash mismatch",
    "download failed, cause unknown",
  ])("does not retry %s", (cause) => expect(isTransientDownloadFailure(cause)).toBe(false));
});

describe("parseRetries", () => {
  it("takes a whole number, and leaves the default when absent", () => {
    expect(parseRetries(undefined)).toBeUndefined();
    expect(parseRetries("0")).toBe(0);
    expect(parseRetries("3")).toBe(3);
    expect(() => parseRetries("-1")).toThrow(/whole number/);
    expect(() => parseRetries(true)).toThrow(/whole number/);
  });
});
