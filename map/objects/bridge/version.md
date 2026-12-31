---
type: object
cluster: bridge
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
title: "Version"
description: "One version in extension/manifest.json and server/package(-lock).json, bumped by scripts/bump-version.sh"
entity: ../../../scripts/bump-version.sh
---

# Version

The AutoDOM version, stored in four places and kept equal by `scripts/bump-version.sh`.

## Why this shape

Extension and server ship together and talk a private protocol, so they carry one version. The server reads
its own at runtime to decide self-restart; release CI refuses a tag whose files disagree.

## Shape

- Homes: `extension/manifest.json`, `server/package.json`, `server/package-lock.json` (top-level and
  `packages[""]`). Listed and checked in `scripts/bump-version.sh`. `extension/popup/popup.html` holds a
  placeholder (`#appVersion`) that `popup.js` overwrites with the manifest's version; the script leaves it.
- Bump: `scripts/bump-version.sh <X.Y.Z | patch | minor | major> [--commit] [--tag]`; commits "chore: bump
  version to X".
- Runtime: `SERVER_VERSION` from `server/package.json`, `server/index.js`.
- Release gate: `.github/workflows/release.yml` compares committed files to the tag.
- npm package: `scripts/build-npm-package.mjs` writes the package's `package.json` with the `version` (and
  `engines`, `dependencies`, `license`) of `server/package.json` at build time, so the version of `@aswincodes/autodom`
  is the server version, not a fifth home to bump. The launcher reads it back as its own version
  (`launcher/autodom.mjs`), passes it to the server as `AUTODOM_LAUNCHER_VERSION`, records it as
  `install.json` `launcherVersion`, and compares it with the installed app's `autodom.minLauncher`
  ([app-folder](app-folder.md)). The builder packs only files `git ls-files` tracks under `server/` (minus
  `server/test/`) and `extension/`, and clears its output folder only when it is empty or a previous build
  of the same name, never the repository, an ancestor, or anything inside `server/`, `extension/`,
  `launcher/` or `.git/`. `--root <dir>` builds from another repository (tests use a throwaway one); default
  is its own. It refuses, writing nothing, when `git status --porcelain
  --untracked-files=no` shows changes to tracked files under `server/`, `extension/` or `launcher/`
  (`Refusing to build: uncommitted changes under server/, extension/ or launcher/. Commit them, or pass
  --allow-dirty.`), unless `--allow-dirty` is given. The package also carries `npm-shrinkwrap.json` (listed
  in `files`): `server/package-lock.json` with the root `name` and `version`, top level and `packages[""]`,
  set to the package's, so the version homes there are copied, not a new one to bump. The `npm`
  job of `release.yml` publishes it ([release](../../processes/release.md)).
- Dependencies: `server/package-lock.json` decides what every install gets. `overrides` in
  `server/package.json` holds `@hono/node-server` (pulled in by the MCP SDK) on 2.1.x, because
  2.2.0 needs Node.js 22.12. `tests/tool-contract.test.mjs` names the reviewed SDK versions and fails when a
  locked package does not run on the oldest supported Node.js.

## Connected to

- **owns:** nothing else; derived names (`dist/autodom-chrome-<v>.zip`) and the npm package version
  (`dist/npm/package.json`) come from it.
- **joins:** [self-restart](self-restart.md) (disk vs running); [update-manifest](update-manifest.md)
  (published version).
- **looks-like-but-is-not:** `CHANGELOG.md` top entry (a note, not checked by the script).

## If you change this

- **Hits:** all four homes at once (use the script); release workflow; self-restart staleness; the next npm
  package build (`tests/npm-package.test.mjs` pins package version = server version and the shrinkwrap's
  dependency tree = `server/package-lock.json`'s).
- **Does not hit:** anything at runtime until the version on disk changes.

## Surfaces

| Surface | Role |
|---|---|
| maintainer, `prepare-release.yml` | write via script |
| server, release CI | read |
| `scripts/build-npm-package.mjs`, npm launcher | read (copy into the package; report as launcher version) |

## See

- Source: `scripts/bump-version.sh`, `scripts/build-npm-package.mjs`
