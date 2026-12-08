/**
 * Getting from nothing to an isolated, driveable Vortex with reusable setup.
 *
 * Three tiers, in descending cost:
 *
 *   cold   no cache yet. Launch a blank instance, seed the API key and the game
 *          path over MCP, quit cleanly, and snapshot the resulting user-data
 *          directory. Paid once per machine per (key, game) pair.
 *   warm   a live working directory already exists. Just launch it. No copying,
 *          so a previous run's installed mods are still there.
 *   reset  cache exists but the working directory is stale or unwanted. Copy the
 *          snapshot over it — a few hundred KB, effectively instant — and launch.
 *
 * Why snapshot rather than write Vortex's state database directly: persistence
 * is DuckDB with a `level_pivot` extension, keyed `hive###path###parts`. Seeding
 * that by hand would mean reimplementing a storage format that is version-
 * coupled to Vortex and can change without notice. Letting Vortex write its own
 * state once and copying the result is slower to produce but cannot silently
 * desynchronise from the app.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ChildProcess } from "node:child_process";

import { ConfigError, MCP_EXTENSION_ID, type HarnessConfig } from "./config";
import { ensureGameManaged, waitForGameStartup, type EnsureGameResult } from "./gameSetup";
import { readJsonFile } from "./jsonFile";
import {
  ensureExtensionBuilt,
  installMcpExtension,
  launchVortex,
  prepareUserDataDir,
  removeInstanceDir,
  stopStaleInstance,
  type VortexInstance,
  authCacheFile,
} from "./instance";
import { VortexMcpClient } from "./mcpClient";
import { requireOAuth } from "./auth";
import { ensureFallout4Inis, isBethesdaSandbox } from "./bethesdaSandbox";
import { findGameCopy } from "./content";
import { linkKeptDownloads, restoreKeptDownloads } from "./keptDownloads";
import { removeCopyDeployments, resetDisposableGameData } from "./sandbox";
import { describeMigration, migrateDefaultLogin, usesSharedLogin } from "./login";
import { normalizedPath } from "./paths";
import {
  assertNoHarnessVortex,
  buildOf,
  leftoverRefusal,
  runningVortex,
  sameBuild,
} from "./runningVortex";
import { assertNoOwnVortex, windowsOnlyWarning } from "./ownVortex";
import { assertGamePathAllowed } from "./gameCommand";
import {
  pendingRestoreOf,
  protectUserFolders,
  settlePendingRestores,
  userFolderRoots,
  userFoldersOf,
} from "./userFolders";
import { STALE_OK_ENV, checkSourceBuild, launchMode } from "./productionMode";

/**
 * Bumped when a change here makes previously-cached snapshots wrong (a different
 * seeding step, a new required piece of state). Cheaper and more reliable than
 * trying to detect staleness from the snapshot's contents.
 */
export const SNAPSHOT_SCHEMA_VERSION = 1;

const MARKER_FILE = ".vortex-ai-snapshot.json";

export interface SnapshotMarker {
  schemaVersion: number;
  gameId: string;
  gamePath: string;
  createdAt: string;
  /** Fingerprint of the API key — never the key itself. */
  apiKeyFingerprint: string;
  /**
   * Whether an interactive Nexus login was captured into this snapshot.
   *
   * Recorded as a flag rather than detected by inspecting the stored
   * credential: knowing *that* someone logged in is all the harness needs, and
   * reading the credential to find out would be handling a secret for no
   * reason.
   */
  loginCaptured?: boolean;
  /** Identifies the configuration this working directory was copied from. */
  snapshotKey?: string;
  gameSkipped?: boolean;
  /**
   * The build it was made with: the checkout of a source build or the executable of a released
   * one (`buildOf`). Absent from markers written before it was recorded.
   */
  build?: string;
}

function fingerprint(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, 16);
}

/**
 * Anonymous instances are a first-class case, not a degraded one.
 *
 * Everything except Nexus downloads — driving the UI, managing a game,
 * installing a local archive, deploying, responsive testing — works with no
 * account at all. Requiring a key up front would mean nobody could try the
 * harness without first going to get one.
 */
export const ANONYMOUS = "anonymous";

