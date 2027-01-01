---
type: object
cluster: bridge
universe: live
status: verified
verified: 2026-12-19 @ aaaa0bb
title: "AutoDOM folder"
description: "~/AutoDOM: the folder the product owns (server, extension, install.json) and the helpers that read it"
entity: ../../../server/app-home.js
---

# AutoDOM folder

`server/app-home.js`: dependency-free helpers for the visible folder AutoDOM owns, `~/AutoDOM`
(`%USERPROFILE%\AutoDOM` on Windows). A launcher copies `server/` and `extension/` into it on first
run; the updater then keeps it current.

## Why this shape

An npm global install lives in a folder the package manager owns and may delete, and a browser
loading an unpacked extension needs a stable path the user can see. So the product keeps its own
copy. The helpers are pure (Node built-ins, no sockets) so the launcher, the bridge and the updater
can share one definition of "where" and "what kind".

## Shape

- Location: `appDir(env, home)` is `env.AUTODOM_APP_DIR` (resolved) when set, else `<home>/AutoDOM`.
  `~` in the override is not expanded (`path.resolve` makes it relative to the current folder), and
  a value set only in one shell is not seen by the helper the browser starts; the user docs say so.
- Three entries: `server/` (the bridge), `extension/` (what the browser loads), `install.json`
  (the record); beside them, `<half>.partial-<YYYYMMDD-HHMMSS>[-<n>]` folders the launcher moved
  aside (below), which nothing removes.
- Kind: `installKind(serverDir, { appDir, isGit })` is `owned` when `serverDir` is `<appDir>/server`,
  else `clone` when a git checkout, else `bundle` (an unpacked release download).
  `ownedInstall(serverDir, { env, home })` is the one rule every caller uses: it compares the real
  paths of `serverDir` and `appDir(env, home)` (so either may come through a symlink), takes
  `isGit` from a `.git` entry in the server folder's parent, and returns `{ kind, root }` with
  `root` the app folder as configured for `owned`, else that parent. It never throws (`bundle`
  when there is no home folder).
- Renames on Windows: `renameWithRetry(from, to, { rename, platform, sleep })` (and
  `renameWithRetrySync`) retry `EPERM`, `EACCES` and `EBUSY` on win32 ten times, waiting
  `RENAME_RETRY_DELAYS_MS` (50 ms growing to 1 s, about 5 s in all); any other error, and every
  failure elsewhere, is final. Used by `writeInstallRecord`, the launcher's `placeHalf` and the
  helper's `writeFileAtomic`.
- `install.json` fields, each a string or `null`: `launcherVersion` (the launcher that last copied
  the folder), `source` (how it got there, e.g. `npm`), `marker`. `readInstallRecord` gives every
  field `null` for a missing or unreadable file; `writeInstallRecord` merges a patch, creates the
  folder, and never throws. It writes a temporary file in the same folder and renames it over
  `install.json` (removing the temporary file on failure), so two launchers starting at once never
  leave or read a truncated record.
- Marker: `ensureInstallMarker(dir)` returns the record's `marker` (a 32-hex-char value is created
  and saved when absent) and writes `{"marker": "<value>"}` to `extension/install-marker.json`
  (`MARKER_FILE`) when that file is missing or differs, so the extension can read back which
  install it came from even after an update replaced the `extension/` folder. It returns `null`
  and writes nothing when `extension/manifest.json` is absent.
- `launcherTooOld(launcherVersion, minLauncher)`: true only when both are `X.Y.Z` and the first is
  lower, compared numerically per part.

## The launcher (npm `autodom`)

`launcher/autodom.mjs` is the npm bin (`bin/autodom.mjs` in the package); its logic is in
`launcher/bootstrap.mjs` (`bin/bootstrap.mjs`), which imports the package's own
`server/app-home.js`. Modules of the installed app (`native-host-install.js`) are imported from
`<app>/server` at run time by `pathToFileURL`.

