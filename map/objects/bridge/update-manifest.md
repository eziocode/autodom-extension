---
type: object
cluster: bridge
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
title: "Update manifest"
description: "gh-pages updates.xml (Chrome) + updates.json, and updates-signed.json, which unpacked installs and the server go by; firefox-updates.json"
entity: ../../../scripts/build-update-manifests.mjs
---

# Update manifest

The auto-update channel on gh-pages: `updates.xml` (Chromium Omaha format) and `updates.json`
(checksummed metadata), for Firefox `firefox-updates.json`, plus the verify-and-replace helpers in `server/update-utils.js`.

## Why this shape

Packed installs update through Chrome's own `update_url`. Unpacked installs and the server cannot,
so they read `updates-signed.json`, take it only with a signature by a key in their own
`server/update-keys.json`, accept only artifacts at the canonical GitHub release URL with a
matching sha256, and swap directories atomically. A checksum alone comes from the same place as the
download. While `update-keys.json` is empty, `updates.json` is read as before. The channel always names only the newest
version. Firefox reads another format and takes only Mozilla-signed add-ons; signing is optional per
release, so its file is written on its own and can name an older version.

## Shape

- Generator: `scripts/build-update-manifests.mjs:1-32` (writes `dist/update-manifests`;
  replaces `updates.xml` with a single version). `firefox-updates.json` only with `--xpi-url`;
  without any Chromium artifact it is the only file written.
- `firefox-updates.json`: `{ addons: { <add-on ID>: { updates: [{ version, update_link,
  update_hash }] } } }`. The add-on's `update_url` names it (`scripts/firefox-manifest.mjs`). Beside
  it `autodom-firefox.xpi`, the newest signed add-on: the link for a first install
  (`FIREFOX_ADDON_URL`, `server/setup/platform.js`).
- Extension `update_url`: `extension/manifest.json:7`; SW polls it
  (`extension/background/service-worker.js:509`, reads at `:14919`).
- Signature: Ed25519 over the text of `updates.json` plus `commit`; `verifyUpdate`
  (`server/update-utils.js:42`), `loadUpdate` (`:81`, also names a version that is not signed yet),
  `readUpdateKeys`. All in `update-utils.js`, since `scripts/update-unpacked.mjs` loads only that
  file (and what it imports, `cli-resolver.js`).
  The maintainer's side: `scripts/release-key.mjs`, `scripts/sign-release.mjs` (`docs/RELEASE-SIGNING.md`).
- Server helpers: `compareExtensionVersions` (`server/update-utils.js:10`),
  `validateUpdateMetadata` (canonical URL pinned, `:101-124`), `downloadVerifiedArchive` (`:319`),
  `atomicReplaceDirectories` (`:263`), `gitUpdateToTag` for git checkouts (`:470`),
  `MAX_UPDATE_BYTES` 50 MB (`:8`). `defaultRunCommand` (`:196`) runs npm with the search path of
  `cli-resolver.js`, since a bridge started by the browser has only the system folders on its `PATH`.
- Server self-update entry: `_runSelfUpdateInBackground`, `server/index.js:5053`.
- Share bundle (`autodom-<v>-share.zip`, packed by `scripts/pack-release.sh`): `server/` without
  `node_modules` and `extension/` without `install-marker.json`, so a swap never carries one
  machine's marker. It is what keeps the npm install's owned folder (`~/AutoDOM`) current, both
  halves together; `server/test/test-owned-folder-update.cjs` covers that end to end. The swap's
  rollback is covered by `server/test/test-update-utils.mjs`, not by that process test.
- Enterprise force-install points at the same `updates.xml`
  (`enterprise/common/extension-settings.json`).

## Connected to

- **owns:** the published channel format.
- **owned-by:** release workflow (`.github/workflows/release.yml`).
- **joins:** [version](version.md); [self-restart](self-restart.md) (after server files change);
  [enterprise-policy](../permissions/enterprise-policy.md).
- **looks-like-but-is-not:** `update.sh` / `scripts/update-unpacked.mjs` (a consumer, not the
  channel).

## If you change this

- **Hits:** every installed client's update path (outside the repo: gh-pages); canonical URL
  pattern in `validateUpdateMetadata`; `scripts/verify-update-channel.mjs`
  (`--firefox` for the Firefox files); tests `tests/firefox-updates.test.mjs`,
  `tests/update-manifest.test.mjs`, `tests/update-flow.test.mjs`, `tests/update-signature.test.mjs`,
  `tests/sign-release.test.mjs`,
  `tests/update-unpacked-bundle.test.mjs`, `server/test/test-update-utils.mjs`,
  `server/test/test-server-self-update.cjs`, `server/test/test-owned-folder-update.cjs`.
- **Does not hit:** bridge election or tool calls.
- **Outside the tree:** gh-pages `updates.xml` / `updates.json` are read by every installed copy and by enterprise force-install. See [effects](../../effects/CONTEXT.md).

## Surfaces

| Surface | Role |
|---|---|
| Chrome (packed install) | reads `updates.xml` |
| unpacked updater, server self-update | read `updates-signed.json` |
| maintainer | signs each release (`scripts/sign-release.mjs`) |
| Firefox (signed add-on) | reads `firefox-updates.json` |
| release CI | writes |

## See

- Source: `scripts/build-update-manifests.mjs`, `server/update-utils.js`
