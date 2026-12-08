# Configuration

This page lists the settings that change how doodlebot runs: flags, environment variables, and
the files it keeps. You rarely need them; the commands choose sensible defaults, and you can ask
the agent for a setting in plain words, such as "use the released Vortex" or "use port 3801".

## Where settings come from

The agent passes flags to `doodlebot` commands. Environment variables apply to every command in
the agent's session. The workspace file `<workspace>/harness/.env`, when present, supplies
private local values and is ignored by Git. An empty value counts as unset.

Use the same target, game, cache and port settings for every command on one profile.

## Paths

- Path flags such as `--dev-dir`, `--exe`, `--game-path`, `--cache-dir` and `--out` are resolved
  against the folder the command is run from, so a relative path works from any folder.
- Relative paths in environment variables, and the defaults below, are resolved against the
  workspace.
- Arguments after `doodlebot test <suite>` are passed to the suite unchanged and resolved
  against the workspace.

## Target selection

An explicit `--dev-dir` chooses that source checkout. Otherwise, when Claude is opened in a
Vortex checkout or one of its worktrees, that checkout is used: doodlebot finds it from the folder
the command runs in (the Git top level, whose `package.json` is named `@vortex/monorepo`).
`--installed` or `VORTEX_AI_INSTALLED=1` selects released Vortex instead, and `--exe` or
`VORTEX_AI_EXE` names its executable. Outside a checkout, without those choices, the installed
Vortex runs. No environment variable selects a checkout. Name the target explicitly for checks
you want to repeat.

`--release <version>` chooses an official release that `doodlebot release get <version>`
downloaded and registered. Doodlebot checks the download against the SHA-256 GitHub publishes,
and extracts it with 7-Zip into `~/.doodlebot/releases/<version>`. It never runs the installer, so
your own Vortex installation is not touched. A release that is not registered fails with
`Release <version> is not registered. Get it with doodlebot release get <version>.`
Windows executable versions often omit beta labels: `2.11.0.0` is accepted for
`2.11.0-beta.4` after the exact release asset's digest is verified. Different numeric versions
or explicitly different beta labels are refused.
`doodlebot release list` lists the registered releases. A machine with no installed Vortex
needs nothing more: `doodlebot check` and `doctor` count a registered release as the available
Vortex and tell you to use `--release <version>`.

A `--dev-dir` that is not a built Vortex checkout fails with
`--dev-dir <path> is not a built Vortex checkout: <reason>`. Starting Vortex in a checkout that
is not built fails with `This session's checkout <path> is not built: ...`, naming
`doodlebot build --checkout <path>`. `doodlebot doctor` reports either as a failing `Vortex`
check, and its `This checkout` line names the session's checkout.

`build`, `source` (except `source --clone <dir>`), `push-branch` and `pr-preflight` need a
checkout. Outside one they refuse with
`Open your coding agent in a Vortex checkout or worktree (or clone one with doodlebot source --clone <dir>).`

`doodlebot doctor` reports the baseline for the flags you give it. With `--no-game` its
`Profile cache` and `Sandbox baseline` lines describe the no-game baseline, which is separate
from the sandbox one.

## Defaults

| Setting         | Default                          | Override                               |
| --------------- | -------------------------------- | -------------------------------------- |
| Profile cache   | `<workspace>/harness/.cache`     | `--cache-dir` or `VORTEX_AI_CACHE_DIR` |
| Reports         | `<workspace>/harness/.artifacts` | `VORTEX_AI_ARTIFACT_DIR`               |
| MCP port        | 3701                             | `--port` or `VORTEX_MCP_PORT`          |
| CDP port        | 9222                             | `--cdp-port` or `VORTEX_AI_CDP_PORT`   |
| Instance record | `~/.doodlebot/instance.json`     | None                                   |

Change a cache or port only when the default conflicts with something on your machine. Whatever
cache you choose, the running test Vortex is recorded in `~/.doodlebot/instance.json`; see
[One test Vortex at a time](../concepts/one-test-vortex.md).

## Environment variables

