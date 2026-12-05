---
type: process
status: verified
verified: 2026-12-05 @ cc7daaf
description: "prepare-release.yml bumps + tags; release.yml builds, signs, publishes, regenerates the update channel"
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
   (`:56-90`), secrets check (`:93`), stamp version (`:124`), inject Chrome `key` (`:139`).
3. Build (lines in `.github/workflows/release.yml`): `build-chrome.sh`
   (`.github/workflows/release.yml:162-163`), pack signed CRX (`.github/workflows/release.yml:165`),
   share bundle `pack-release.sh` (`.github/workflows/release.yml:182-183`), checksums
   (`.github/workflows/release.yml:185`).
4. Publish: GitHub Release (`.github/workflows/release.yml:199`), verify assets
   (`.github/workflows/release.yml:214`), generate update manifests with
   `build-update-manifests.mjs` (`.github/workflows/release.yml:224`), push to gh-pages
   (`.github/workflows/release.yml:242`), verify live channel with `verify-update-channel.mjs`
   (`.github/workflows/release.yml:261`).

## If you change this

- **Hits:** asset names (`validateUpdateMetadata` pins the canonical URL); signing key runbook
  `docs/RELEASE-SIGNING.md`; `tests/release-workflow.test.mjs`.
- **Does not hit:** runtime code.

## Surfaces

| Surface | Role |
|---|---|
| maintainer | starts Prepare Release |
| GitHub Actions | runs |

## See

- Objects: [version](../objects/bridge/version.md), [update-manifest](../objects/bridge/update-manifest.md)
- Source: `.github/workflows/release.yml`
