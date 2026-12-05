---
type: object
cluster: bridge
universe: live
status: verified
verified: 2026-12-05 @ 97d8275
title: "Version"
description: "One version in extension/manifest.json and server/package(-lock).json, bumped by scripts/bump-version.sh"
entity: ../../../scripts/bump-version.sh
---

# Version

The AutoDOM version (8.3.4 at 97d8275), stored in four places and kept equal by
`scripts/bump-version.sh`.

## Why this shape

Extension and server ship together and talk a private protocol, so they carry one version. The
server reads its own at runtime to decide self-restart; release CI refuses a tag whose files
disagree.

## Shape

- Homes: `extension/manifest.json:5`, `server/package.json`, `server/package-lock.json`
  (top-level and `packages[""]`). Listed and checked in `scripts/bump-version.sh:15-18`,
  `:118-135`.
- Bump: `scripts/bump-version.sh <X.Y.Z | patch | minor | major> [--commit] [--tag]`; commits
  "chore: bump version to X".
- Runtime: `SERVER_VERSION` from `server/package.json`, `server/index.js:1265`.
- Release gate: `.github/workflows/release.yml` compares committed files to the tag (`:90`).

## Connected to

- **owns:** nothing else; derived names (`dist/autodom-chrome-<v>.zip`) come from it.
- **joins:** [self-restart](self-restart.md) (disk vs running);
  [update-manifest](update-manifest.md) (published version).
- **looks-like-but-is-not:** `CHANGELOG.md` top entry (a note, not checked by the script).

## If you change this

- **Hits:** all four homes at once (use the script); release workflow; self-restart staleness.
- **Does not hit:** anything at runtime until the version on disk changes.

## Surfaces

| Surface | Role |
|---|---|
| maintainer, `prepare-release.yml` | write via script |
| server, release CI | read |

## See

- Source: `scripts/bump-version.sh`
