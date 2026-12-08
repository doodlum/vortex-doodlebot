import { describe, expect, it, vi } from "vitest";

import { McpError, type VortexMcpClient } from "./mcpClient";
import {
  DialogClickError,
  clickByName,
  advanceFomod,
  autoAdvanceFomods,
  clickInsideDialog,
  findNodes,
  findOne,
  waitForNode,
  autoAnswerDialogs,
  DEFAULT_DIALOG_POLICIES,
  buttonsAre,
  dialogPolicies,
  snapshotIsDialog,
  INCOMPLETE_REVIEW_POLICY,
  TOOL_NOT_FOUND_POLICY,
  type Snapshot,
  type SnapshotNode,
} from "./uiDriver";

function node(name: string, overrides: Partial<SnapshotNode> = {}): SnapshotNode {
  return { ref: `ref-${name}`, role: "button", name, ...overrides };
}

function snapshotOf(nodes: SnapshotNode[]): Snapshot {
  return {
    generation: 1,
    title: "Vortex",
    viewport: { width: 1280, height: 800 },
    nodeCount: nodes.length,
    truncated: false,
    activeDialogs: [],
    tree: nodes,
  };
}

/**
 * A client that answers ui_snapshot from a per-selector script and records the
 * clicks. Keyed by selector so a test can prove which subtree was asked for,
 * which is the part that matters: the scoping is the safety property.
 */
function fakeMcp(bySelector: Record<string, SnapshotNode[]>): {
  mcp: VortexMcpClient;
  clicked: string[];
  selectors: string[];
} {
  const clicked: string[] = [];
  const selectors: string[] = [];
  const mcp = {
    call: (name: string, args: Record<string, unknown> = {}) => {
      if (name === "ui_snapshot") {
        const selector = String(args["selector"] ?? "");
        selectors.push(selector);
        return Promise.resolve(snapshotOf(bySelector[selector] ?? []));
      }
      if (name === "ui_click") {
        clicked.push(String(args["ref"]));
        return Promise.resolve(undefined);
      }
      throw new Error(`unexpected tool call: ${name}`);
    },
  } as unknown as VortexMcpClient;
  return { mcp, clicked, selectors };
}

const NAV = "#fomod-installer-dialog .fomod-nav-buttons";

describe("target matching", () => {
  it("waits inside a game tile when the page-wide snapshot omits its action", async () => {
    const selector = '.nxm-image-game:has(img[alt="Fallout 4"])';
    const { mcp, selectors } = fakeMcp({
      "": [node("Games")],
      [selector]: [node("Manual add")],
    });
    const found = await waitForNode(mcp, { role: "button", name: /^manual add$/i }, 1000, selector);
    expect(found.name).toBe("Manual add");
    expect(selectors).toEqual([selector]);
  });
  it("clicks within a panel even when a page-wide snapshot omits the target", async () => {
    const selector = '[aria-label="Plugins panel"]';
    const { mcp, clicked, selectors } = fakeMcp({
      "": [node("Mods")],
      [selector]: [node("Close Plugins panel")],
    });
    await clickByName(mcp, { role: "button", name: "Close Plugins panel" }, { selector });
    expect(selectors).toEqual([selector]);
    expect(clicked).toEqual(["ref-Close Plugins panel"]);
  });
  it("does not select Save games when asked for Games", () => {
    expect(findNodes(snapshotOf([node("Save games")]), { name: "Games" })).toEqual([]);
  });
  it("applies anchored patterns to labels without duplicating name and text", () => {
    expect(
      findNodes(snapshotOf([node("Manage", { text: "Manage" })]), { name: /^manage$/i }),
    ).toHaveLength(1);
  });
  it("requires disambiguation instead of clicking the first duplicate", () => {
    expect(() => findOne(snapshotOf([node("Close"), node("Close")]), { name: "Close" })).toThrow(
      /ambiguous/i,
    );
  });
});