- Commands (`resolveCommand`): `setup …`, `--postinstall`, `--version`/`-v`, `--help`/`-h`;
  anything else, including no arguments, is the server and every argument passes through.
  `--help` (`printHelp`) shows the install as one line, or as two lines (`npm install -g @aswincodes/autodom`,
  `autodom setup`) when `process.platform` is `win32`: Windows PowerShell 5.1 rejects `&&`.
- Bootstrap (`ensureAppInstalled({ packageRoot, appDir, launcherVersion, log })`): a half is present
  when `server/index.js` / `extension/manifest.json` exists, and a present half is never touched.
  A missing half is copied into `<appDir>/.staging-<pid>-<random>/` and renamed into place
  (`renameWithRetry`); losing that rename to another launcher counts as present. The server half gets the package's
  `node_modules/` as `server/node_modules/`, or, when its dependencies were hoisted beside the
  package (npx, a local-folder install), the packages of the `node_modules` folder holding them
  (symlinks followed). It is never placed unless every dependency in `server/package.json`, and
  every dependency of those, resolves from inside the staged server; otherwise
  `ensureAppInstalled` rejects and the launcher reports it. A partial half (folder without its
  file) is never deleted: before the new half is placed it is renamed aside to
  `<appDir>/<half>.partial-<YYYYMMDD-HHMMSS>` (local time; `-2`, `-3`… when taken), outside any
  staging folder, and `log` (default stderr) gets one line, `AutoDOM: moved an incomplete <half>
  folder aside to <path>`. When the extension half was placed by this run, `ensureInstallMarker`
  writes the record's marker into it (best effort). The staging folder is always removed, and
  each run first sweeps `.staging-<pid>-*` folders whose process is gone (a crash mid-copy).
  `install.json` gets
  `{ launcherVersion, source: "npm" }` whenever either differs, so `npm update -g @aswincodes/autodom` is
  recorded even when nothing is copied.
- Server path: bootstrap, then `repairNativeHostIfMissing` (failures ignored; it registers only
  when the registered `native-host.js` is gone), then `node <app>/server/index.js <args>` with
  inherited stdio, `AUTODOM_LAUNCHER_PID` and `AUTODOM_LAUNCHER_VERSION`, and `<app>` (not
  `<app>/server`) as its current folder: Windows refuses to rename a folder that is a running
  process's current folder, and the updater renames `server/` first (the broker spawn and the
  helper's `startBridgeOnly` do the same); SIGINT and SIGTERM are
  forwarded, SIGHUP ignored, the child's exit code is the launcher's (the `server/cli.js`
  pattern). Nothing goes to stdout (the MCP channel); notes are one stderr line each.
- `setup`: bootstrap, then `node <app>/server/setup/cli.js …`; one stderr line and exit 1 when
  that file is missing. What that command does is below.

## `autodom setup` (guided install)

`server/setup/cli.js` (`runSetup`, every outside effect a parameter: `io`, `run`, `sleep`,
`ensureBridge`, `status`, `now`, plus `exists` / `has` probes and `home`, and for the move
`ideConfigs` (`{ configLocations, findOldEntries, rewriteEntry }` over `node:fs`), `retire`
(`retireBridge`) and `readLock` (`readBridgeLock`)) over the pure tables in
`server/setup/platform.js`. Flags `--port <n>` (default 9876), `--browser <id|none>`,
`--no-wait`. Prints to stdout, two-space indent, `~` for the home folder when a path is inside it.

Firefox has no extensions page for this folder: a browser with an `addonUrl` in the table gets the
link of the add-on's page at Mozilla and its own steps (`printAddonSteps`), and nothing is revealed,
copied or opened. `addonPublished` first asks Mozilla's public API (`addonApi`, 5 s, only when Firefox was
chosen) which version is on the page: one older than `FIREFOX_ADDON_MIN`, or no add-on, prints that and
ends setup without a link and without waiting; no clear answer prints the link with the version it needs. The browser is chosen before the folder is shown. Firefox as the only one found is asked
about; without a terminal it is only named (`autodom setup --browser firefox`).

