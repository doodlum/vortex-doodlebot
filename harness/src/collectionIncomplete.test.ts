import { afterEach, expect, it, vi } from "vitest";
import { installCollection } from "./collections";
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
const TOOLS =
  "Tool not foundThe collection you just installed set up tools to be run from the dashboard, " +
  "however not all were found locally.";

/**
 * A collection whose one required member failed to download, as CMTY-410's run met it: Vortex
 * opens the incomplete review (Close disabled while it finalizes) with "Tool not found" above
 * it. `collection` must report the failure from the open review, and only then close it.
 */
it.each([
  { finalizingMs: 0, downloadFailed: true, name: "Close enabled at once" },
  { finalizingMs: 9_000, downloadFailed: true, name: "Close disabled while Vortex finalizes" },
  { finalizingMs: 0, downloadFailed: false, name: "no download failure holding the watcher" },
])(
  "reports the incomplete install, then closes its review and continues past missing tools: $name",
  async ({ finalizingMs, downloadFailed }) => {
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
    const mod = {
      id: "pinned",
      type: "collection",
      attributes: { collectionSlug: "wanted", revisionNumber: 2 },
      rules: [{ type: "requires", reference: { tag: "required" } }],
    };
    let runningAt: number | undefined;
    const clicked: string[] = [];
    let seenByPoll = false;
    let closedAfterPoll: boolean | undefined;
    const reviewOpen = () =>
      runningAt !== undefined && Date.now() >= runningAt + 1_000 && !clicked.includes("close");
    const toolsOpen = () => reviewOpen() && !clicked.includes("continue");
    const finalizing = () => runningAt !== undefined && Date.now() < runningAt + finalizingMs;
    const open = () => [
      ...(reviewOpen()
        ? [
            {
              text: REVIEW,
              tree: [
                { ref: "view", role: "button", name: "View failed mods", disabled: finalizing() },
                { ref: "close", role: "button", name: "Close", disabled: finalizing() },
              ],
            },
          ]
        : []),
      ...(toolsOpen()
        ? [{ text: TOOLS, tree: [{ ref: "continue", role: "button", name: "Continue" }] }]
        : []),
    ];
    const call = vi.fn(async (tool: string, args?: Record<string, unknown>) => {
      if (tool === "nexus_auth_status") return { oauthPresent: true, oauthRefreshable: true };
      if (tool === "list_notifications") return [];
      if (tool === "collection_download_failures")
        return runningAt === undefined || !downloadFailed
          ? []
          : [{ downloadId: "failed", reference: "required" }];
      if (tool === "list_dialogs")
        return toolsOpen()
          ? [{ id: "1", title: "Tool not found", message: "FO4Edit\nBodySlide", actions: [] }]
          : [];
      if (tool === "vortex_query") {
        if (args?.selector === "activeGameId") return "skyrimse";
        const route = ((args?.path ?? []) as string[]).join("/");
        if (route.endsWith("isPremium")) return true;
        if (route.endsWith("maxParallelDownloads")) return 10;
        return { pinned: mod };
      }
      if (tool === "vortex_dispatch") {
        if (args?.action === "resume-collection") runningAt = Date.now();
        return;
      }
      if (tool === "collection_status") {
        if (reviewOpen()) seenByPoll = true;
        return [
          {
            collectionModId: "pinned",
            required: 1,
            satisfied: 0,
            complete: false,
            optional: 0,
            optionalSelected: 0,
            optionalIgnored: 0,
            optionalSatisfied: 0,
            unsatisfied: [{ reference: "required" }],
          },
        ];
      }
      if (tool === "collection_install_state")
        return {
          driver: {
            found: true,
            step: runningAt === undefined ? "prepare" : "review",
            collectionId: runningAt === undefined ? undefined : "pinned",
            lastCollectionId: "pinned",
            preparing: false,
            postprocessing: finalizing(),
            installDone: false,
          },
          session: {
            collectionId: "pinned",
            gameId: "skyrimse",
            statusCounts: runningAt === undefined ? { pending: 1 } : { failed: 1 },
            outstanding: [],
          },
          dialogs: reviewOpen()
            ? [{ collectionId: "pinned", via: "driver", step: "review", text: REVIEW }]
            : [],
        };
      if (tool === "ui_active_dialogs") return open().map((d) => d.text);
      if (tool === "ui_snapshot") {
        const dialogs = open();
        if (args?.selector === undefined)
          return {
            generation: 1,
            title: "Fixture",
            viewport: { width: 800, height: 600 },
            nodeCount: 0,
            truncated: false,
            activeDialogs: dialogs.map((d) => d.text),
            tree: [],
          };
        const dialog =
          args.selector === '[role="dialog"]' ? dialogs[Number(args.index ?? 0)] : undefined;
        if (dialog === undefined)
          throw new Error(`No element matches selector ${String(args.selector)}`);
        return {
          generation: 1,
          title: "Fixture",
          viewport: { width: 800, height: 600 },
          nodeCount: dialog.tree.length,
          truncated: false,
          activeDialogs: [],
          rootText: dialog.text,
          tree: dialog.tree,
        };
      }
      if (tool === "ui_click") {
        const ref = String(args?.ref);
        if (ref === "close") closedAfterPoll = seenByPoll;
        clicked.push(ref);
        return {
          name: { view: "View failed mods", close: "Close", continue: "Continue" }[ref],
          role: "button",
        };
      }
      throw new Error(`Unexpected tool ${tool}`);
    });
    const progress: string[] = [];
    const outcome = installCollection(
      { call } as unknown as VortexMcpClient,
      "nxm://skyrimspecialedition/collections/wanted/revisions/2",
      {
        autoAnswer: true,
        warningsAsErrors: false,
        optionalMods: "skip",
        timeoutMs: 60_000,
        onProgress: (message) => progress.push(message),
        verifyCompletion: async () => undefined,
      },
    ).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    await vi.advanceTimersByTimeAsync(30_000);
    const result = await outcome;

    expect(result).toHaveProperty("error");
    // Nothing here is a transient download failure, so no retry pass runs, and the error says why.
    expect(String("error" in result && result.error)).toMatch(
      new RegExp(
        "Vortex reports Collection installation incomplete: 0/1 required members[\\s\\S]*" +
          "Retries: none, because not every failed member failed to download transiently: " +
          (downloadFailed
            ? "required \\(download failed, cause unknown\\)"
            : "required \\(install failed, no failed download\\)"),
      ),
    );
    // Closed once, by the coordinator, after the completion poll read the failure from it.
    expect(clicked.filter((ref) => ref === "close")).toHaveLength(1);
    expect(closedAfterPoll).toBe(true);
    expect(clicked).not.toContain("view");
    // Answered although a member download failed, which holds every other dialog.
    expect(clicked).toContain("continue");
    expect(
      progress.some((line) =>
        /^answered \[Continue\] Tool not found.*\(missing tools: FO4Edit, BodySlide\)$/.test(line),
      ),
    ).toBe(true);
    expect(
      progress.some((line) =>
        line.startsWith("answered [Close] Collection installation incomplete"),
      ),
    ).toBe(true);
    expect(call.mock.calls.filter(([, args]) => args?.action === "resume-collection")).toHaveLength(
      1,
    );
  },
);