| Variable                                    | Purpose and default                                                                                                                                                        |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VORTEX_AI_INSTALLED`                       | Prefer installed Vortex when true                                                                                                                                          |
| `VORTEX_AI_EXE`                             | Explicit released executable                                                                                                                                               |
| `VORTEX_AI_GITHUB_USER`                     | GitHub user whose Vortex fork `doodlebot source --clone` clones                                                                                                            |
| `VORTEX_AI_VORTEX_REPO`                     | Your fork as `owner/name` (also a pushable organisation fork for `push-branch`)                                                                                            |
| `VORTEX_AI_NEXUS_USER`                      | Your Nexus user name, replaced with `<nexus user>` when you share a lesson or gap                                                                                          |
| `VORTEX_AI_PNPM`                            | A pnpm of the Vortex checkout's pinned version, used instead of `pnpm dlx`. A path that names no file is reported by `doodlebot check`, and `source` and `build` refuse it |
| `VORTEX_MCP_TOKEN`                          | Bearer token for the MCP server; doodlebot creates a private one if unset                                                                                                  |
| `VORTEX_MCP_PORT`                           | MCP port; default 3701                                                                                                                                                     |
| `VORTEX_AI_CDP_PORT`                        | CDP port; default 9222                                                                                                                                                     |
| `VORTEX_AI_GAME_ID`                         | Game ID; default `fallout4`; `--sandbox` chooses the sandbox game                                                                                                          |
| `VORTEX_AI_GAME_PATH`                       | Explicit game folder                                                                                                                                                       |
| `VORTEX_AI_CACHE_DIR`                       | Profile and baseline cache; default `harness/.cache`. Only the default is signed in                                                                                        |
| `VORTEX_AI_ARTIFACT_DIR`                    | Screenshots, reports and other outputs; default `harness/.artifacts` in the workspace                                                                                      |
| `VORTEX_AI_HEADLESS`                        | Hide the window; off by default. Screenshots may be blank                                                                                                                  |
| `VORTEX_AI_PRODUCTION`                      | Require production mode for a source build                                                                                                                                 |
| `VORTEX_AI_NEXUS_API_KEY` / `NEXUS_API_KEY` | Optional legacy API key; not a login for collections                                                                                                                       |
| `VORTEX_AI_KIT`                             | Set by `doodlebot script` for the script it runs                                                                                                                           |
| `DOODLEBOT_DOCS_PYTHON`                     | Python executable for building this documentation                                                                                                                          |
| `DOODLEBOT_DOCS_BASE`                       | Git base revision for the documentation pairing check                                                                                                                      |

Both ports must be distinct integers between 1 and 65535.

## Common flags

| Flag                                                   | Effect                                                                    |
| ------------------------------------------------------ | ------------------------------------------------------------------------- |
| `--installed`, `--exe <path>`, `--dev-dir <path>`      | Choose the Vortex to run                                                  |
| `--release <version>`                                  | Run a release registered by `doodlebot release get`                       |
| `--cache-dir`, `--port`, `--cdp-port`                  | Choose the profile cache and ports                                        |
| `--sandbox`                                            | The disposable sandbox game                                               |
| `--bethesda-sandbox`                                   | A fake Fallout 4; its real Fallout 4 folders are backed up and restored   |
| `--game <id>`, `--game-path <dir>`, `--no-game`        | Manage a chosen game, or open only the global UI                          |
| `--with-api-key`                                       | Seed the legacy API key in a sandbox; normally withheld                   |
| `--headless`, `--production`                           | Hide the window; require production mode for a source build               |
| `--fresh`, `--rebuild-snapshot`, `--rebuild-extension` | Reset the working profile, rebuild the baseline, or rebuild the extension |

Flags vary by command. The [doodlebot CLI](cli.md) reference lists the commands. A few belong
to one command:

| Flag                          | Command                   | Effect                                                                                                                                                          |
| ----------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--new`                       | `game copy`               | Make another copy even when one of the same version exists                                                                                                      |
| `--older-than <days>`         | `clean`                   | What counts as old; default 30 days                                                                                                                             |
| `--dry-run`, `--yes`          | `clean`                   | List only; delete what is listed (without `--yes` it only lists)                                                                                                |
| `--touching <paths...>`       | `qa list`                 | Vortex files a change touches, relative to the Vortex root                                                                                                      |
| `--allow-logout`              | `qa list`                 | Also select entries that log out of the account (only after you agree)                                                                                          |
| `--need <need>`               | `inventory`               | The content chosen for these needs (repeatable), instead of every item                                                                                          |
| `--json`                      | `inventory`, `qa list`    | Print JSON                                                                                                                                                      |
| `--clone <dir>`               | `source`                  | Clone Vortex into that new folder, outside the workspace                                                                                                        |
| `--release <version>`         | `test <suite>`            | Run the suite on that registered release; not passed on to the suite                                                                                            |
| `--stale-ok`                  | `up`, `bootstrap`, `test` | Start a source build even though its checkout changed since the build, or it was built in the other mode                                                        |
| `--add-upstream`, `--exclude` | `source`                  | Add Nexus-Mods/Vortex as `upstream`; keep `.doodlebot/` and `.claude/worktrees/` out of Git                                                                     |
| `--optionals <who>`           | `collection`              | `skip` (default: mark every optional mod skipped), `install` (select them all) or `vortex` (choose nothing: Vortex decides, as for a user)                      |
| `--retries <n>`               | `collection`              | Retry passes, 30 seconds apart, when every failed mod failed to download with a network error (default 1; `0` turns them off). None with `--warnings-as-errors` |

A path argument is one word to the shell, so quote a path that has spaces:
`doodlebot install "C:\Users\Nexus Two\probe.zip"`. `install` refuses more than one path
instead of installing the first part of a split one, which can name another file.

## Files doodlebot keeps

| Path                                           | Contents                                                                                                             |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `~/.doodlebot/instance.json`                   | The record of the running test Vortex                                                                                |
| `~/.doodlebot/workspace.json`                  | The workspace `doodlebot link` (or `update`, when missing) recorded, read by the SessionStart hook                   |
| `~/.doodlebot/content.json`                    | Registered game copies and releases, pending restores (with the clean stop's time when a restore left files for you) |
| `~/.doodlebot/releases/`                       | Official releases extracted by `release get`                                                                         |
| `<workspace>/harness/.cache`                   | Test profiles, baselines and saved logins                                                                            |
| `<workspace>/harness/.artifacts`               | Run reports, benchmark reports, designs and other outputs                                                            |
| `<workspace>/harness/qa/`                      | The QA catalogue, checked in                                                                                         |
| `<workspace>/harness/.env`                     | Optional private local configuration                                                                                 |
| `<workspace>/dist/`                            | The built doodlebot extension                                                                                        |
| `<checkout's git folder>/doodlebot-build.json` | What `doodlebot build` built; `up` refuses a build the checkout no longer matches                                    |

Git ignores these paths in the workspace, but logs, screenshots and reports still need a privacy
check before you share them. See [Security and privacy](../security.md).

## What's next

- [Troubleshooting](../troubleshooting.md).
- [doodlebot CLI](cli.md).

Baselines within VORTEX_AI_CACHE_DIR are separated by normalized release-executable or source-checkout path. Changing builds creates a clean baseline if that build has none; --fresh copies only that build's baseline. The OAuth cache remains separate from baseline state.