- `<app>/extension/manifest.json` missing: `  ✗ AutoDOM is not installed in <app>. Run: npm install
  -g autodom`, exit 1. Otherwise `ensureInstallMarker(app)`, `  ✓ Installed to <app>`.
- Claims the helper: `installNativeHost({ serverDir: <app>/server, env })`; `✓ Helper registered
  for N browsers`, or `! No browser found …` when nothing was registered
  ([native-host](native-host.md)).
- Old IDE entries (the move from a clone): `findOldEntries` over `configLocations({ platform,
  home, env })` with `appDir: <app>` (below). Any entry or unreadable file prints `  Found AutoDOM
  in <n> tool setting(s) that point(s) at an old folder` (n counts both). Without a TTY nothing is
  changed: that line ends `. Run "autodom setup" in a terminal to update them, or change each to
  the command autodom.`, then `    <tool> (<file>)` per entry. On a TTY it ends `:`, then per entry
  `  Use autodom in <tool> (<file>)? [Y/n] ` (a `~/.claude.json` project entry reads `<tool> for
  <project>`, the project path `~`-shortened, here and in its ✓ / left / could-not-update lines;
  empty, `y`, `yes` in any case is yes, anything else no; a prompt closed by Ctrl-C or Ctrl-D
  answers `null`: that entry and every later one print `  - <tool> left as it is`, then setup
  returns 130 (`EXIT_INTERRUPTED`) with nothing more done: no unreadable snippets, retire, reveal,
  browser page or wait): yes is one `rewriteEntry(entry, { platform })` and `  ✓ <tool> now uses autodom (backup:
  <path>)`, or when it throws `  ! Could not update <tool> (<file>): <message>. Add this yourself:`
  and the snippet, then the next entry; no is `  - <tool> left as it is`. Each unreadable file:
  `  ! Could not read <file>: <error>. Add this yourself:` and the snippet. Snippet (six-space
  indent, `ideSnippet`): the popup's own `snippetFor` text, from
  `extension/popup/mcp-snippets.js` run in a `node:vm` context (`popupSnippets`; the package and
  `~/AutoDOM` ship `extension/` beside `server/`), setup's tool name mapped by `SNIPPET_IDS`
  (both VS Code files → `vscode`, both JetBrains ones → `jetbrains`): `claude mcp add --scope
  user …` for Claude Code, TOML for Codex, JSON `servers` with `"type": "stdio"` for VS Code,
  the Settings steps for JetBrains, `mcpServers` JSON otherwise; `cmd /c autodom` on win32,
  `--port <n>` for another port (the entry's, or setup's for an unreadable file). A VS Code file
  that already uses `mcpServers` (the entry's `json-mcpServers` format, or an unreadable file's
  `serversKey` from `findOldEntries`) gets the snippet under that key. `  Restart those tools to
  use the new setting.` when anything was rewritten or a snippet shown.
