---
type: object
cluster: bridge
universe: live
status: verified
verified: 2027-01-01 @ 374a216a
title: "Setup command"
description: "autodom setup, status and uninstall: the registry of browsers, MCP clients and skill folders, and the flow over it"
entity: ../../../server/setup/flow.js
---

# Setup command

`autodom setup`, `autodom status` (also `doctor`) and `autodom uninstall`, `autodom firefox`, and `autodom revoke`
([ws-auth](../permissions/ws-auth.md)): `server/setup/cli.js`, one program with the flags `--status`,
`--uninstall`, `--revoke`, `--firefox`. In an npm install it works on the [AutoDOM folder](app-folder.md), in a clone
on the clone; `setup.sh` and `setup.ps1` install the server's packages, test the server
(`scripts/mcp-selftest.mjs`) and start it. They ask it first (`--check`) whether the options are right. They write nothing else, but for the browser policy with
`--company-policy` (`enterprise/`).

## Why this shape

Setting up means changing files of other programs on three systems. So each browser, client and skill
folder is one entry of a list with the same few functions, the flow knows none of them by name, and every
change of a file goes one careful way. Every path and outside effect is a parameter, so tests run all of
it in temporary folders.

## Shape

- `areas.js`: `AREAS` = browsers (`browser-areas.js`), the nine clients, four places for the skill file.
  An area has `detect`, `plan`, `apply`, `verify`, `remove`, browsers also `isDone`, `guide` and perhaps `ask` (the comment at its top
  has the contract and what `ctx` holds). States: `none`, `current`, `old` (an AutoDOM of another folder or
  port), `foreign` (somebody else's under our name: only with a yes of its own), `unreadable`. Old entries of
  another name are `others`: asked about one by one, left with `--yes`. `odd`: starts an AutoDOM in another
  form than `node [options] <file> …`, `autodom …` or `cmd /c autodom …` (`partsOf`, `ide-configs.js`): never
  written, and never printed, since a command line can hold secrets.
- `flow.js` (`runFlow`): detect, ask, summary, confirm, apply, guide, verify, report. One area that fails
  stops no other. It also asks servers of an old folder to retire ([bridge-roles](bridge-roles.md)), unless
  old entries were found and none was chosen. Exit codes (`EXIT`): 0 ready, 1 failed, 2 something for the
  user, 3 wrong option, 130 stopped.
- `args.js`: the options; anything unknown is an error before any change. Without a terminal it needs
  `--yes` and a list. `--browser <id|none>` is the form from before 10.1: no questions, and with
  `--no-wait` an extension that is not linked is no reason for exit code 2.
- `prompt.js`: boxes to tick, one of several, yes or no, "Enter when done"; typed numbers where there is no raw mode.
- `ide-configs.js`: where each client keeps its servers (`configLocations`), what an entry starts (`runs`),
  and the changes of it (`repointed` keeps the arguments for the server; an entry that works changes only
  its port; `describeChange` names options without values). VS Code: the file of the user profile, key `servers`; `~/.vscode/mcp.json` is only
  looked through for old entries. JetBrains: every IDE folder from 2025.1 on, two files each.
- Variables that move a client's settings are followed (`movedTo`: `CODEX_HOME`, `CLAUDE_CONFIG_DIR`,
  `GEMINI_CLI_HOME`), or a client would be called ready that reads another file. An uninstall also looks at
  the files in the record, and `verify` says when setup wrote to another place than today's. `tests/helpers/isolate.cjs` takes the variables away.
- `config-text.js`: the text of JSON, TOML and JetBrains' XML. Only the entry changes, every other
  character stays. What cannot be read throws `Unreadable` with the line and never a word of the text.
- `client-files.js` (`changeFiles`): backup `<file>.autodom-backup-<time>`, temporary file, "changed
  meanwhile?", rename; links, mode and line ends stay; several files change together or not at all. Under
  test nothing outside `AUTODOM_TEST_ROOT` (`guardTest`, [native-host](native-host.md)).
- `record.js`: `<data folder>/setup.json`, mode 0600: per area the file, the entry's name, a hash of what
  was written, whether setup made the file and which folder, and `kind`: `added`, or `changed` for an entry
  that was there before. `remove` takes out only `added` ones that are still what was written. Each save
  reads the file again under `setup.json.lock` (a stale one is renamed away, only one's own is released); it is part of `changeFiles` (`commit`), so a change without
  its note is put back.
- Browsers: the helper is registered for the chosen ones only ([native-host](native-host.md)). The
  extension is added by the user: folder and page are opened, then it waits for a new `instanceId` in the
  server's status ([active-browser](active-browser.md)). One that was there counts again when its `install` changed.
- Firefox has an `ask` before the plan: which program, and which mode (`ctx.firefox`; `--firefox-mode`).
  `firefox.js`: `findFirefoxes` reads each `application.ini`, `modesFor` is the table of editions and modes, `whyNot`
  the reason. Release, Beta and unknown never get `dev-persistent`; `dev` and `dev-persistent` need a clone.
  `firefox-dev.js`: the profile `<data folder>/firefox-dev` (to delete only by the record; its mark `autodom.json` is
  enough to go on with one that was broken off; never through a link), its start with the edition
  read again (`autodom firefox`), and `modeInUse`, which reads `signedState` of our add-on from `extensions.json` of every
  profile (`profiles.ini`): not known unless exactly one has the linked version and all are readable.
  `mozilla.js`: the signed file by [`firefox-updates.json`](update-manifest.md), setup's only requests to another server.
- Skill file: the text of `server/guide.js` (`skillFile`). Cursor gets none beside Claude Code's, which it
  reads; no folder of Cursor's for all projects is confirmed.

## Connected to

- **owns:** `setup.json`; `firefox-dev/`; the entries, skill files and helper registrations it wrote.
- **joins:** [app-folder](app-folder.md), [native-host](native-host.md), [active-browser](active-browser.md).
- **looks-like-but-is-not:** `setup.sh` / `setup.ps1`, which only prepare a clone for it.

## If you change this

- **Hits:** users' own settings files. A new client is one line in `CLIENTS` and its place in
  `configLocations`; a browser one line in `BROWSERS` (`platform.js`) and its folders in
  `server/native-host-install.js`.
- **Hits:** the popup's snippets (`extension/popup/mcp-snippets.js`) must show the same entries
  (`tests/setup-areas.test.mjs` compares them).
- **Hits:** the launcher passes `status`, `doctor`, `uninstall`, `firefox`, `revoke` on as flags (`SETUP_COMMANDS`,
  `launcher/bootstrap.mjs`), and takes the package's own copy when the app's has no `flow.js`.
- **Does not hit:** a setup that exists: its helper and entries keep working without a new run.

## Surfaces

| Surface | Role |
|---|---|
| `autodom setup`, `status`, `uninstall`, `firefox` | the user |
| `setup.sh`, `setup.ps1` | start it in a clone or share bundle |
| `scripts/jetbrains-mcp-upsert.mjs` | uses `config-text.js` and `client-files.js`; nothing calls it any more |

## See

- Source: `server/setup/`
- Test: `tests/setup-*.test.mjs` (`setup-script` runs `setup.sh` in a copy of the clone), `server/test/test-npm-launcher.cjs`, `tests/e2e/setup.mjs` and
  `tests/e2e/firefox-modes.mjs` (real Chrome and Firefox, not in CI)
