---
type: process
status: verified
verified: 2026-12-19 @ 2f1ae7b
description: "prepare-release.yml bumps + tags; release.yml builds, signs, publishes, regenerates the update channel; npm publish is a manual step"
consumes: [../objects/bridge/version.md]
produces: [../objects/bridge/update-manifest.md]
---

# release

How a version leaves the repo.

## Input → Movement → Output

A maintainer runs Prepare Release (manual). It bumps the version in all homes, commits, tags and
pushes. The tag triggers Release, which checks versions match the tag, builds and signs, creates
the GitHub Release, and republishes `updates.xml` / `updates.json` to gh-pages, then checks the
live channel. Then the maintainer signs the release on their own computer
(`scripts/sign-release.mjs`); until then unpacked installs do not take it.

## Why this shape

The update channel is what every install reads, so it is regenerated only from verified release
assets and verified live afterwards. Release is three jobs so that none has everything: `build` runs the
dependencies and can only read, `sign` holds the CRX key and installs nothing, `release` may write.

## Steps

1. `.github/workflows/prepare-release.yml` (`workflow_dispatch`, `:8`): resolve version (`:49`),
   audit deps (`:98`), `bump-version.sh --commit --tag` (`:102`), push (`:118`).
2. `.github/workflows/release.yml` on tag (`:9`) or manual (`:11`): versions match tag
   (`:65`), secrets check (`:102`), stamp version (`:133`), inject Chrome `key` (`:148`).
3. Build (lines in `.github/workflows/release.yml`): `build-chrome.sh`
   (`.github/workflows/release.yml:162-163`), share bundle `pack-release.sh` (`.github/workflows/release.yml:167-168`), checksums
   (`.github/workflows/release.yml:239`). The `sign` job (`.github/workflows/release.yml:182`) packs the CRX with
   `scripts/pack-crx.mjs`.
4. Publish: GitHub Release (`.github/workflows/release.yml:251`), verify assets
   (`.github/workflows/release.yml:266`), generate update manifests with
   `build-update-manifests.mjs` (`.github/workflows/release.yml:276`), push to gh-pages
   (`.github/workflows/release.yml:294`), verify live channel with `verify-update-channel.mjs`
   (`.github/workflows/release.yml:313`).
5. npm: the `npm` job (`.github/workflows/release.yml:347`, `needs: release`, `id-token: write`)
   checks out the tag clean (no Chrome `key`), builds `@aswincodes/autodom` with
   `build-npm-package.mjs` and checks the version matches the tag
   (`.github/workflows/release.yml:373`). It then runs `npm publish ./dist/npm --access public` by
   npm trusted publishing (OIDC, no token or 2FA prompt), skipping a version already on npm
   (`.github/workflows/release.yml:389`). npm refuses the plain name `autodom` as too similar to
   `autod`. This needs the one-time Trusted Publisher setting on npmjs.com; the manual fallback is in
   `docs/NPM-PUBLISH.md`. The package version is `server/package.json`'s, so it needs no fifth
   home in `scripts/bump-version.sh`. Existing installs do not need it: the updater keeps
   `~/AutoDOM` current from the share bundle ([app-folder](../objects/bridge/app-folder.md)); a
   new package matters for first installs, and for a release that raises `autodom.minLauncher` in
   `server/package.json` (set only when the launcher itself changed in a way older launchers
   cannot run), whose launcher version must be on npm before users are told to
   `npm update -g @aswincodes/autodom`.

6. Firefox (optional, a run of its own): when a person starts the workflow with `sign_firefox` on,
   `build` is skipped by its condition and `sign`, `release` and `npm` with it. Three jobs run instead,
   divided as the others: `firefox-build` (reads only) needs an existing GitHub Release, builds the
   add-on from its tag and refuses a version older than the live Firefox one
   (`scripts/firefox-channel-guard.mjs`, asked again before publishing); `firefox-sign` holds the
   `AMO_JWT_*` secrets, installs nothing and is the only one that contacts Mozilla
   (`scripts/sign-firefox.mjs`, unlisted), skipped when the GitHub Release already has
   `autodom-firefox-<v>.xpi`; `firefox` builds the tag again and compares it with the signed add-on file by
   file (`scripts/check-signed-firefox.mjs`), publishes `firefox-updates.json` and `autodom-firefox.xpi` to
   gh-pages and checks them live with `verify-update-channel.mjs --firefox`. No Chromium file changes.
   The add-on is built by `scripts/build-extensions.mjs`, which makes both packages: `dist/chrome` with
   `build-chrome.sh`, then `dist/firefox` with the manifest from `scripts/firefox-manifest.mjs`. CI runs it for
   pull requests and on `main` (`.github/workflows/build.yml`). None of this has signed anything yet.

## If you change this

- **Hits:** asset names (`validateUpdateMetadata` pins the canonical URL); signing key runbook
  `docs/RELEASE-SIGNING.md`; `tests/release-workflow.test.mjs`, `tests/firefox-updates.test.mjs`; the npm publishing guide
  `docs/NPM-PUBLISH.md` and the package builder `scripts/build-npm-package.mjs`.
- **Does not hit:** runtime code.

## Surfaces

| Surface | Role |
|---|---|
| maintainer | starts Prepare Release |
| GitHub Actions | runs |

## See

- Objects: [version](../objects/bridge/version.md), [update-manifest](../objects/bridge/update-manifest.md)
- Source: `.github/workflows/release.yml`, `scripts/build-npm-package.mjs`, `docs/NPM-PUBLISH.md`,
  `scripts/build-extensions.mjs`, `scripts/firefox-manifest.mjs`, `scripts/sign-firefox.mjs`,
  `scripts/check-signed-firefox.mjs`, `docs/FIREFOX-REVIEW-NOTES.md`