export function snapshotDir(config: HarnessConfig, apiKey: string, skipGame = false): string {
  // The target is part of the key because the two builds are not
  // interchangeable: a released Vortex keeps startup.json under appData/Vortex
  // and a source checkout under appData/@vortex/main, so reusing one build's
  // snapshot for the other makes Vortex quit on a missing startup.json.
  // Distinguish release executables and source checkouts too: an older Vortex
  // cannot safely read a profile written by a newer build.
  const key = fingerprint(
    `${String(SNAPSHOT_SCHEMA_VERSION)}:${apiKey}:${config.gameId}:${config.gamePath ?? "auto"}:` +
      `${config.target.kind}:${config.target.appName}:${normalizedPath(buildOf(config.target))}${skipGame ? ":no-game" : ""}`,
  );
  return path.join(config.cacheDir, `snapshot-${key}`);
}

export function liveDir(config: HarnessConfig): string {
  return path.join(config.cacheDir, "live");
}

/** Independent of game/API-key settings, so initial OAuth setup survives reseeding. */
export function loginDir(config: HarnessConfig): string {
  return path.join(
    config.cacheDir,
    `login-${fingerprint(`${config.target.kind}:${config.target.appName}`)}`,
  );
}

/** The marker file a usable baseline snapshot (or profile) carries. */
export function markerFile(dir: string): string {
  return path.join(dir, MARKER_FILE);
}

export function readMarker(dir: string): SnapshotMarker | undefined {
  const file = markerFile(dir);
  if (!fs.existsSync(file)) return undefined;
  try {
    return readJsonFile<SnapshotMarker>(file);
  } catch {
    return undefined;
  }
}

function copyProfile(source: string, destination: string): void {
  fs.cpSync(source, destination, {
    recursive: true,
    // A kept download folder is a junction (keptDownloads.ts): cpSync would copy every archive it
    // points to into the baseline, and the baseline must not keep downloads anyway.
    filter: (file) => path.basename(file) !== MARKER_FILE && !fs.lstatSync(file).isSymbolicLink(),
  });
}

function isUsableSnapshot(dir: string, apiKey: string, gameId: string, build: string): boolean {
  const marker = readMarker(dir);
  return (
    marker !== undefined &&
    marker.schemaVersion === SNAPSHOT_SCHEMA_VERSION &&
    marker.gameId === gameId &&
    sameBuild(marker.build, build) &&
    marker.apiKeyFingerprint === fingerprint(apiKey) &&
    // A game that has since been uninstalled would make every later step fail
    // in a confusing place; catch it while there is still a clear thing to say.
    (marker.gameSkipped === true || fs.existsSync(marker.gamePath))
  );
}

/**
 * Seed optional legacy API access. isLoggedIn only proves presence, not token
 * validity or collection authentication; collections require OAuth separately.
 *
 * Dispatched raw because SET_USER_API_KEY is defined inside the
 * nexus_integration extension and is not re-exported through vortex-api.
 */
export async function seedLogin(mcp: VortexMcpClient, apiKey: string): Promise<void> {
  await mcp.call("vortex_dispatch", { action: "type:SET_USER_API_KEY", args: [apiKey] });

  const loggedIn = await mcp.call<boolean>("vortex_query", { selector: "isLoggedIn" });
  if (loggedIn !== true) {
    throw new Error(
      "Dispatched the API key but Vortex still reports isLoggedIn=false. The key may be " +
        "malformed — check it at https://next.nexusmods.com/settings/api-keys.",
    );
  }
}

export interface BootstrapOptions {
  /** Observe every spawned cold/live process before waiting for MCP. */
  onProcessSpawn?: (child: ChildProcess) => void;
  /** Keep an explicitly copied real game intact when resetting its profile.
   * Default reset behavior remains appropriate for generated disposable games.
   */
  preserveGameFixture?: boolean;
  /** Discard the live working directory and re-seed it from the snapshot. */
  fresh?: boolean;
  /** Rebuild the snapshot from cold even if a usable one exists. */
  rebuildSnapshot?: boolean;
  /** Rebuild the extension from source first. */
  rebuildExtension?: boolean;
  /**
   * Skip managing/activating a game. Useful for driving Vortex's global UI
   * (settings, extensions, the dashboard) and for diagnosing a game-setup
   * failure with the instance still up.
   */
  skipGame?: boolean;
  /** Progress reporting. */
  onProgress?: (message: string) => void;
  /**
   * `--stale-ok`: launch a source build whose build record no longer matches its checkout, and
   * say so, instead of refusing.
   */
  staleOk?: boolean;
  /**
   * `--keep-user-folders`: restart this cache's running Vortex without restoring the game's user
   * folders in between, so the next start sees plugins.txt and the INIs as the last run left them.
   * The first launch's backup stays the pending restore, and `down` restores to it.
   */
  keepUserFolders?: boolean;
  /**
   * `--keep-downloads`: the root whose `<gameId>` folder the working profile downloads into, so
   * archives outlive `--fresh` (keptDownloads.ts). A warm profile keeps whatever it was started
   * with; a profile seeded without it is clean.
   */
  keepDownloads?: string;
}

