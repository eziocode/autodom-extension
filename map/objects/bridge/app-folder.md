---
type: object
cluster: bridge
universe: live
status: verified
verified: 2026-12-19 @ f9a1955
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
- Three entries: `server/` (the bridge), `extension/` (what the browser loads), `install.json`
  (the record).
- Kind: `installKind(serverDir, { appDir, isGit })` is `owned` when `serverDir` is `<appDir>/server`,
  else `clone` when a git checkout, else `bundle` (an unpacked release download).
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
- Bootstrap (`ensureAppInstalled({ packageRoot, appDir, launcherVersion })`): a half is present
  when `server/index.js` / `extension/manifest.json` exists, and a present half is never touched.
  A missing half is copied into `<appDir>/.staging-<pid>-<random>/` and renamed into place;
  losing that rename to another launcher counts as present. The server half gets the package's
  `node_modules/` as `server/node_modules/`, or, when its dependencies were hoisted beside the
  package (npx, a local-folder install), the packages of the `node_modules` folder holding them
  (symlinks followed). It is never placed unless every dependency in `server/package.json`, and
  every dependency of those, resolves from inside the staged server; otherwise
  `ensureAppInstalled` rejects and the launcher reports it. A partial half (folder without its
  file) is moved into the staging folder and replaced. The staging folder is always removed, and
  each run first sweeps `.staging-<pid>-*` folders whose process is gone (a crash mid-copy).
  `install.json` gets
  `{ launcherVersion, source: "npm" }` whenever either differs, so `npm update -g autodom` is
  recorded even when nothing is copied.
- Server path: bootstrap, then `repairNativeHostIfMissing` (failures ignored; it registers only
  when the registered `native-host.js` is gone), then `node <app>/server/index.js <args>` with
  inherited stdio, `AUTODOM_LAUNCHER_PID` and `AUTODOM_LAUNCHER_VERSION`; SIGINT and SIGTERM are
  forwarded, SIGHUP ignored, the child's exit code is the launcher's (the `server/cli.js`
  pattern). Nothing goes to stdout (the MCP channel); notes are one stderr line each.
- `setup`: bootstrap, then `node <app>/server/setup/cli.js …`; one stderr line and exit 1 when
  that file is missing.
- Postinstall guard (`shouldRunPostinstall({ uid, env })`): runs only when `uid` is not 0 (no
  root-owned folder under `sudo`), `npm_config_global` is `"true"`, and
  `AUTODOM_SKIP_POSTINSTALL` is unset. It bootstraps and claims the helper with
  `installNativeHost`, swallows every error, prints nothing and exits 0. `autodom.mjs` imports
  only Node built-ins statically; the bootstrap and `app-home.js` modules and the app folder
  (which calls `os.homedir()`, throwing when there is no home) are loaded inside that one try.
- Too old: when `<app>/server/package.json` has `autodom.minLauncher` and `launcherTooOld` says
  so, one stderr line asks for `npm update -g autodom`.
- `--version` prints `autodom <launcher> (app <server/package.json version | not installed>)`.

The package itself is built by `scripts/build-npm-package.mjs` (see [version](version.md)).

Citations: `server/app-home.js` (`appDir`, `installKind`, `readInstallRecord`, `writeInstallRecord`, `ensureInstallMarker`, `MARKER_FILE`, `launcherTooOld`); `launcher/bootstrap.mjs` (`resolveCommand`, `ensureAppInstalled`, `shouldRunPostinstall`); `launcher/autodom.mjs`

## Connected to

- **owns:** the definition of the product folder, its install record and the extension marker.
- **owned-by:** whoever imports `server/app-home.js` (no process owns it; it holds no state);
  the npm launcher creates the folder.
- **joins:** [version](version.md) (the versions the record and `launcherTooOld` compare);
  [update-manifest](update-manifest.md) (the updater keeps the folder current);
  [native-host](native-host.md) (the launcher repairs or, at postinstall, claims the helper).
- **looks-like-but-is-not:** `~/.autodom/`, the lower-case state folder for the active-browser file
  ([active-browser](active-browser.md)); the lockfile ([lockfile](lockfile.md)) in the OS temp folder.

## If you change this

- **Hits:** the folder name or the `AUTODOM_APP_DIR` override moves where the launcher installs and
  where the updater looks; the `install.json` field names and the marker file shape are read by
  later callers (launcher, bridge, extension) and by users' existing folders.
- **Hits (launcher):** the sentinel files decide what is re-copied; anything printed on the server
  path corrupts the IDE's MCP stream; the bin path and the postinstall command are pinned in the
  package's `package.json` by `scripts/build-npm-package.mjs`; the setup path is
  `server/setup/cli.js`.
- **Does not hit:** `~/.autodom/` state files and the bridge lockfile.

## Surfaces

| Surface | Role |
|---|---|
| launcher | creates the folder, writes the record, repairs or claims the helper |
| bridge / updater | read and write the record, ask `installKind`, call `ensureInstallMarker` |
| extension | reads `extension/install-marker.json` |

## See

- Source: `server/app-home.js`, `launcher/bootstrap.mjs`, `launcher/autodom.mjs`
- Test: `tests/app-home.test.mjs`, `tests/launcher-bootstrap.test.mjs`,
  `server/test/test-npm-launcher.cjs` (builds, installs into a temp npm prefix, runs `autodom`)
