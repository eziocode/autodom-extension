---
type: object
cluster: bridge
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
title: "Update manifest"
description: "gh-pages updates.xml (Chrome) + updates.json, and updates-signed.json, which unpacked installs and the server go by"
entity: ../../../scripts/build-update-manifests.mjs
---

# Update manifest

The auto-update channel on gh-pages: `updates.xml` (Chromium Omaha format) and `updates.json` (checksummed
metadata), plus the verify-and-replace helpers in `server/update-utils.js`. Firefox reads
`firefox-updates.json` there, for the add-on that Mozilla signed for our own distribution.

## Why this shape

Packed installs update through Chrome's own `update_url`. Unpacked installs and the server cannot, so they
read `updates-signed.json`, take it only with a signature by a key in their own `server/update-keys.json`,
accept only artifacts at the canonical GitHub release URL with a matching sha256, and swap directories
atomically. A checksum alone comes from the same place as the download. While `update-keys.json` is empty,
`updates.json` is read as before. The channel always names only the newest version.

## Shape

- Generator: `scripts/build-update-manifests.mjs` (writes `dist/update-manifests`; replaces `updates.xml`
  with a single version).
- Firefox: the add-on's `update_url` (`scripts/firefox-manifest.mjs`) names `firefox-updates.json`: version, link and
  sha256 of the signed `.xpi`. The generator writes it with `--xpi-url`; `autodom-firefox.xpi` beside it is the same file,
  for a first install. Only the `firefox` job of `release.yml` publishes them ([release](../../processes/release.md)), after
  `scripts/firefox-channel-guard.mjs` (no older version) and `scripts/check-signed-firefox.mjs` (equals the build; `firefox-signature.mjs` verifies the
  signature up to `scripts/certs/mozilla-addons-root.pem` with openssl). Setup reads the same file (`server/setup/mozilla.js`, `FIREFOX_ADDON_MIN` in `platform.js`).
- Extension `update_url`: `extension/manifest.json`; SW polls it (`extension/background/service-worker.js`,
  reads).
- Signature: Ed25519 over the text of `updates.json` plus `commit`; `verifyUpdate`
  (`server/update-utils.js`), `loadUpdate` (also names a version that is not signed yet), `readUpdateKeys`.
  All in `update-utils.js`, since `scripts/update-unpacked.mjs` loads only that file (and what it imports,
  `cli-resolver.js`). The maintainer's side: `scripts/release-key.mjs`, `scripts/sign-release.mjs`
  (`docs/RELEASE-SIGNING.md`).
- Server helpers: `compareExtensionVersions` (`server/update-utils.js`), `validateUpdateMetadata` (canonical
  URL pinned), `downloadVerifiedArchive`, `atomicReplaceDirectories`, `gitUpdateToTag` for git checkouts,
  `MAX_UPDATE_BYTES` 50 MB. `defaultRunCommand` runs npm with the search path of `cli-resolver.js`, since a
  bridge started by the browser has only the system folders on its `PATH`.
- Server self-update entry: `_runSelfUpdateInBackground`, `server/index.js`.
- Share bundle (`autodom-<v>-share.zip`, packed by `scripts/pack-release.sh`): `server/` without
  `node_modules` and `extension/` without `install-marker.json`, so a swap never carries one machine's
  marker. It is what keeps the npm install's owned folder (`~/AutoDOM`) current, both halves together;
  `server/test/test-owned-folder-update.cjs` covers that end to end. The swap's rollback is covered by
  `server/test/test-update-utils.mjs`, not by that process test.
- Enterprise force-install points at the same `updates.xml` (`enterprise/common/extension-settings.json`).

## Connected to

- **owns:** the published channel format.
- **owned-by:** release workflow (`.github/workflows/release.yml`).
- **joins:** [version](version.md); [self-restart](self-restart.md) (after server files change);
  [enterprise-policy](../permissions/enterprise-policy.md).
- **looks-like-but-is-not:** `update.sh` / `scripts/update-unpacked.mjs` (a consumer, not the channel).

## If you change this

- **Hits:** every installed client's update path (outside the repo: gh-pages); canonical URL pattern in
  `validateUpdateMetadata`; `scripts/verify-update-channel.mjs`; tests
  `tests/firefox-updates.test.mjs`, `tests/update-manifest.test.mjs`, `tests/update-flow.test.mjs`,
  `tests/update-signature.test.mjs`, `tests/sign-release.test.mjs`, `tests/update-unpacked-bundle.test.mjs`,
  `server/test/test-update-utils.mjs`, `server/test/test-server-self-update.cjs`,
  `server/test/test-owned-folder-update.cjs`.
- **Does not hit:** bridge election or tool calls.
- **Outside the tree:** gh-pages `updates.xml` / `updates.json` are read by every installed copy and by
  enterprise force-install. See [effects](../../effects/CONTEXT.md).

## Surfaces

| Surface | Role |
|---|---|
| Chrome (packed install) | reads `updates.xml` |
| unpacked updater, server self-update | read `updates-signed.json` |
| maintainer | signs each release (`scripts/sign-release.mjs`) |
| release CI | writes |

## See

- Source: `scripts/build-update-manifests.mjs`, `server/update-utils.js`
