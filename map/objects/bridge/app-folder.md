---
type: object
cluster: bridge
universe: live
status: verified
verified: 2027-01-01 @ 374a216a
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

- Commands (`resolveCommand`): `setup …`, `status`/`doctor`, `uninstall`, `revoke`, `--postinstall`,
  `--version`/`-v`, `--help`/`-h`. Another first word prints the help on stderr and exits 3; no
  arguments, or only flags, is the server and every argument passes through.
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
- `setup`: bootstrap, then `<app>/server/setup/cli.js …` in the user's own folder. `status`,
  `uninstall`, `--dry-run` and `--help` make no folder. Without `setup/flow.js` in the app (none yet, or
  from before 10.1) the package's own copy runs.

- Postinstall guard (`shouldRunPostinstall({ uid, env })`): runs only when `uid` is not 0 (no
  root-owned folder under `sudo`), `npm_config_global` is `"true"` or `npm_config_location` is
  `"global"`, and
  `AUTODOM_SKIP_POSTINSTALL` is unset. It bootstraps and renews the helper for the browsers
  that have it (`installNativeHost` with `browsers: []`; a first install registers it nowhere), swallows every error, prints nothing and exits 0. `autodom.mjs` imports
  only Node built-ins statically; the bootstrap and `app-home.js` modules and the app folder
  (which calls `os.homedir()`, throwing when there is no home) are loaded inside that one try.
- Too old: when `<app>/server/package.json` has `autodom.minLauncher` and `launcherTooOld` says
  so, one stderr line asks for `npm update -g @aswincodes/autodom`.
- `--version` prints `autodom <launcher> (app <server/package.json version | not installed>)`.

What `autodom setup`, `status` and `uninstall` do is in [setup](setup.md).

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

Citations: `server/app-home.js` (`appDir`, `installKind`, `ownedInstall`, `renameWithRetry`, `renameWithRetrySync`, `RENAME_RETRY_DELAYS_MS`, `readInstallRecord`, `writeInstallRecord`, `ensureInstallMarker`, `MARKER_FILE`, `launcherTooOld`); `launcher/bootstrap.mjs` (`resolveCommand`, `ensureAppInstalled`, `placeHalf`, `shouldRunPostinstall`); `launcher/autodom.mjs` (`printHelp`); `server/index.js` (`SERVER_INSTALL`, `_reensureInstallMarker`, `SERVER_INFO`, `collectBridgeStatus`); `server/native-host.js` (`installInfo`); `extension/background/service-worker.js` (`_noteInstallPlace`, `_readInstallMarker`, `_installPlaceNow`, `_installKindNow`, `_setupHintNow`, `_platformNow`, `_getInstallInfo`, `_installInfoFromHelper`, `_appExtensionDir`, `INSTALL_INFO_TTL_MS`); `extension/background/link-status.js` (`linkStatus`, `setupHintFor`, `SETUP_HINT`, `SETUP_HINT_WINDOWS`)

## Connected to

- **owns:** the definition of the product folder, its install record and the extension marker.
- **owned-by:** whoever imports `server/app-home.js` (no process owns it; it holds no state);
  the npm launcher creates the folder.
- **joins:** [version](version.md) (the versions the record and `launcherTooOld` compare);
  [update-manifest](update-manifest.md) (the updater keeps the folder current);
  [native-host](native-host.md) (the launcher repairs the helper, the postinstall renews it);
  [setup](setup.md).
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
- **Hits (setup):** [setup](setup.md) works on this folder and reads its `extension/`.
- **Does not hit:** `~/.autodom/` state files and the bridge lockfile.

## Surfaces

| Surface | Role |
|---|---|
| launcher | creates the folder, writes the record, repairs or renews the helper |
| `autodom setup` | writes the marker, shows the `extension` folder ([setup](setup.md)) |
| bridge / updater | read the record, ask `ownedInstall`, call `ensureInstallMarker` (owned only) |
| helper | reports `install` and `launcherVersion` in its `version` reply |
| extension | reads `extension/install-marker.json`, reports `install` in `GET_STATUS` / `STATUS_UPDATE`, the helper's install in `GET_INSTALL_INFO` |

## See

- Source: `server/app-home.js`, `launcher/bootstrap.mjs`, `launcher/autodom.mjs`
- Test: `tests/app-home.test.mjs`, `tests/launcher-bootstrap.test.mjs`,
  `server/test/test-npm-launcher.cjs` (builds, installs into a temp npm prefix, runs `autodom`),
  `tests/sw-install-place.test.mjs` (the extension side), `tests/sw-install-info.test.mjs`
  (`GET_INSTALL_INFO`), `tests/native-host.test.mjs` (the helper)
