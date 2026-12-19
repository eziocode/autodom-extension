---
type: process
status: verified
verified: 2026-12-19 @ 70f93e1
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
   (`extension/background/service-worker.js:341-344`, created `:14891`).
2. `_runExtensionUpdateCheckNow` (`:14706`) → `_requestPublishedUpdateManifest` fetches
   `update_url` (`:14360-14362`).
3. Newer → `requestUpdateCheck` (`:14090-14100`) / `onUpdateAvailable` sets pending (`:14927`);
   unpacked → `_maybeAutoSelfUpdateViaBridge` (`:14481`, deferred while an agent run is active).
   Gate: when the extension knows it was loaded from somewhere other than the bridge's owned
   folder (`_installPlace.extension === "elsewhere"`, see
   [app-folder](../objects/bridge/app-folder.md)), `_maybeAutoSelfUpdateViaBridge` returns false
   and `_startBridgeSelfUpdate` sends every `SELF_UPDATE` (popup button, server sync) with
   `scope: "server"`, so the bridge never replaces an `extension/` folder the browser does not
   load. `owned` and `unknown` (a clone, a bundle, an older bridge) behave as before.
4. Server: `SELF_UPDATE` → `_handleSelfUpdate` (`server/index.js:4697`) →
   `_runSelfUpdateInBackground` (`:4721`) using `server/update-utils.js`
   (`validateUpdateMetadata`, `downloadVerifiedArchive`, `atomicReplaceDirectories`). When
   `extension/` was swapped in an owned install, `_reensureInstallMarker` writes
   `install-marker.json` back before the result is sent.
5. New server code on disk → `maybeRestartForUpdate` (`server/index.js:2153`) → relay restart.
6. Manual unpacked path: `update.sh` → `scripts/update-unpacked.mjs`.

## If you change this

- **Hits:** every installed client; `tests/update-flow.test.mjs`, `tests/update-unpacked-bundle.test.mjs`,
  `tests/sw-install-place.test.mjs` (the `elsewhere` gate), `server/test/test-server-self-update.cjs`.
- **Does not hit:** release CI (producer side).

## Surfaces

| Surface | Role |
|---|---|
| user | sees update prompt, can disable auto-update |
| popup | "check update" |

## See

- Objects: [update-manifest](../objects/bridge/update-manifest.md), [self-restart](../objects/bridge/self-restart.md)
- Source: `extension/background/service-worker.js:14706`