describe("advanceFomod", () => {
  it("propagates a failed FOMOD action and never attempts it again", async () => {
    vi.useFakeTimers();
    try {
      const { mcp } = fakeMcp({ [NAV]: [node("Next")] });
      const original = mcp.call.bind(mcp);
      let clicks = 0;
      vi.spyOn(mcp, "call").mockImplementation(async (tool, args) => {
        if (tool === "ui_click") {
          clicks++;
          throw new Error("Fixture FOMOD action failure");
        }
        return original(tool, args);
      });
      const result = autoAdvanceFomods(mcp, {
        signal: new AbortController().signal,
        pollMs: 1,
      }).then(
        () => undefined,
        (error) => error,
      );
      await vi.advanceTimersByTimeAsync(10);
      expect(String(await result)).toContain("Fixture FOMOD action failure");
      expect(clicks).toBe(1);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });
  it("clicks the last nav button, whatever the step happens to call it", async () => {
    // Vortex labels the forward action after the step, so it is "Default
    // Settings" on one mod and "Next" on the next. Matching on the label is
    // what stalled a collection install at 8 of 12 mods.
    for (const label of ["Next", "Install", "Finish", "Default Settings", "Installation"]) {
      const { mcp, clicked } = fakeMcp({ [NAV]: [node(label)] });
      await expect(advanceFomod(mcp)).resolves.toBe(label);
      expect(clicked).toEqual([`ref-${label}`]);
    }
  });

  it("goes forward rather than back when the step offers both", async () => {
    // The nav bar renders Back first and the forward action last.
    const { mcp, clicked } = fakeMcp({
      [NAV]: [node("Select installation options"), node("Installation")],
    });
    await expect(advanceFomod(mcp)).resolves.toBe("Installation");
    expect(clicked).toEqual(["ref-Installation"]);
  });

  it("looks only inside the FOMOD nav bar", async () => {
    // Not a tidiness point. On "Purge files from different instance?" the last
    // button is Purge, and this runs against a real game install — so a
    // page-wide or whole-dialog search would eventually wipe a deployment.
    const { mcp, clicked, selectors } = fakeMcp({
      [NAV]: [node("Next")],
      "": [node("Cancel"), node("Purge")],
    });
    await advanceFomod(mcp);
    expect(selectors).toEqual([NAV]);
    expect(clicked).toEqual(["ref-Next"]);
  });

  it("reports no wizard rather than clicking when none is open", async () => {
    const { mcp, clicked } = fakeMcp({});
    await expect(advanceFomod(mcp)).resolves.toBeUndefined();
    expect(clicked).toEqual([]);
  });

  it("waits rather than walking backwards when the forward button is disabled", async () => {
    // A step mid-render can have Next greyed out. Falling back to the next
    // button along means clicking Back, which walks the wizard backwards and
    // never terminates; doing nothing lets the poll retry.
    const { mcp, clicked } = fakeMcp({
      [NAV]: [node("Back"), node("Next", { disabled: true })],
    });
    await expect(advanceFomod(mcp)).resolves.toBeUndefined();
    expect(clicked).toEqual([]);
  });
});

const INCOMPLETE_REVIEW =
  "Collection installation incompleteIncompleteRevision 287A StoryWealthBY Example" +
  "Fallout 4A StoryWealth6 mod could not be installed";
const TOOL_NOT_FOUND =
  "Tool not foundThe collection you just installed set up tools to be run from the dashboard, " +
  "however not all were found locally.";

const PURGE_PROMPT =
  "Purge files from different instance?IMPORTANT: This game was modded by another instance";

function answerTo(text: string, policies = DEFAULT_DIALOG_POLICIES): string | undefined {
  return policies.find((p) => p.match.test(text))?.button.toString();
}

describe("dialogPolicies", () => {
  it("keeps optional selection consistent throughout both install passes", () => {
    const title = "Collection installation complete";
    const skip = dialogPolicies({ optionalMods: "skip" }).find((policy) =>
      policy.match.test(title),
    )!;
    const install = dialogPolicies({ optionalMods: "install" }).find((policy) =>
      policy.match.test(title),
    )!;
    expect(skip.button).toEqual(/^(no thanks|done)$/i);
    expect(install.button).toEqual(/^(install optional mods|done)$/i);
    expect((install.button as RegExp).test("No Thanks")).toBe(false);
  });
  const purgePrompt = PURGE_PROMPT;

  it("refuses the purge by default", () => {
    // The default runs against whatever game directory is on the machine, which
    // may be someone's real install with another Vortex's files deployed in it.
    expect(answerTo(purgePrompt)).toMatch(/cancel/i);
    expect(answerTo(purgePrompt, dialogPolicies())).toMatch(/cancel/i);
    expect(answerTo(purgePrompt, dialogPolicies({ allowForeignPurge: false }))).toMatch(/cancel/i);
  });

  it("accepts it only when the caller opts in", () => {
    expect(answerTo(purgePrompt, dialogPolicies({ allowForeignPurge: true }))).toMatch(/purge/i);
  });

  it("changes nothing else when opting in", () => {
    // Opting into a purge must not quietly make the other answers destructive.
    const base = DEFAULT_DIALOG_POLICIES;
    const opted = dialogPolicies({ allowForeignPurge: true });
    expect(opted).toHaveLength(base.length);
    for (const [i, policy] of base.entries()) {
      if (policy.match.test(purgePrompt)) continue;
      expect(opted[i]).toBe(policy);
    }
  });

  it("closes an incomplete collection review and continues past missing tools, in every policy list", () => {
    for (const policies of [
      DEFAULT_DIALOG_POLICIES,
      dialogPolicies({ allowForeignPurge: true }),
      dialogPolicies({ optionalMods: "install" }),
    ]) {
      // The reported text, as a real run recorded it (title and body joined without a space).
      expect(answerTo(INCOMPLETE_REVIEW, policies)).toBe("/^close$/i");
      expect(answerTo(TOOL_NOT_FOUND, policies)).toBe("/^continue$/i");
    }
  });

  it("tells the incomplete review from the complete one, and the tool notice by its body", () => {
    expect(INCOMPLETE_REVIEW_POLICY.match.test("Collection installation complete")).toBe(false);
    expect(answerTo("Collection installation complete")).toBe("/^(no thanks|done)$/i");
    expect(
      INCOMPLETE_REVIEW_POLICY.match.test("A mod named Collection installation incomplete"),
    ).toBe(false);
    expect(TOOL_NOT_FOUND_POLICY.match.test("Tool not foundSomething else entirely")).toBe(false);
  });

  it("replaces a mod that is already installed, and leaves the variant naming dialog alone", () => {
    // The text a real run recorded (title and body joined without a space).
    const alreadyInstalled =
      'Install options"Rivets And Rage - BA2" is already installed on your system.' +
      "Would you like to:Replace the existing modThis will replace the existing mod on all " +
      "your profiles.Install as variant of the existing mod";
    const asDependency =
      'Install options"Rivets And Rage - BA2" is already installed on your system and is ' +
      "trying to be reinstalled as a dependency by another mod or collection.Would you like to:";
    for (const policies of [DEFAULT_DIALOG_POLICIES, dialogPolicies({ optionalMods: "skip" })]) {
      expect(answerTo(alreadyInstalled, policies)).toBe("/^continue$/i");
      expect(answerTo(asDependency, policies)).toBe("/^continue$/i");
    }
    expect(answerTo("Install options - Name mod variantEnter a variant name")).toBeUndefined();
  });

  it("still refuses to abandon an install in progress", () => {
    // This one is first for a reason: Vortex raises it on a stray Escape, and
    // the wrong answer throws away a half-finished install.
    expect(answerTo("Do you want to cancel the installation?")).toMatch(/close/i);
  });
});

/**
 * A client whose snapshots mimic the real shape: `activeDialogs` concatenates
 * text nodes with NO separator, while the tree joins names and text with
 * spaces. Matching one against the other is what silently stalled three
 * separate runs.
 */
function dialogMcp(
  body = "Mod files were changed outside Vortex.",
  options: { withDialogTool?: boolean } = {},
): {
  mcp: VortexMcpClient;
  clicked: string[];
  fullSnapshots: () => number;
} {
  let fullSnapshots = 0;
  const clicked: string[] = [];
  const tree: SnapshotNode[] = [
    { ref: "r1", role: "heading", name: "External Changes" },
    { ref: "r2", role: "text", text: body },
    { ref: "r3", role: "button", name: "Cancel deployment" },
    { ref: "r4", role: "button", name: "Confirm changes" },
  ];
  const mcp = {
    call: (name: string, args: Record<string, unknown> = {}) => {
      if (name === "ui_active_dialogs") {
        if (options.withDialogTool === false) {
          return Promise.reject(new McpError("Tool ui_active_dialogs not found", name));
        }
        return Promise.resolve([`External Changes${body}`]);
      }
      if (name === "ui_snapshot") {
        const scoped = args["selector"] !== undefined;
        if (!scoped) fullSnapshots += 1;
        return Promise.resolve({
          generation: 1,
          title: "Vortex",
          viewport: { width: 1280, height: 800 },
          nodeCount: tree.length,
          truncated: false,
          // No separator, exactly as Vortex reports it.
          activeDialogs: scoped ? [] : [`External Changes${body}`],
          tree,
        } satisfies Snapshot);
      }
      if (name === "ui_click") {
        clicked.push(String(args["ref"]));
        return Promise.resolve(undefined);
      }
      throw new Error(`unexpected tool call: ${name}`);
    },
  } as unknown as VortexMcpClient;
  return { mcp, clicked, fullSnapshots: () => fullSnapshots };
}

describe("autoAnswerDialogs", () => {
  it("defers a matching review to the operation coordinator while its state guard refuses", async () => {
    const { mcp, clicked } = dialogMcp();
    const controller = new AbortController();
    let ready = false;
    const answering = autoAnswerDialogs(mcp, {
      signal: controller.signal,
      pollMs: 1,
      canAnswer: async () => ready,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(clicked).toHaveLength(0);
    ready = true;
    await new Promise((resolve) => setTimeout(resolve, 40));
    controller.abort();
    await answering;
    expect(clicked).toContain("r4");
  });
  it("answers a dialog whose text is joined differently from the snapshot's", async () => {
    const { mcp, clicked } = dialogMcp();
    const controller = new AbortController();
    const answering = autoAnswerDialogs(mcp, { signal: controller.signal, pollMs: 1 });
    await new Promise((resolve) => setTimeout(resolve, 60));
    controller.abort();
    const answered = await answering;

    expect(clicked).toContain("r4");
    expect(answered[0]?.clicked).toBe("Confirm changes");
  });

  it("polls for dialogs without full snapshots, which cost seconds on a big mod list", async () => {
    const { mcp, clicked, fullSnapshots } = dialogMcp();
    const controller = new AbortController();
    const answering = autoAnswerDialogs(mcp, { signal: controller.signal, pollMs: 1 });
    await new Promise((resolve) => setTimeout(resolve, 60));
    controller.abort();
    await answering;
    expect(clicked).toContain("r4");
    expect(fullSnapshots()).toBe(0);
  });

  it("fails observation when ui_active_dialogs is unavailable", async () => {
    const { mcp, clicked } = dialogMcp(undefined, { withDialogTool: false });
    const controller = new AbortController();
    const answering = autoAnswerDialogs(mcp, { signal: controller.signal, pollMs: 1 });
    await expect(answering).rejects.toThrow("not found");
    controller.abort();
    expect(clicked).toHaveLength(0);
  });

  it("never confirms deleted links, whose default deletes the staging files", async () => {
    // Vortex's own wording: every row defaults to "Save change (delete file)".
    const { mcp, clicked } = dialogMcp(
      'Mod files were changed outside Vortex. Links were deleted ("Save" will remove the ' +
        'corresponding source files permanently, "Revert" will recreate the links)' +
        "Revert all changes | Save all changes | example-mod 3 fileSave change (delete file)",
    );
    const refused: string[] = [];
    const controller = new AbortController();
    const answering = autoAnswerDialogs(mcp, {
      signal: controller.signal,
      pollMs: 1,
      onUnanswerable: (_dialog, wanted) => refused.push(wanted),
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    controller.abort();

    expect(await answering).toEqual([]);
    expect(clicked).toEqual([]);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatch(/staging files/);
  });

  it("still confirms deleted sources, whose default only removes the deployed copies", async () => {
    const { mcp, clicked } = dialogMcp(
      'Mod files were changed outside Vortex. Source files were deleted ("Save" will remove the ' +
        'corresponding files permanently, "Revert" will restore them)Revert all changes | Save all ' +
        "changes | example-mod 1 fileSave change (delete file)",
    );
    const controller = new AbortController();
    const answering = autoAnswerDialogs(mcp, { signal: controller.signal, pollMs: 1 });
    await new Promise((resolve) => setTimeout(resolve, 60));
    controller.abort();
    await answering;
    expect(clicked).toContain("r4");
  });
});

/**
 * Vortex's per-member instructions prompt for an optional collection member: titled with the
 * mod's name, the curator's instructions as its body, a "Do this for all remaining
 * instructions" checkbox while more remain, and Skip and Install. Its reported text is cut at
 * 400 characters, so long instructions push the buttons out of it.
 */
function instructionsMcp(buttons = ["Skip", "Install"]): {
  mcp: VortexMcpClient;
  clicked: string[];
  scoped: () => number;
} {
  const body =
    "Optional - Better Crops. " + "Read the curator's notes before installing. ".repeat(12);
  const full = `Better Crops${body}Do this for all remaining instructions (7 more)${buttons.join("")}`;
  const text = full.length > 400 ? `${full.slice(0, 399)}…` : full;
  const tree: SnapshotNode[] = [
    { ref: "r1", role: "heading", name: "Better Crops" },
    { ref: "r2", role: "text", text: body },
    { ref: "r3", role: "checkbox", name: "Do this for all remaining instructions (7 more)" },
    ...buttons.map((name, i) => ({ ref: `b${String(i)}`, role: "button", name })),
  ];
  const clicked: string[] = [];
  let scoped = 0;
  const mcp = {
    call: (name: string, args: Record<string, unknown> = {}) => {
      if (name === "ui_active_dialogs") return Promise.resolve([text]);
      if (name === "ui_snapshot") {
        scoped += 1;
        if (args["selector"] !== '[role="dialog"]')
          return Promise.reject(
            new Error(`No element matches selector ${String(args["selector"])}`),
          );
        if (Number(args["index"] ?? 0) > 0)
          return Promise.reject(
            new Error(`Selector [role="dialog"] matches 1 element, so index 1 is out of range.`),
          );
        return Promise.resolve({ ...snapshotOf(tree), rootText: text } satisfies Snapshot);
      }
      if (name === "ui_click") {
        const ref = String(args["ref"]);
        clicked.push(ref);
        return Promise.resolve({ name: tree.find((n) => n.ref === ref)?.name, role: "button" });
      }
      throw new Error(`unexpected tool call: ${name}`);
    },
  } as unknown as VortexMcpClient;
  return { mcp, clicked, scoped: () => scoped };
}

async function answerInstructions(
  mcp: VortexMcpClient,
  policies: ReturnType<typeof dialogPolicies>,
  stuck: string[] = [],
) {
  const controller = new AbortController();
  const answering = autoAnswerDialogs(mcp, {
    policies,
    signal: controller.signal,
    pollMs: 1,
    onUnanswerable: (_dialog, wanted) => stuck.push(wanted),
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  controller.abort();
  return answering;
}

describe("the optional member's instructions prompt", () => {
  it("installs it when the run installs optionals", async () => {
    const { mcp, clicked } = instructionsMcp();
    const answered = await answerInstructions(mcp, dialogPolicies({ optionalMods: "install" }));
    expect(clicked[0]).toBe("b1");
    expect(answered[0]).toMatchObject({ clicked: "Install" });
    expect(answered[0]?.because).toMatch(/instructions prompt/);
  });

  it("skips it when the run declined optionals (skip, and vortex which answers as skip)", async () => {
    const { mcp, clicked } = instructionsMcp();
    const answered = await answerInstructions(mcp, dialogPolicies({ optionalMods: "skip" }));
    expect(clicked[0]).toBe("b0");
    expect(answered[0]).toMatchObject({ clicked: "Skip" });
    expect(answered[0]?.because).toMatch(/declined/);
  });

  it("leaves a dialog with other buttons alone, however it reads", async () => {
    const { mcp, clicked } = instructionsMcp(["Skip", "Install", "Cancel"]);
    const stuck: string[] = [];
    expect(
      await answerInstructions(mcp, dialogPolicies({ optionalMods: "install" }), stuck),
    ).toEqual([]);
    expect(clicked).toEqual([]);
    expect(stuck).toEqual(["a documented dialog policy"]);
  });

  it("is not answered outside a collection install, and reads its buttons once per dialog", async () => {
    const { mcp, clicked, scoped } = instructionsMcp();
    const stuck: string[] = [];
    expect(await answerInstructions(mcp, dialogPolicies(), stuck)).toEqual([]);
    expect(clicked).toEqual([]);
    expect(stuck).toEqual(["a documented dialog policy"]);
    expect(scoped()).toBe(0);
    expect(dialogPolicies()).toHaveLength(DEFAULT_DIALOG_POLICIES.length);

    const shaped = instructionsMcp(["Skip", "Install", "Cancel"]);
    await answerInstructions(shaped.mcp, dialogPolicies({ optionalMods: "skip" }));
    expect(shaped.scoped()).toBeLessThanOrEqual(2);
  });

  it("matches exactly the buttons named, each present", () => {
    const wanted = [/^skip$/i, /^install$/i];
    expect(buttonsAre(["Skip", "Install"], wanted)).toBe(true);
    expect(buttonsAre(["Install", "Skip", ""], wanted)).toBe(true);
    expect(buttonsAre(["Skip"], wanted)).toBe(false);
    expect(buttonsAre(["Skip", "Install", "Cancel"], wanted)).toBe(false);
    expect(buttonsAre(["Skip all", "Install"], wanted)).toBe(false);
    expect(buttonsAre([], wanted)).toBe(false);
  });
});

/**
 * The conflict editor as Vortex renders it: its filter box's placeholder is part of the
 * snapshot tree (as the textbox's name) but not of the dialog's text, which is what
 * `activeDialogs` reports.
 */
const CONFLICT_TEXT =
  "MultipleConflict A 0000Before All | After AllLoadConflict A 0000 (v1.0.0)beforeafter" +
  "never together withConflict B 0000Clear RulesUse SuggestionsHide ResolvedCancelSave";

function conflictEditorMcp(options: { rootText?: boolean; clickReports?: string }): {
  mcp: VortexMcpClient;
  clicked: string[];
} {
  const clicked: string[] = [];
  const tree: SnapshotNode[] = [
    { ref: "c1", role: "tab", name: "Multiple" },
    { ref: "c2", role: "textbox", name: "Search for a rule..." },
    { ref: "c3", role: "text", text: "Conflict A 0000" },
    { ref: "c4", role: "button", name: "Before All" },
    { ref: "c5", role: "button", name: "Cancel" },
    { ref: "c6", role: "button", name: "Save" },
  ];
  const mcp = {
    call: (name: string, args: Record<string, unknown> = {}) => {
      if (name === "ui_snapshot") {
        const index = Number(args["index"] ?? 0);
        if (args["selector"] !== '[role="dialog"]' || index > 0) {
          return Promise.reject(new McpError("No element matches selector", name));
        }
        return Promise.resolve({
          generation: 1,
          title: "Vortex",
          viewport: { width: 1280, height: 800 },
          nodeCount: tree.length,
          truncated: false,
          activeDialogs: [CONFLICT_TEXT],
          ...(options.rootText === false ? {} : { rootText: CONFLICT_TEXT }),
          tree,
        } satisfies Snapshot);
      }
      if (name === "ui_click") {
        clicked.push(String(args["ref"]));
        return Promise.resolve({
          ref: args["ref"],
          role: "button",
          name: options.clickReports ?? "Save",
        });
      }
      throw new Error(`unexpected tool call: ${name}`);
    },
  } as unknown as VortexMcpClient;
  return { mcp, clicked };
}

describe("clickInsideDialog", () => {
  it("finds the conflict editor's Save, which a tree-text prefix never matched", async () => {
    // Regression: the tree read "Multiple Search for a rule... Conflict A 0000", so the
    // dialog's first 20 characters were never adjacent in it and nothing was clicked.
    const { mcp, clicked } = conflictEditorMcp({});
    await expect(clickInsideDialog(mcp, CONFLICT_TEXT, /^save$/i)).resolves.toBe("Save");
    expect(clicked).toEqual(["c6"]);
  });

  it("still matches through the tree on an extension without rootText", async () => {
    const { mcp, clicked } = conflictEditorMcp({ rootText: false });
    await expect(clickInsideDialog(mcp, CONFLICT_TEXT, /^save$/i)).resolves.toBe("Save");
    expect(clicked).toEqual(["c6"]);
  });

  it("throws, listing what it saw, instead of silently clicking nothing", async () => {
    const { mcp, clicked } = conflictEditorMcp({});
    const error = await clickInsideDialog(mcp, CONFLICT_TEXT, /^apply$/i).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DialogClickError);
    expect(String(error)).toMatch(/"Cancel", "Save"/);
    expect(clicked).toEqual([]);
    // A poller can still ask for undefined.
    await expect(
      clickInsideDialog(mcp, CONFLICT_TEXT, /^apply$/i, { required: false }),
    ).resolves.toBeUndefined();
    await expect(
      clickInsideDialog(mcp, "Purge files from different instance?", /^cancel$/i),
    ).rejects.toThrow(/another dialog/);
  });

  it("throws when the element clicked is not the button that was found", async () => {
    const { mcp } = conflictEditorMcp({ clickReports: "Cancel" });
    await expect(clickInsideDialog(mcp, CONFLICT_TEXT, /^save$/i)).rejects.toThrow(
      /Clicked "Cancel"/,
    );
  });
});

describe("snapshotIsDialog", () => {
  const snap = (rootText?: string, tree: SnapshotNode[] = []): Snapshot => ({
    ...snapshotOf(tree),
    ...(rootText === undefined ? {} : { rootText }),
  });

  it("compares the scoped root's text with the dialog's, whitespace and ellipsis aside", () => {
    expect(
      snapshotIsDialog(snap("External  Changes Mod files…"), "External ChangesMod files"),
    ).toBe(true);
    expect(snapshotIsDialog(snap("Game version mismatch"), "External Changes")).toBe(false);
    expect(snapshotIsDialog(snap(""), "External Changes")).toBe(false);
    expect(snapshotIsDialog(snap("anything"), "")).toBe(false);
  });

  it("without rootText, needs the dialog's text in the tree in order", () => {
    const tree = [node("External Changes"), node("Confirm changes")];
    expect(snapshotIsDialog(snap(undefined, tree), "External ChangesConfirm")).toBe(true);
    expect(snapshotIsDialog(snap(undefined, tree), "Confirm changesExternal")).toBe(false);
  });
});

/**
 * The two dialogs a collection with failed members and missing tools leaves stacked: the
 * incomplete review (View failed mods, Close) and Vortex's "Tool not found" notice above it
 * (Continue), as `deploy` met them after the install.
 */
function stackedMcp(closeDisabled = false): {
  mcp: VortexMcpClient;
  clicked: string[];
} {
  const dialogs = [
    {
      text: INCOMPLETE_REVIEW,
      tree: [
        { ref: "view", role: "button", name: "View failed mods", disabled: closeDisabled },
        { ref: "close", role: "button", name: "Close", disabled: closeDisabled },
      ],
    },
    { text: TOOL_NOT_FOUND, tree: [{ ref: "continue", role: "button", name: "Continue" }] },
  ];
  const clicked: string[] = [];
  const open = () => dialogs.filter((d) => !d.tree.some((button) => clicked.includes(button.ref)));
  const mcp = {
    call: (name: string, args: Record<string, unknown> = {}) => {
      if (name === "ui_active_dialogs") return Promise.resolve(open().map((d) => d.text));
      if (name === "list_dialogs")
        return Promise.resolve(
          open().some((d) => d.text === TOOL_NOT_FOUND)
            ? [
                {
                  id: "1",
                  title: "Tool not found",
                  message: "FO4Edit\nBodySlide\nFallout 4 Script Extender",
                  actions: ["Continue"],
                },
              ]
            : [],
        );
      if (name === "ui_snapshot") {
        const index = Number(args["index"] ?? 0);
        const dialog = args["selector"] === '[role="dialog"]' ? open()[index] : undefined;
        if (dialog === undefined)
          return Promise.reject(
            new Error(`No element matches selector ${String(args["selector"])}`),
          );
        return Promise.resolve({
          ...snapshotOf(dialog.tree as SnapshotNode[]),
          rootText: dialog.text,
        } satisfies Snapshot);
      }
      if (name === "ui_click") {
        const ref = String(args["ref"]);
        clicked.push(ref);
        const button = dialogs.flatMap((d) => d.tree).find((b) => b.ref === ref);
        return Promise.resolve({ name: button?.name, role: "button" });
      }
      throw new Error(`unexpected tool call: ${name}`);
    },
  } as unknown as VortexMcpClient;
  return { mcp, clicked };
}

describe("a failed collection's dialogs, met by deploy", () => {
  it("closes the review and continues past the tool notice, recording the missing tools", async () => {
    const { mcp, clicked } = stackedMcp();
    const controller = new AbortController();
    const answering = autoAnswerDialogs(mcp, {
      policies: dialogPolicies(),
      signal: controller.signal,
      pollMs: 1,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    controller.abort();
    const answered = await answering;

    expect(clicked.toSorted()).toEqual(["close", "continue"]);
    expect(answered.map((a) => a.clicked).toSorted()).toEqual(["Close", "Continue"]);
    expect(answered.find((a) => a.clicked === "Continue")?.detail).toBe(
      "missing tools: FO4Edit, BodySlide, Fallout 4 Script Extender",
    );
    expect(answered.find((a) => a.clicked === "Close")?.detail).toBeUndefined();
  });

  it("waits while Vortex finalizes, never choosing View failed mods instead", async () => {
    const { mcp, clicked } = stackedMcp(true);
    const stuck: string[] = [];
    const controller = new AbortController();
    const answering = autoAnswerDialogs(mcp, {
      policies: dialogPolicies(),
      signal: controller.signal,
      pollMs: 1,
      onUnanswerable: (_dialog, wanted) => stuck.push(wanted),
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    controller.abort();
    await answering;

    expect(clicked).toEqual(["continue"]);
    expect(stuck).toEqual(["/^close$/i"]);
  });
});