- Old bridge (`retireOld`): one `status(port)` question; a reply whose `install.kind` is not
  `owned` (no `install` counts as not owned) gets `retire(port)` ([bridge-roles](bridge-roles.md)),
  unless old entries were offered on a TTY and every one was declined (the old bridge stays, as
  chosen): `  ✓ The old AutoDOM bridge will stop once nothing is using it` on `ok`, else `  ! The
  old AutoDOM bridge is still running. Restart your AI tools, then stop it: node
  "<root>/server/index.js" --stop` (` --port <n>` for another port; root from the reply's
  `install.root`, else two folders up from the lock's `serverPath`, printed in full) or, root
  unknown, `… Restart your AI tools and browser, then run autodom setup again.` No reply:
  nothing. Then the same for each distinct other port a rewritten entry names (`entry.port`, null
  counting as 9876), with `The old AutoDOM bridge on port <n>` in both lines.
- Reveals `<app>/extension` (`revealCommand`: `open -R`, `explorer /select,"<path>"` with
  `verbatim: true`, which the runner turns into `windowsVerbatimArguments` so the quotes reach
  explorer and a space survives, `xdg-open <parent>`) and puts its path on the clipboard (`clipboardCommand`: `pbcopy`, `clip`, `wl-copy`,
  `xclip -selection clipboard`; the text goes on stdin as `clipboardInput` gives it: UTF-8, or on
  Windows UTF-16LE with a byte-order mark, the only form `clip` reads without the console code
  page mangling `José`); one line for whichever worked.
- Browser (`BROWSERS`: chrome, edge, brave, ulaa, vivaldi, chromium, arc; `detectBrowsers` checks
  `/Applications/<macApp>.app` on macOS; on Windows `<winPath>` under `%LOCALAPPDATA%`,
  `%ProgramFiles%`, `%ProgramFiles(x86)%` (names read case-insensitively from `env`), else
  `winExe` on PATH; the executable on PATH on Linux): `--browser` wins and
  never asks; one found is used; two or more on a TTY ask `Which browser? [1] …` (an empty or
  invalid answer opens none); without a TTY none. `extensionsPageCommand` opens
  `chrome://extensions` (`open -a <app>` on macOS, the browser's binary elsewhere, by its full
  install path on Windows); otherwise it prints `Open this page in your browser: chrome://extensions`.
- Two numbered steps, then the full extension path to paste after Load unpacked. After a move
  (old entries found, an old bridge, or `registeredElsewhere` before this run) step 2 is `Remove
  the AutoDOM you loaded from the old folder, then drag …` and `(An AutoDOM installed by your
  company stays as it is.)` follows the paste line.
- Wait (skipped by `--no-wait`, exit 0): `ensureBridge(port)` (`ensureBroker` with
  `<app>/server/index.js`; its `{ ok, spawned }` is kept), then the baseline: the `instanceId`s
  `status(port)` lists (`readBridgeLock` + `queryBridgeStatus` from `server/bridge-client.js`, so
  `collectBridgeStatus().browsers` from [active-browser](active-browser.md)). When the broker was
  just spawned or that first status is null, and an earlier extension may exist, the baseline
  keeps adding every id it sees, polling every 1000 ms for 35 s (an installed extension reconnects
  within its 30 s alarm), printing nothing. "May exist": the bridge's state file for the port
  (`<AUTODOM_HOME>/active-browser.json` for 9876, else `active-browser-<port>.json`, read with
  `loadState`; skipped when the data folder cannot be found) names a chosen or last-active
  browser, or `readNativeHostRegistration({ env })`, read before this run registers the helper,
  names a `serverDir` that still has its `native-host.js` (`hostJsExists`) and that
  `ownedInstall` does not call `owned` (a clone or share bundle set up by `setup.sh`; a deleted
  clone does not count). The registration npm's postinstall writes for `<app>/server` does not count,
  so right after `npm install -g @aswincodes/autodom` there is no settle and any new id ends the wait. Then it polls every 1000 ms for 110 s; the first `instanceId` not in
  the baseline prints `✓ Linked: <its label>. You're done.` (when the old bridge on setup's port
  did not agree to retire: `✓ Linked: <its label>, still through the old bridge. Stop it as shown
  above to finish.`) and exits 0. Ids, not labels: a removed
  and re-added extension gets a new id (it keeps the id in `chrome.storage.local`, which uninstall
  clears) under the same label. The placeholder id `legacy` (the bridge renames it to the real id
  moments later) never ends the wait and never joins the baseline. Otherwise a four-line "has not
  linked yet" checklist (plus `AutoDOM could not start its bridge on port <port>…` when
  `ensureBroker` answered `ok: false`) and exit 2.
- Every command runs through `spawn` with an argument array, no shell; a failure to start counts as
  not done. `explorer` on Windows (it exits 1 even when it worked) and browser binaries (Windows,
  Linux) run detached and count as done once started.
- Postinstall guard (`shouldRunPostinstall({ uid, env })`): runs only when `uid` is not 0 (no
  root-owned folder under `sudo`), `npm_config_global` is `"true"` or `npm_config_location` is
  `"global"`, and
  `AUTODOM_SKIP_POSTINSTALL` is unset. It bootstraps and claims the helper with
  `installNativeHost`, swallows every error, prints nothing and exits 0. `autodom.mjs` imports
  only Node built-ins statically; the bootstrap and `app-home.js` modules and the app folder
  (which calls `os.homedir()`, throwing when there is no home) are loaded inside that one try.
