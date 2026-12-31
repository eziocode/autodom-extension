---
type: process
status: verified
verified: 2026-12-19 @ 2f1ae7b
description: "Extension polls updates.xml every 30 min; server self-updates on SELF_UPDATE; unpacked via update.sh"
consumes: [../objects/bridge/update-manifest.md, ../objects/bridge/version.md]
produces: [../objects/bridge/self-restart.md]
---

# update

How installed copies move to a new version.

## Input → Movement → Output

The extension polls the published `updates.xml`. A newer version triggers Chrome's update check
(packed installs) or, for unpacked installs, asks the bridge to download, verify and swap the
files. The server then restarts itself in place onto the new code.

## Why this shape

Chrome's `requestUpdateCheck` is throttled, so a cheap XML poll decides when to call it. Unpacked
installs cannot be updated by Chrome, so the bridge does it with checksum-verified archives.

## Steps

1. Alarm `autodom-periodic-update-check` every 30 min
   (`extension/background/service-worker.js:508-511`, created `:15432`).
2. `_runExtensionUpdateCheckNow` (`:15249`) → `_requestPublishedUpdateManifest` fetches
   `update_url` (`:14910-14912`).
3. Newer → `requestUpdateCheck` (`:14617-14631`) / `onUpdateAvailable` sets pending (`:15468`);
   unpacked → `_maybeAutoSelfUpdateViaBridge` (`:15031`, deferred while an agent run is active).
   Gate: when the extension knows it was loaded from somewhere other than the bridge's owned
   folder (`_installPlace.extension === "elsewhere"`, see
   [app-folder](../objects/bridge/app-folder.md)), `_maybeAutoSelfUpdateViaBridge` returns false
   and `_startBridgeSelfUpdate` sends every `SELF_UPDATE` (popup button, server sync) with
   `scope: "server"`, so the bridge never replaces an `extension/` folder the browser does not
   load. `owned` and `unknown` (a clone, a bundle, an older bridge) behave as before.
4. Server: `SELF_UPDATE` → `_handleSelfUpdate` (`server/index.js:4967`) →
   `_runSelfUpdateInBackground` (`:4991`) using `server/update-utils.js`
   (`validateUpdateMetadata`, `downloadVerifiedArchive`, `atomicReplaceDirectories`). When
   `extension/` was swapped in an owned install, `_reensureInstallMarker` (`:1594`) writes
   `install-marker.json` back before the result is sent.
   The owned folder (`~/AutoDOM`, see [app-folder](../objects/bridge/app-folder.md)) has no
   `.git`, so it takes the share-bundle path like any bundle: both halves swap together
   (`scope: "server"` swaps only `server/`), `node_modules` is carried over when the lockfile is
   unchanged (npm runs only when dependencies change), and `<app>/install.json` sits outside both
   swapped folders, so the swap never touches it. `server/test/test-owned-folder-update.cjs`
   covers this end to end, including a refused bundle leaving both trees and `install.json`
   byte-identical (refusal happens at download, before any swap). Rollback of a swap that fails
   half-way is covered by `server/test/test-update-utils.mjs` (`atomicReplaceDirectories`).
   On Windows a folder that is a running process's current folder cannot be renamed, so every
   process that runs the owned server (the launcher's child, the broker from `spawnBrokerProcess`,
   the helper's `startBridgeOnly`, `server/cli.js`) works in `<app>`, not `<app>/server`
   (`server/test/test-npm-launcher.cjs` check 3b).
   Firefox: an add-on cannot ask for a check, so `_runExtensionUpdateCheckNow` answers
   `{ status: "browser_updates", note }` with the text of `AutoDOMBrowser.updateNote`, and the popup
   shows it (`showUpdateNote`). An update that Firefox has downloaded still arrives through
   `onUpdateAvailable` and is applied like a pending one. `SELF_UPDATE` always goes out with
   `scope: "server"` there.
5. New server code on disk → `maybeRestartForUpdate` (`server/index.js:2268`) → relay restart.
6. Manual unpacked path: `update.sh` → `scripts/update-unpacked.mjs`.

## If you change this

- **Hits:** every installed client; `updateNote` in both browser adapters; `tests/update-flow.test.mjs`, `tests/update-unpacked-bundle.test.mjs`,
  `tests/sw-install-place.test.mjs` (the `elsewhere` gate), `server/test/test-server-self-update.cjs`,
  `server/test/test-owned-folder-update.cjs` (owned folder: both halves, marker, record,
  `launcherUpdate`).
- **Does not hit:** release CI (producer side).

## Surfaces

| Surface | Role |
|---|---|
| user | sees update prompt, can disable auto-update |
| popup | "check update" |

## See

- Objects: [update-manifest](../objects/bridge/update-manifest.md), [self-restart](../objects/bridge/self-restart.md)
- Source: `extension/background/service-worker.js:15249`
