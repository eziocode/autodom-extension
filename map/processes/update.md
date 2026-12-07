---
type: process
status: verified
verified: 2026-12-05 @ 97d8275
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
   (`extension/background/service-worker.js:225-228`, created `:14807`).
2. `_runExtensionUpdateCheckNow` (`:14622`) → `_requestPublishedUpdateManifest` fetches
   `update_url` (`:14276-14278`).
3. Newer → `requestUpdateCheck` (`:14006-14016`) / `onUpdateAvailable` sets pending (`:14843`);
   unpacked → `_maybeAutoSelfUpdateViaBridge` (`:14397`, deferred while an agent run is active).
4. Server: `SELF_UPDATE` → `_handleSelfUpdate` (`server/index.js:4404`) →
   `_runSelfUpdateInBackground` (`:4428`) using `server/update-utils.js`
   (`validateUpdateMetadata`, `downloadVerifiedArchive`, `atomicReplaceDirectories`).
5. New server code on disk → `maybeRestartForUpdate` (`server/index.js:1969`) → relay restart.
6. Manual unpacked path: `update.sh` → `scripts/update-unpacked.mjs`.

## If you change this

- **Hits:** every installed client; `tests/update-flow.test.mjs`, `tests/update-unpacked-bundle.test.mjs`,
  `server/test/test-server-self-update.cjs`.
- **Does not hit:** release CI (producer side).

## Surfaces

| Surface | Role |
|---|---|
| user | sees update prompt, can disable auto-update |
| popup | "check update" |

## See

- Objects: [update-manifest](../objects/bridge/update-manifest.md), [self-restart](../objects/bridge/self-restart.md)
- Source: `extension/background/service-worker.js:14622`