- Too old: when `<app>/server/package.json` has `autodom.minLauncher` and `launcherTooOld` says
  so, one stderr line asks for `npm update -g @aswincodes/autodom`.
- `--version` prints `autodom <launcher> (app <server/package.json version | not installed>)`.

### Old IDE entries (`server/setup/ide-configs.js`)

The move from a clone to the npm install: entries `setup.sh` wrote still start
`node <clone>/server/index.js`. `runSetup` asks about each one (above).

- `configLocations({ platform, home, env, readdir })`: one `{ tool, file, format }` per place, in
  the popup's order, paths built with `win32` or `posix` for the platform (`darwin`/`win32`/`linux`,
  or `mac`/`win`). Desktop-app folder: `~/Library/Application Support`, `%APPDATA%` (read
  case-insensitively from `env`, else `<home>\AppData\Roaming`), or `$XDG_CONFIG_HOME` (when
  absolute) else `~/.config`. Claude Code `~/.claude.json` (`json-claude-code`: top-level
  `mcpServers` and every `projects[<path>].mcpServers`); Claude Desktop
  `<appdata>/Claude/claude_desktop_config.json`; Codex `~/.codex/config.toml` (`toml-codex`);
  Cursor `~/.cursor/mcp.json`; VS Code `~/.vscode/mcp.json` (what `setup.sh` writes) and
  "VS Code (user)" `<appdata>/Code/User/mcp.json` (`json-servers`); one "JetBrains (Copilot and AI
  Assistant)" `jetbrains-store` per folder `readdir` lists under `<appdata>/JetBrains` and, when
  set, under `$JETBRAINS_CONFIG_DIR` (the JetBrains root, as `setup.sh` read it)
  (`<IDE>/options/McpToolsStoreService.xml`); "Copilot (JetBrains)"
  `~/.config/github-copilot/intellij/mcp.json` (`json-servers`); Gemini CLI
  `~/.gemini/settings.json`; Windsurf `~/.codeium/windsurf/mcp_config.json`. The rest are
  `json-mcpServers`. Locations naming the same resolved file (case-folded on Windows) appear once.
- `findOldEntries({ locations, appDir, readFile, exists, realpath, platform })` →
  `{ entries: [{ tool, file, format, name, scope, oldCommand, oldArgs, port }], unreadable: [{ tool,
  file, error, serversKey }] }` (`serversKey`, `serversKeyIn`: `mcpServers` or `servers` as the
  raw text of a JSON file uses it, else null). Old: the command or an argument is a path ending in `server/index.js`, `server/cli.js` or
  `server/wrapper.js` (either slash; `SERVER_FILE`), its root two folders up is not `appDir` (real paths, the nearest existing parent for a missing
  one; case-folded on Windows), and the name or that path matches `/autodom/i`; or `npx` with an
  `autodom-server[@…]` argument. `autodom` / `cmd /c autodom` is never old. `port` follows
  `--port` (or `--port=`), else null. A file that fails to parse (JSON with comments, a TOML
  `command`/`args` it cannot read, a broken store attribute) is `unreadable` and gets the snippet
  instead, but only when its raw text matches `/autodom/i` and `OLD_TEXT` (`server[\\/]+(index|cli|wrapper)\.js`
  or `autodom-server`), so a commented VS Code `mcp.json` without an old entry is never reported;
  missing files and files that cannot be read (no text, e.g. `EACCES`) are skipped. Writes nothing.
