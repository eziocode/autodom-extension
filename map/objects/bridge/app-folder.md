---
type: object
cluster: bridge
universe: live
status: verified
verified: 2026-12-19 @ 7ba346e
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
  folder, and never throws.
- Marker: `ensureInstallMarker(dir)` returns the record's `marker` (a 32-hex-char value is created
  and saved when absent) and writes `{"marker": "<value>"}` to `extension/install-marker.json`
  (`MARKER_FILE`) when that file is missing or differs, so the extension can read back which
  install it came from even after an update replaced the `extension/` folder. It returns `null`
  and writes nothing when `extension/manifest.json` is absent.
- `launcherTooOld(launcherVersion, minLauncher)`: true only when both are `X.Y.Z` and the first is
  lower, compared numerically per part.

Citations: `server/app-home.js` (`appDir`, `installKind`, `readInstallRecord`, `writeInstallRecord`, `ensureInstallMarker`, `MARKER_FILE`, `launcherTooOld`)

## Connected to

- **owns:** the definition of the product folder, its install record and the extension marker.
- **owned-by:** whoever imports `server/app-home.js` (no process owns it; it holds no state).
- **joins:** [version](version.md) (the versions the record and `launcherTooOld` compare);
  [update-manifest](update-manifest.md) (the updater keeps the folder current).
- **looks-like-but-is-not:** `~/.autodom/`, the lower-case state folder for the active-browser file
  ([active-browser](active-browser.md)); the lockfile ([lockfile](lockfile.md)) in the OS temp folder.

## If you change this

- **Hits:** the folder name or the `AUTODOM_APP_DIR` override moves where the launcher installs and
  where the updater looks; the `install.json` field names and the marker file shape are read by
  later callers (launcher, bridge, extension) and by users' existing folders.
- **Does not hit:** `~/.autodom/` state files and the bridge lockfile.

## Surfaces

| Surface | Role |
|---|---|
| launcher / bridge / updater | read and write the record, ask `installKind`, call `ensureInstallMarker` |
| extension | reads `extension/install-marker.json` |

## See

- Source: `server/app-home.js`
- Test: `tests/app-home.test.mjs`
