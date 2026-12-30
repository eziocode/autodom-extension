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
live channel.

## Why this shape

The update channel is what every install reads, so it is regenerated only from verified release
assets and verified live afterwards.

## Steps

1. `.github/workflows/prepare-release.yml` (`workflow_dispatch`, `:8`): resolve version (`:49`),
   audit deps (`:98`), `bump-version.sh --commit --tag` (`:102`), push (`:118`).
2. `.github/workflows/release.yml` on tag (`:9`) or manual (`:11`): versions match tag
   (`:63`), secrets check (`:100`), stamp version (`:131`), inject Chrome `key` (`:146`).
3. Build (lines in `.github/workflows/release.yml`): `build-chrome.sh`
   (`.github/workflows/release.yml:169`), pack signed CRX (`.github/workflows/release.yml:172`),
   share bundle `pack-release.sh` (`.github/workflows/release.yml:189`), checksums
   (`.github/workflows/release.yml:192`).
4. Publish: GitHub Release (`.github/workflows/release.yml:206`), verify assets
   (`.github/workflows/release.yml:221`), generate update manifests with
   `build-update-manifests.mjs` (`.github/workflows/release.yml:231`), push to gh-pages
   (`.github/workflows/release.yml:249`), verify live channel with `verify-update-channel.mjs`
   (`.github/workflows/release.yml:268`).
5. npm: the `npm` job (`.github/workflows/release.yml:418`, `needs: release`, `id-token: write`)
   checks out the tag clean (no Chrome `key`), builds `@aswincodes/autodom` with
   `build-npm-package.mjs` and checks the version matches the tag
   (`.github/workflows/release.yml:444`). It then runs `npm publish ./dist/npm --access public` by
   npm trusted publishing (OIDC, no token or 2FA prompt), skipping a version already on npm
   (`.github/workflows/release.yml:460`). npm refuses the plain name `autodom` as too similar to
   `autod`. This needs the one-time Trusted Publisher setting on npmjs.com; the manual fallback is in
   `docs/NPM-PUBLISH.md`. The package version is `server/package.json`'s, so it needs no fifth
   home in `scripts/bump-version.sh`. Existing installs do not need it: the updater keeps
   `~/AutoDOM` current from the share bundle ([app-folder](../objects/bridge/app-folder.md)); a
   new package matters for first installs, and for a release that raises `autodom.minLauncher` in
   `server/package.json` (set only when the launcher itself changed in a way older launchers
   cannot run), whose launcher version must be on npm before users are told to
   `npm update -g @aswincodes/autodom`.

6. Firefox (optional): the `firefox` job (`.github/workflows/release.yml:298`) runs only when a person starts
   the workflow with `sign_firefox` on, and fails before anything is sent when `AMO_JWT_ISSUER` or
   `AMO_JWT_SECRET` is missing. It is the only step that contacts Mozilla: `web-ext sign --channel
   unlisted` with `docs/FIREFOX-REVIEW-NOTES.md` as reviewer notes (`.github/workflows/release.yml:345`),
   skipped when the GitHub Release already has `autodom-firefox-<v>.xpi`. It then publishes
   `firefox-updates.json` and `autodom-firefox.xpi` to gh-pages and checks them live with
   `verify-update-channel.mjs --firefox`. The Chromium files are not touched.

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
- Source: `.github/workflows/release.yml`, `scripts/build-npm-package.mjs`, `docs/NPM-PUBLISH.md`