export interface BootstrapResult {
  instance: VortexInstance;
  tier: "cold" | "warm" | "reset";
  game: EnsureGameResult;
  elapsedMs: number;
}

/**
 * Bring up a ready-to-drive Vortex, building whatever tier of cache is missing.
 *
 * Returns a running MCP instance, with the game active unless skipGame is set.
 * Login is optional and restored from the private OAuth cache when available.
 */
export async function bootstrap(
  config: HarnessConfig,
  options: BootstrapOptions = {},
): Promise<BootstrapResult> {
  const started = Date.now();
  const report = options.onProgress ?? ((): void => undefined);
  const configuredKey = config.apiKey?.trim();
  const apiKey = configuredKey !== undefined && configuredKey !== "" ? configuredKey : ANONYMOUS;
  if (config.apiKeyWithheld === true) {
    report(
      "sandbox: not seeding the harness/.env API key, which makes each local install wait " +
        "on a Nexus lookup; pass --with-api-key to seed it",
    );
  } else if (apiKey === ANONYMOUS)
    report("no API key configured; cached OAuth is restored automatically when available");

  // A source build launches only when built, and only as built (design 4.6).
  if (config.target.kind === "dev" && config.target.sourceDir !== undefined)
    checkSourceBuild(config.target.sourceDir, {
      staleOk: options.staleOk === true || process.env[STALE_OK_ENV] === "1",
      mode: launchMode(config.production),
      report,
    });

  fs.mkdirSync(config.cacheDir, { recursive: true });
  // A shared-login cache uses ~/.doodlebot/login directly; an older workspace's login moves there
  // once. Every other cache has no login, and nothing is ever copied into it (login.ts).
  if (usesSharedLogin(config)) {
    const moved = describeMigration(migrateDefaultLogin());
    if (moved !== undefined) report(moved);
  }

  // One harness Vortex per machine: a running one of another cache (another workspace, a test
  // cache) is refused here with the documented message, never restarted or left to fail on a
  // port. A restart of this cache's own instance goes on below, but only of the same build:
  // another build's Vortex is another session's, and is refused too.
  const running = runningVortex();
  if (running !== undefined && normalizedPath(running.cacheDir) !== normalizedPath(config.cacheDir))
    assertNoHarnessVortex("starting Vortex");
  const build = buildOf(config.target);
  if (running !== undefined) {
    const refusal = leftoverRefusal(running, build);
    if (refusal !== undefined) throw new ConfigError(refusal);
  }
  const keep = options.keepUserFolders === true;
  if (keep && running === undefined)
    throw new ConfigError(
      "--keep-user-folders restarts a running harness Vortex of this cache, and none is running. Start one with `doodlebot up`.",
    );
  // A real game folder is managed only when it is a registered copy (content.json).
  if (options.skipGame !== true) assertGamePathAllowed(config);

  // An instance left over from an earlier run holds both the MCP port and the
  // working directory; every later step would fail on that rather than on
  // anything to do with what was asked for.
  const stopped = await stopStaleInstance(config, report);
  if (stopped) report("stopped a Vortex instance left over from an earlier run");
  // The leftover's user folders: restored after the clean stop just confirmed; after an unclean
  // end (no live leftover) nothing is restored and the launch refuses with the changed files.
  // --keep-user-folders leaves them as the stopped run left them, its backup still pending.
  if (!keep) {
    try {
      await settlePendingRestores({ clean: running !== undefined || stopped, write: report });
    } catch (error) {
      if (!stopped) throw error;
      throw new ConfigError(
        `Stopped the running harness Vortex and did not start a new one: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
  // Checked once this cache's own leftover is gone, so its processes never count.
  assertNoOwnVortex(runningVortex()?.pid);
  // Off Windows those checks find nothing: say so, whether or not progress is reported.
  const platformWarning = windowsOnlyWarning();
  if (platformWarning !== undefined)
    (options.onProgress ?? ((m: string) => process.stderr.write(`${m}\n`)))(platformWarning);

  const lastBuild = readLastBuild(config.cacheDir);
  const fresh = options.fresh === true || buildChanged(lastBuild, build);
  if (options.fresh !== true && fresh)
    report(`the build changed since the last launch on this cache (${lastBuild!}); starting fresh`);

  const kept = keep && options.skipGame !== true ? pendingRestoreOf(config.gameId) : undefined;
  if (kept !== undefined)
    report(
      `kept the user folders of ${config.gameId} as the last run left them; \`down\` restores them to ${kept.backupDir}`,
    );
  const pending =
    options.skipGame === true
      ? undefined
      : (kept ?? (await protectUserFolders(config.gameId, config.cacheDir)));
  if (pending !== undefined && kept === undefined)
    report(`backed up the user folders of ${config.gameId} to ${pending.backupDir}`);
  try {
    // The fake Fallout 4 uses the real Fallout 4 folders, backed up just now. Vortex needs the
    // game's INI files there; the ones written here are the run's, so `down` removes them.
    if (pending !== undefined && isBethesdaSandbox(config)) {
      const myGames = userFoldersOf("fallout4", userFolderRoots())![0]!;
      for (const file of ensureFallout4Inis(myGames)) report(`wrote ${file} for this run`);
    }
    const result = await launchProfile(config, { ...options, fresh }, apiKey, started);
    writeLastBuild(config.cacheDir, build);
    return result;
  } catch (error) {
    // Nothing of this launch is running any more: its folders go back now, not at a later down.
    if (pending !== undefined && runningVortex() === undefined)
      await settlePendingRestores({ clean: true, write: report }).catch((restoreError: unknown) =>
        report(restoreError instanceof Error ? restoreError.message : String(restoreError)),
      );
    throw error;
  }
}

const LAST_BUILD_FILE = "last-build.json";

/** The build the last successful launch on this cache ran, if recorded. */
export function readLastBuild(cacheDir: string): string | undefined {
  try {
    const value = readJsonFile<{ build?: unknown }>(path.join(cacheDir, LAST_BUILD_FILE));
    return typeof value.build === "string" ? value.build : undefined;
  } catch {
    return undefined;
  }
}

function writeLastBuild(cacheDir: string, build: string): void {
  fs.writeFileSync(path.join(cacheDir, LAST_BUILD_FILE), JSON.stringify({ build }, null, 2));
}

/** A launch of another build than the last one on the same cache starts from the baseline. */
export function buildChanged(lastBuild: string | undefined, build: string): boolean {
  return lastBuild !== undefined && !sameBuild(lastBuild, build);
}

async function launchProfile(
  config: HarnessConfig,
  options: BootstrapOptions,
  apiKey: string,
  started: number,
): Promise<BootstrapResult> {
  const report = options.onProgress ?? ((): void => undefined);
  const builtAt = await ensureExtensionBuilt({ rebuild: options.rebuildExtension });
  report(`extension ready (${builtAt})`);
  report(`target: ${config.target.kind} — ${config.target.executable}`);

  const snapshot = snapshotDir(config, apiKey, options.skipGame);
  const live = liveDir(config);

  if (options.rebuildSnapshot === true && fs.existsSync(snapshot)) {
    removeInstanceDir(snapshot);
  }

  // The disposable game keeps the files an earlier profile deployed. A fresh profile knows of no
  // deployment, so Vortex asks "Purge files from different instance?" and the game never becomes
  // active: the game folder is emptied before every fresh profile, the baseline's included.
  // A registered copy keeps the real game's files, so only what an earlier profile deployed (its
  // manifests list it) is removed: otherwise the same purge prompt blocks every install and deploy.
  const resetGame = (when: string): void => {
    if (options.preserveGameFixture === true) return;
    if (
      resetDisposableGameData(config, isBethesdaSandbox(config) ? { keep: ["Fallout4.esm"] } : {})
    ) {
      report(`cleared the disposable game's deployed files ${when}`);
      return;
    }
    if (
      options.skipGame !== true &&
      config.gamePath !== undefined &&
      findGameCopy(config.gameId, config.gamePath) !== undefined
    ) {
      const removed = removeCopyDeployments(config.gamePath);
      if (removed.length > 0)
        report(
          `removed an earlier deployment from the game copy ${when} (${String(removed.length)} file(s))`,
        );
    }
  };

  const cold = !isUsableSnapshot(snapshot, apiKey, config.gameId, buildOf(config.target));
  if (cold) {
    report("no usable snapshot — running a cold bootstrap (this happens once)");
    resetGame("before building the baseline");
    await buildSnapshot(config, apiKey, snapshot, options);
    // The live dir was produced from an older snapshot; it must not survive.
    removeInstanceDir(live);
  }

  const liveMarker = readMarker(live);
  // Preserve matching legacy working profiles during the first upgrade.
  const legacyMatch =
    liveMarker?.snapshotKey === undefined &&
    liveMarker?.schemaVersion === SNAPSHOT_SCHEMA_VERSION &&
    sameBuild(liveMarker.build, buildOf(config.target)) &&
    liveMarker?.apiKeyFingerprint === fingerprint(apiKey) &&
    liveMarker?.gameId === config.gameId &&
    (options.skipGame === true
      ? liveMarker.gameSkipped === true
      : liveMarker?.gamePath === readMarker(snapshot)?.gamePath);
  const liveUsable =
    fs.existsSync(path.join(live, "userData")) &&
    options.fresh !== true &&
    (liveMarker?.snapshotKey === path.basename(snapshot) || legacyMatch);
  const tier: BootstrapResult["tier"] = cold ? "cold" : liveUsable ? "warm" : "reset";

  if (!liveUsable) {
    report("seeding the working directory from the snapshot");
    removeInstanceDir(live);
    fs.cpSync(snapshot, live, { recursive: true });
    // The reset profile has deployed nothing, so neither may its disposable game.
    resetGame("for the reset profile");
  }

  // Both are idempotent, and both matter on the warm path, which does not go
  // through buildSnapshot: the extension is the thing most likely to have been
  // rebuilt since the snapshot was taken, and the appData layout must exist
  // before Vortex starts.
  prepareUserDataDir(live, config.target.appName);
  installMcpExtension(live);
  if (options.keepDownloads !== undefined && options.skipGame !== true) {
    const kept = linkKeptDownloads(live, config.gameId, options.keepDownloads);
    report(
      `kept downloads: ${config.gameId} downloads go to ${kept.folder}${kept.created ? "" : " (already linked)"}`,
    );
  }

  report(`launching Vortex (${tier})`);
  const instance = await launchVortex({
    userDataDir: live,
    config,
    onProgress: report,
    onProcessSpawn: options.onProcessSpawn,
  });
  if (liveUsable && legacyMatch && liveMarker) {
    fs.writeFileSync(
      path.join(live, MARKER_FILE),
      JSON.stringify({ ...liveMarker, snapshotKey: path.basename(snapshot) }, null, 2),
    );
  }

  // Re-assert both on every start. Cheap, and it turns "the snapshot was subtly
  // wrong" into a self-healing case rather than a mysterious failure later.
  const auth = await instance.mcp.call<{ oauthPresent: boolean }>("nexus_auth_status");
  if (apiKey !== ANONYMOUS && !auth.oauthPresent) await seedLogin(instance.mcp, apiKey);

  const game =
    options.skipGame === true
      ? { gameId: config.gameId, gamePath: "(skipped)", activated: false, alreadyKnown: false }
      : await ensureGameManaged(instance.mcp, config.gameId, { gamePath: config.gamePath, config });
  report(
    options.skipGame === true
      ? "skipped game setup (--no-game)"
      : `active game: ${game.gameId} (${game.gamePath})`,
  );
  // Whether or not this launch asked for it: a warm profile started with --keep-downloads keeps
  // its junction, and its archives need their metadata back after any reseed.
  if (options.skipGame !== true)
    await restoreKeptDownloads(instance.mcp, live, config.gameId, { report });

  // Said on every start until it is done, because the cost of not knowing is
  // paid much later: collections are the one thing an API key cannot buy, and
  // the failure otherwise shows up as a download that 401s minutes into a run.
  if (!auth.oauthPresent) {
    report(
      "no Nexus login captured yet — collections will not install. Log in through " +
        "`doodlebot setup --oauth` during initial setup if you need collections.",
    );
  }

  return { instance, tier, game, elapsedMs: Date.now() - started };
}

/**
 * Cold path: produce a reusable snapshot of a logged-in, game-managed instance.
 *
 * The clean `vortex_quit` at the end is load-bearing. Vortex flushes pending
 * state diffs only on a proper window close; a hard kill here would snapshot a
 * half-written state database, and the damage would not show up until some
 * later warm start behaved oddly.
 */
/**
 * Promote the running instance's working directory to be the new snapshot.
 *
 * This is how an interactive Nexus login is kept. Collections need OAuth, OAuth
 * needs a captcha, and a captcha cannot be automated — so the login is done by
 * hand once and then has to survive, or every `--fresh` costs another one.
 *
 * It copies the directory wholesale rather than reading the credential out of
 * Vortex's state and re-seeding it the way the API key is. Copying keeps the
 * secret as opaque bytes that this code never looks at, which is both safer and
 * considerably less work than reproducing whatever shape Vortex stores tokens
 * in. Vortex is shut down cleanly first: it flushes pending state on window
 * close, and a snapshot taken around a half-written state database is worse
 * than no snapshot, because it fails much later and looks like corruption.
 */
export async function captureLogin(
  config: HarnessConfig,
  options: { onProgress?: (message: string) => void } = {},
): Promise<string> {
  const report = options.onProgress ?? ((): void => undefined);
  const live = liveDir(config);
  if (!fs.existsSync(path.join(live, "userData"))) {
    throw new ConfigError(
      "There is no working directory to capture. Start an instance with `doodlebot up`, " +
        "log in through Vortex's Log in button, then run this again.",
    );
  }

  const apiKey =
    config.apiKey?.trim() === "" || config.apiKey === undefined ? ANONYMOUS : config.apiKey.trim();
  const existing = readMarker(live);
  const snapshot = snapshotDir(config, apiKey, existing?.gameSkipped);
  if (existing?.snapshotKey !== path.basename(snapshot)) {
    throw new ConfigError(
      "The running profile uses different settings. Repeat the same --installed, --game, --game-path and --cache-dir flags used for setup.",
    );
  }
  // The same rule as bootstrap: a running harness Vortex of another cache is refused, never
  // asked over its port for a login or stopped as this cache's leftover.
  const running = runningVortex();
  if (running !== undefined && normalizedPath(running.cacheDir) !== normalizedPath(config.cacheDir))
    assertNoHarnessVortex("saving the login");
  const mcp = new VortexMcpClient({ port: config.mcpPort, token: config.mcpToken });
  await requireOAuth(mcp);

  report("stopping Vortex so its state is flushed to disk");
  await stopStaleInstance(config, report);

  report("capturing the verified profile; refreshed OAuth credentials are cached separately");
  const login = loginDir(config);
  removeInstanceDir(login);
  fs.mkdirSync(login, { recursive: true });
  removeInstanceDir(snapshot);
  copyProfile(live, snapshot);

  const marker: SnapshotMarker = {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    gameId: config.gameId,
    gamePath: existing?.gamePath ?? config.gamePath ?? "",
    createdAt: new Date().toISOString(),
    apiKeyFingerprint: fingerprint(apiKey),
    loginCaptured: true,
    snapshotKey: path.basename(snapshot),
    gameSkipped: existing?.gameSkipped === true,
    build: buildOf(config.target),
  };
  fs.writeFileSync(path.join(snapshot, MARKER_FILE), JSON.stringify(marker, null, 2));
  fs.writeFileSync(path.join(login, MARKER_FILE), JSON.stringify(marker, null, 2));
  fs.writeFileSync(path.join(live, MARKER_FILE), JSON.stringify(marker, null, 2));
  report(`snapshot updated at ${snapshot}`);
  // Vortex exited cleanly above: its run's user folders go back now.
  await settlePendingRestores({ clean: true, write: report });
  return snapshot;
}

async function buildSnapshot(
  config: HarnessConfig,
  apiKey: string,
  snapshot: string,
  options: BootstrapOptions,
): Promise<void> {
  const report = options.onProgress ?? ((): void => undefined);

  if (
    options.skipGame !== true &&
    config.target.args.some((arg) => /^--(?:game|profile)(?:=|$)/.test(arg))
  ) {
    throw new ConfigError(
      "Cold game setup cannot override a target's --game or --profile argument.",
    );
  }

  // Built in place rather than in a staging directory that gets renamed at the
  // end. A directory rename on Windows fails with EPERM for reasons that have
  // nothing to do with Vortex still running — an indexer or scanner holding a
  // transient handle on any descendant is enough, and retrying does not help.
  // Atomicity comes from the marker file instead: it is written last, and
  // isUsableSnapshot requires it, so an interrupted run leaves a markerless
  // directory that is simply treated as absent and rebuilt.
  removeInstanceDir(snapshot);
  const hasLogin = fs.existsSync(authCacheFile(config));
  if (hasLogin) report("cold: reusing the local OAuth cache with a clean profile");
  prepareUserDataDir(snapshot, config.target.appName);
  installMcpExtension(snapshot);

  report("cold: starting a blank Vortex");
  const launchOptions = {
    userDataDir: snapshot,
    config,
    onProgress: report,
    onProcessSpawn: options.onProcessSpawn,
  };
  let game = await withSnapshotInstance(launchOptions, async (instance) => {
    const auth = await instance.mcp.call<{ oauthPresent: boolean }>("nexus_auth_status");
    if (auth.oauthPresent) {
      report("cold: cached OAuth credentials present; Vortex manages refresh");
    } else if (apiKey === ANONYMOUS) {
      report("cold: no API key — skipping login");
    } else {
      report("cold: seeding login from the API key");
      await seedLogin(instance.mcp, apiKey);
    }

    report("cold: registering the game");
    const registered =
      options.skipGame === true
        ? { gameId: config.gameId, gamePath: "(skipped)", activated: false, alreadyKnown: false }
        : await ensureGameManaged(instance.mcp, config.gameId, {
            gamePath: config.gamePath,
            activate: false,
            config,
          });

    report("cold: quitting cleanly to flush state");
    return registered;
  });

  if (options.skipGame !== true) {
    report("cold: managing the registered game through Vortex's --game startup");
    const manageConfig = {
      ...config,
      target: { ...config.target, args: [...config.target.args, "--game", config.gameId] },
    };
    game = await withSnapshotInstance(
      { ...launchOptions, config: manageConfig },
      async (instance) => {
        await waitForGameStartup(instance.mcp, config.gameId);
        const discovered = await instance.mcp.call<{ path?: string } | null>("vortex_query", {
          path: ["settings", "gameMode", "discovered", config.gameId],
        });
        if (
          !discovered?.path ||
          path.resolve(discovered.path).toLowerCase() !== path.resolve(game.gamePath).toLowerCase()
        ) {
          throw new ConfigError("Vortex managed a different game path during cold setup.");
        }
        return { ...game, activated: true };
      },
    );
  }

  // The extension is reinstalled on every launch anyway, and leaving it out
  // keeps the snapshot small and free of a stale copy.
  fs.rmSync(path.join(snapshot, "userData", "plugins", MCP_EXTENSION_ID), {
    recursive: true,
    force: true,
  });

  // Written last — this is what marks the snapshot complete and usable.
  const marker: SnapshotMarker = {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    gameId: game.gameId,
    gamePath: game.gamePath,
    createdAt: new Date().toISOString(),
    apiKeyFingerprint: fingerprint(apiKey),
    loginCaptured: hasLogin,
    snapshotKey: path.basename(snapshot),
    gameSkipped: options.skipGame === true,
    build: buildOf(config.target),
  };
  fs.writeFileSync(path.join(snapshot, MARKER_FILE), JSON.stringify(marker, null, 2));
  report(`cold: snapshot cached at ${snapshot}`);
}

/** A failed cold phase must retain its first failure even if shutdown also fails. */
async function withSnapshotInstance<T>(
  options: Parameters<typeof launchVortex>[0],
  work: (instance: VortexInstance) => Promise<T>,
): Promise<T> {
  const instance = await launchVortex(options);
  let failed = false;
  let failure: unknown;
  let result: T | undefined;
  try {
    result = await work(instance);
  } catch (error) {
    failed = true;
    failure = error;
  }
  let stopFailed = false;
  let stopFailure: unknown;
  try {
    await instance.stop();
  } catch (error) {
    stopFailed = true;
    stopFailure = error;
  }
  if (failed && stopFailed) {
    throw new AggregateError(
      [failure, stopFailure],
      "Cold setup and Vortex shutdown both failed.",
      {
        cause: failure,
      },
    );
  }
  if (failed) throw failure;
  if (stopFailed) throw stopFailure;
  return result as T;
}