- `rewriteEntry(entry, { platform, readFile, writeFile, copyFile, realpath, now, rename, remove,
  stat })` → `{ backup }`. Re-reads the real path of `entry.file`, throws when the entry is gone
  or its command/args changed, and sets command/args to `autodom` (`cmd` `/c autodom` on win),
  plus `--port <n>` when the old port was not 9876; no `args` key on mac/Linux without a port.
  JSON is re-serialised with 2-space indentation (BOM, CRLF and the trailing newline kept); TOML
  replaces only the `command` and `args` lines of `[mcp_servers.<name>]` (multi-line arrays too);
  the store replaces only its `servers` attribute (the shape `upsertStore` writes, other fields
  kept), and `llm.mcpServers.xml` is not touched. Order: build the new text, copy the file to
  `<file>.autodom-backup-<YYYYMMDD-HHMMSS>` (local time; `-2`, `-3`… when taken, `COPYFILE_EXCL`),
  write `<real>.autodom-tmp-<pid>-<hex>` with the original mode, read the real path again and
  throw `… changed while it was being rewritten; try again` when it differs from the first read
  (Claude Code saves `~/.claude.json` on its own), then `renameWithRetrySync` it over the
  real path (a symlink stays a symlink). Any failure removes the temp file and the backup and
  rethrows; the config is untouched. Imports nothing from `scripts/` (not in the npm package).

The package itself is built by `scripts/build-npm-package.mjs` (see [version](version.md)).

## Who writes the marker, who reads it

- The bridge (`server/index.js`, `SERVER_INSTALL`) works out its install once at start with
  `ownedInstall(<its server/>)` (the `.git` test is the one `classifyInstallRoot` starts with);
  an owned `root` is reported as `appDir()` gives it.
  `launcherUpdate` is `launcherTooOld(AUTODOM_LAUNCHER_VERSION || install.json launcherVersion,
  server/package.json autodom.minLauncher)` for `owned`, else false.
- Writer: only an `owned` bridge calls `ensureInstallMarker(root)`, at start and again
  (`_reensureInstallMarker`) right after a self-update swapped `extension/` (bundle, legacy zip or
  git path). A clone or share bundle is never written to.
- Carried: `SERVER_INFO.install` `{ kind, root, marker, launcherUpdate }` (`marker` null unless
  `owned`); `BRIDGE_STATUS` / `autodom_diagnostics` (`collectBridgeStatus`) carry
  `{ kind, root, launcherUpdate }`; the helper's `version` reply carries `install: { kind, root }`
  and `launcherVersion` (install.json's, or null) ([native-host](native-host.md)).
- Reader: the service worker (`_noteInstallPlace`) fetches its own
  `chrome.runtime.getURL("install-marker.json")` only when the bridge is `owned`, and calls itself
  `owned` when the file's `marker` equals the frame's, else `elsewhere`; any other bridge kind (or
  an older bridge with no `install`) leaves it `unknown`. `GET_STATUS` / `STATUS_UPDATE` carry
  `install: { bridge, extension, launcherUpdate }` (`_installPlaceNow`); the popup does not show
  it, but its migrate notice reads `bridge`. Until the current link's `SERVER_INFO` has set it
  (`_installPlaceLive`, reset in `ws.onopen`), `bridge` is the stored `lastInstallKind`, or left
  out when none is stored, so a restarted worker does not flash the banner for an npm user; an
  older bridge's `SERVER_INFO` without `install` still makes it `unknown`. `elsewhere`
  gates the updater ([update](../../processes/update.md)).
- Helper's install, for the Config tab: the runtime request `GET_INSTALL_INFO` (`_getInstallInfo`)
  answers `{ helper: { ok: true, version, launcherVersion, kind, root } | { ok: false },
  appExtensionDir }` from the helper's `version` reply (`_installInfoFromHelper`; a missing field
  is `null`, a missing or failing helper is `{ ok: false }`). It asks the helper at most once per
  `INSTALL_INFO_TTL_MS` (10 s), sharing the in-flight request, and keeps the answer in memory
  only. `appExtensionDir` (`_appExtensionDir`) is `<root>/extension` (a backslash for a
  Windows-only root) when the kind of this answer, else of the last answer that named one
  (`_lastHelperInstall`), is `owned`; otherwise `null`. Pinned in `tests/sw-install-info.test.mjs`.
