---
type: process
status: verified
verified: 2026-12-19 @ 2f1ae7b
description: "prepare-release.yml bumps + tags; release.yml builds, signs, publishes, regenerates the update channel and publishes to npm; the maintainer signs"
consumes: [../objects/bridge/version.md]
produces: [../objects/bridge/update-manifest.md]
---

# release

How a version leaves the repo.

## Input → Movement → Output

A maintainer runs Prepare Release (manual). It bumps the version in all homes, commits, tags and pushes. The
tag triggers Release, which checks versions match the tag, builds and signs, creates the GitHub Release, and
republishes `updates.xml` / `updates.json` to gh-pages, then checks the live channel. Then the maintainer
signs the release on their own computer (`scripts/sign-release.mjs`); until then unpacked installs do not
take it.

## Why this shape

The update channel is what every install reads, so it is regenerated only from verified release assets and
verified live afterwards. Release is split into jobs so that none has everything: `build` runs the dependencies
and can only read, `sign` holds the CRX key and installs nothing, `release` may write, `npm` publishes.

## Steps

1. `.github/workflows/prepare-release.yml` (`workflow_dispatch`): resolve version, audit deps,
   `bump-version.sh --commit --tag`, push.
2. `.github/workflows/release.yml` on tag or manual: versions match tag, secrets check, stamp version,
   inject Chrome `key`.
3. Build: `build-chrome.sh`, share bundle `pack-release.sh`, checksums. The `sign` job packs the CRX with
   `scripts/pack-crx.mjs`.
4. Publish: GitHub Release, verify assets, generate update manifests with `build-update-manifests.mjs`, push
   to gh-pages, verify the live channel with `verify-update-channel.mjs`.
5. npm: the `npm` job (`needs: release`, `id-token: write`) checks out the
   tag clean (no Chrome `key`), builds `@aswincodes/autodom` with `build-npm-package.mjs` and checks the
   version matches the tag. It then runs `npm publish ./dist/npm --access
   public` by npm trusted publishing (OIDC, no token or 2FA prompt), skipping a version already on npm.
   npm refuses the plain name `autodom` as too similar to `autod`. This
   needs the one-time Trusted Publisher setting on npmjs.com; the manual fallback is in
   `docs/NPM-PUBLISH.md`. The package version is `server/package.json`'s, so it needs no fifth home in
   `scripts/bump-version.sh`. Existing installs do not need it: the updater keeps `~/AutoDOM` current from
   the share bundle ([app-folder](../objects/bridge/app-folder.md)); a new package matters for first
   installs, and for a release that raises `autodom.minLauncher` in `server/package.json` (set only when the
   launcher itself changed in a way older launchers cannot run), whose launcher version must be on npm
   before users are told to `npm update -g @aswincodes/autodom`.

6. Firefox (optional, a run of its own): when a person starts the workflow with `sign_firefox` on, `build`
   is skipped by its condition and `sign`, `release` and `npm` with it. Three jobs run instead, divided as
   the others: `firefox-build` (reads only) needs an existing GitHub Release and builds the add-on from its
   tag, or takes the signed one of the release; `firefox-sign` holds the `AMO_JWT_*` secrets, installs `tools/web-ext` from its
   lock file without scripts and runs `scripts/sign-firefox.mjs`; `firefox` (may write, installs nothing) compares the file with a
   build of its own, attaches it and publishes the Firefox channel.
   `sign-firefox.mjs` checks keys, tag and release, a new version, the ID, `web-ext lint` and the declared data
   (`scripts/firefox-data.mjs`), asks, and calls `webExtSigner.sign` (`scripts/firefox-signer.mjs`), the only code that
   contacts Mozilla: `web-ext sign --channel unlisted`. Anything but "signed" leaves no file, a signal neither. Tests inject
   `tests/helpers/fake-signer.mjs`; no option or variable selects it. The maintainer can also sign on their own computer
   (`docs/RELEASE-SIGNING.md`). The add-on is built by `scripts/build-extensions.mjs`,
   which makes both packages: `dist/chrome` with `build-chrome.sh`, then `dist/firefox` with the manifest
   from `scripts/firefox-manifest.mjs`. CI runs it for pull requests and on `main`
   (`.github/workflows/build.yml`). None of this has been run against Mozilla yet.

## If you change this

- **Hits:** asset names (`validateUpdateMetadata` pins the canonical URL); signing key runbook
  `docs/RELEASE-SIGNING.md`; `tests/release-workflow.test.mjs`, `tests/firefox-updates.test.mjs`; the npm
  publishing guide `docs/NPM-PUBLISH.md` and the package builder `scripts/build-npm-package.mjs`.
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
  `scripts/firefox-signer.mjs`, `scripts/firefox-data.mjs`, `docs/FIREFOX-REVIEW-NOTES.md`