- Setup hints: the worker's Bridge check / Fix texts and the popup's helper hint and
  blocked-update toast name the command by the install kind (`_setupCommandFor`): `./setup.sh` for
  `clone` and `bundle`, `autodom setup` for `owned`, an older bridge and no bridge. The kind is
  the live one, else the last one a `SERVER_INFO` gave (`_installKindNow`), which the worker keeps
  in `chrome.storage.local` `lastInstallKind` and reads at start, so a restarted worker still names
  `./setup.sh` for a clone. The worker sends it as `GET_STATUS` / `STATUS_UPDATE` `setupCommand`
  plus `setupIsScript` (the popup's toast says `Re-run <command>` for the script) and, with
  `--extension-id <id>` added for the clone form, as `helperCommand` in the Bridge check result;
  the popup only displays them. The "Set up AutoDOM" status detail is `linkStatus`'s `setupHint`
  input (`_setupHintNow`): the npm line, `setupHintFor(_platformNow())`, unless the kind is
  `clone` or `bundle`, then `Run ./setup.sh in your AutoDOM folder, then reopen this popup.` The
  npm line is `SETUP_HINT` (`Run: npm install -g @aswincodes/autodom && autodom setup`), or on Windows
  (`_platformNow`: `navigator.userAgentData.platform` / `navigator.platform` starting with `win`)
  `SETUP_HINT_WINDOWS` (`Run npm install -g @aswincodes/autodom, then autodom setup`), because Windows
  PowerShell 5.1 rejects `&&`. Pinned in `tests/sw-install-place.test.mjs` and
  `tests/link-status.test.mjs`.
- Never shipped: `scripts/build-chrome.sh` leaves `install-marker.json` out of the Chrome zip.

Citations: `server/app-home.js` (`appDir`, `installKind`, `ownedInstall`, `renameWithRetry`, `renameWithRetrySync`, `RENAME_RETRY_DELAYS_MS`, `readInstallRecord`, `writeInstallRecord`, `ensureInstallMarker`, `MARKER_FILE`, `launcherTooOld`); `launcher/bootstrap.mjs` (`resolveCommand`, `ensureAppInstalled`, `placeHalf`, `shouldRunPostinstall`); `launcher/autodom.mjs` (`printHelp`); `server/setup/cli.js` (`runSetup`, `ideSnippet`, `popupSnippets`, `SNIPPET_IDS`, `EXIT_INTERRUPTED`); `extension/popup/mcp-snippets.js` (`snippetFor`); `server/setup/platform.js` (`BROWSERS`, `revealCommand`, `clipboardCommand`, `clipboardInput`, `extensionsPageCommand`, `detectBrowsers`); `server/setup/ide-configs.js` (`configLocations`, `findOldEntries`, `serversKeyIn`, `rewriteEntry`); `server/bridge-client.js` (`readBridgeLock`, `queryBridgeStatus`, `retireBridge`); `server/browser-registry.js` (`loadState`); `server/automation-store.js` (`autodomHome`); `server/native-host-install.js` (`readNativeHostRegistration`); `server/index.js` (`SERVER_INSTALL`, `_reensureInstallMarker`, `SERVER_INFO`, `collectBridgeStatus`); `server/native-host.js` (`installInfo`); `extension/background/service-worker.js` (`_noteInstallPlace`, `_readInstallMarker`, `_installPlaceNow`, `_installKindNow`, `_setupHintNow`, `_platformNow`, `_getInstallInfo`, `_installInfoFromHelper`, `_appExtensionDir`, `INSTALL_INFO_TTL_MS`); `extension/background/link-status.js` (`linkStatus`, `setupHintFor`, `SETUP_HINT`, `SETUP_HINT_WINDOWS`)

## Connected to

- **owns:** the definition of the product folder, its install record and the extension marker.
- **owned-by:** whoever imports `server/app-home.js` (no process owns it; it holds no state);
  the npm launcher creates the folder.
- **joins:** [version](version.md) (the versions the record and `launcherTooOld` compare);
  [update-manifest](update-manifest.md) (the updater keeps the folder current);
  [native-host](native-host.md) (the launcher repairs or, at postinstall and `autodom setup`,
  claims the helper); [active-browser](active-browser.md) and [lockfile](lockfile.md) (setup's
  wait reads the bridge's linked-browser labels with the lock's token).
- **looks-like-but-is-not:** `~/.autodom/`, the lower-case state folder for the active-browser file
  ([active-browser](active-browser.md)); the lockfile ([lockfile](lockfile.md)) in the OS temp folder.

## If you change this

- **Hits:** the folder name or the `AUTODOM_APP_DIR` override moves where the launcher installs and
  where the updater looks; the `install.json` field names and the marker file shape are read by
  later callers (launcher, bridge, extension) and by users' existing folders.
- **Hits (install place):** the `SERVER_INFO.install` and helper `version` fields are read by the
  extension (and, later, the popup); an older extension ignores them, a newer extension against an
  older bridge stays `unknown` and updates as before. A marker written outside an owned install,
  or a marker shipped in a release zip, would make some other copy look `owned`.
- **Hits (launcher):** the sentinel files decide what is re-copied; anything printed on the server
  path corrupts the IDE's MCP stream; the bin path and the postinstall command are pinned in the
  package's `package.json` by `scripts/build-npm-package.mjs`; the setup path is
  `server/setup/cli.js`.
- **Hits (setup):** its lines are what a non-technical user reads (pinned in
  `tests/setup-cli.test.mjs`); the wait ends on a new `instanceId` in `BRIDGE_STATUS` `browsers`
  and prints its label, so a change to how the extension keeps its instance id, to the registry's
  labels (`Chrome 2` numbering), to the `legacy` placeholder, to the state file's name or fields
  (`active-browser*.json`, `loadState`) or to `queryBridgeStatus` changes when it ends or what it
  says; a new external command must stay an argument array and be missing from the node-only PATH
  of `server/test/test-npm-launcher.cjs` checks 7–9. The move writes users' IDE config files and
  stops another install's bridge: it must stay behind a TTY answer per entry, and `retire` only
  for a bridge that is not `owned`.
- **Hits (old IDE entries):** `ide-configs.js` writes users' own IDE config files, outside the
  repo: a change to the new command must match the popup's snippets
  (`extension/popup/mcp-snippets.js`) and the Global Constraints form; a location or format
  change decides which files are offered; the "old" rule must keep rejecting `autodom` and the
  app folder's own `server/index.js`, or a second run would rewrite again.
- **Does not hit:** `~/.autodom/` state files and the bridge lockfile.

## Surfaces

| Surface | Role |
|---|---|
| launcher | creates the folder, writes the record, repairs or claims the helper |
| `autodom setup` | claims the helper, offers to rewrite old IDE entries, retires an old bridge, shows the `extension` folder, waits for the link |
| bridge / updater | read the record, ask `ownedInstall`, call `ensureInstallMarker` (owned only) |
| helper | reports `install` and `launcherVersion` in its `version` reply |
| extension | reads `extension/install-marker.json`, reports `install` in `GET_STATUS` / `STATUS_UPDATE`, the helper's install in `GET_INSTALL_INFO` |

## See

- Source: `server/app-home.js`, `launcher/bootstrap.mjs`, `launcher/autodom.mjs`,
  `server/setup/cli.js`, `server/setup/platform.js`, `server/setup/ide-configs.js`
- Test: `tests/app-home.test.mjs`, `tests/launcher-bootstrap.test.mjs`,
  `tests/setup-platform.test.mjs`, `tests/setup-cli.test.mjs`, `tests/setup-ide-configs.test.mjs`,
  `server/test/test-npm-launcher.cjs` (builds, installs into a temp npm prefix, runs `autodom`;
  checks 7–9 run `autodom setup`),
  `tests/sw-install-place.test.mjs` (the extension side), `tests/sw-install-info.test.mjs`
  (`GET_INSTALL_INFO`), `tests/native-host.test.mjs` (the helper)
