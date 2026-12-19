# Publishing the `@aswincodes/autodom` npm package (maintainer-only)

Users install AutoDOM with `npm install -g @aswincodes/autodom && autodom setup`. The package is built from
this repository by `scripts/build-npm-package.mjs` and published **by hand**: no GitHub workflow
publishes to npm, so a release tag alone never puts anything on the registry. Run these steps
yourself, on your own machine, after the release for the same version has been tagged.

What the package holds: the launcher (`launcher/autodom.mjs` and `bootstrap.mjs`, as
`bin/autodom.mjs` and `bin/bootstrap.mjs`), a copy of `server/` (minus `server/test/`) and of
`extension/`, and a `package.json` whose `version`, `engines`, `dependencies` and `license` come from
`server/package.json`. Its `postinstall` runs `node bin/autodom.mjs --postinstall`. Only files that
git tracks are packed. It also carries `npm-shrinkwrap.json`, a copy of `server/package-lock.json`
with the root `name` and `version` set to the package's, so `npm install -g @aswincodes/autodom` installs exactly
the dependency tree the tests ran against, not whatever the version ranges resolve to that day.

## 1. The package name

The package is `@aswincodes/autodom`, a scoped name under the maintainer's npm account. The plain
name `autodom` cannot be used: npm refuses it as "too similar to existing package autod" (403). The
command people run stays `autodom`, because the package's `bin` entry does not depend on the
package name. Every document, the popup, the launcher and `autodom setup` say
`npm install -g @aswincodes/autodom`. If the name ever changes, build with
`--name <new name>` and change all of those lines in the same release.

```bash
npm view @aswincodes/autodom version   # E404 before the first publish
```

## 2. Build

From a clean checkout of the release tag (the builder packs the tracked files as they are in the
working tree, and leaves untracked files out):

```bash
node scripts/build-npm-package.mjs            # writes dist/npm
```

The builder refuses a dirty tree: when `git status` shows uncommitted changes to tracked files
under `server/`, `extension/` or `launcher/` (staged, modified or deleted), it exits with
`Refusing to build: uncommitted changes under server/, extension/ or launcher/. Commit them, or pass --allow-dirty.`
and writes nothing. Untracked files do not count, since they are never packed. `--allow-dirty`
builds anyway; it is for local experiments and tests, never for a package you publish.

Options: `--out <dir>` (default `dist/npm`), `--name <npm name>` (default `@aswincodes/autodom`),
`--allow-dirty` (see above); `--root <repository>` exists for tests. The output folder is cleared first, but only when it is empty or a
previous build of the same package; the builder refuses the repository root, anything that contains
it, anything inside `server/`, `extension/`, `launcher/` or `.git/`, and any other non-empty folder.
Look at what will be published before you publish it (the list includes `npm-shrinkwrap.json`):

```bash
(cd dist/npm && npm pack --dry-run)
```

If you change a dependency, run `npm install` in `server/` and commit the updated
`server/package-lock.json` before building: the shrinkwrap is made from it.

## 3. Publish

```bash
npm login                                # once
npm publish ./dist/npm --access public   # a scoped package is private unless you say public
```

Keep the `./`. Without it npm reads `dist/npm` as the GitHub repository `github.com/dist/npm`
and fails with `Permission denied (publickey)`.

The version is the server's version (`server/package.json`), so it is the same number as the
release. npm never lets a version be published twice: if something is wrong after publishing, fix it
and bump the version (`scripts/bump-version.sh`) rather than trying to replace it.

## 4. Verify in a clean prefix

Install what you just published into a throw-away prefix, with the postinstall step switched off and
the AutoDOM folder pointed somewhere disposable, so nothing touches your real `~/AutoDOM`, your
browsers' folders or the registry:

```bash
PREFIX="$(mktemp -d)"
AUTODOM_SKIP_POSTINSTALL=1 AUTODOM_APP_DIR="$PREFIX/app" npm install -g @aswincodes/autodom --prefix "$PREFIX"
AUTODOM_APP_DIR="$PREFIX/app" "$PREFIX/bin/autodom" --version    # autodom X.Y.Z (app not installed)
AUTODOM_APP_DIR="$PREFIX/app" "$PREFIX/bin/autodom" --help
```

On Windows the command is `"$PREFIX\autodom.cmd"`. `autodom --version` printing the version you
published is the check; do not run `autodom setup` against a prefix you want to keep clean, because
setup registers the native helper for your real browsers.

## `autodom.minLauncher`

Most releases never need npm: once installed, AutoDOM updates the server and the extension in
`~/AutoDOM` by itself, and the launcher (the small `autodom` command npm installs) only copies the
first files and starts `~/AutoDOM/server/index.js`. A new *release* therefore reaches existing
installs without a new *package*.

The one exception is a release that the installed launcher cannot run, for example a new way of
starting the server. For that case `server/package.json` has an optional field:

```json
{ "autodom": { "minLauncher": "8.5.0" } }
```

- **Set it** to the first launcher version that can run the release, only when the launcher itself
  changed in a way older launchers cannot handle. The value is an `X.Y.Z` version of the npm package
  (a launcher's version is the version of the package it came in, which is the server version at
  build time), so publish that package version before, or together with, the release that sets it.
- **Leave it unset** otherwise. Do not raise it for ordinary releases: it makes every user with an
  older launcher run `npm update -g @aswincodes/autodom`.
- **What users see.** A launcher older than the installed app's `minLauncher` prints one line to
  stderr (`this launcher is older than the installed app needs. Run: npm update -g @aswincodes/autodom`), and the
  bridge reports `install.launcherUpdate` to the extension. Anything that is not a plain `X.Y.Z`
  compares as "not too old".

## Checklist per release

1. Release tag `vX.Y.Z` is out and the update channel is live (see `.github/workflows/release.yml`).
2. `npm view @aswincodes/autodom version` shows the previous version (or the name is free for the first time).
3. Build, inspect with `npm pack --dry-run`, publish.
4. Verify in a clean prefix.
5. If `autodom.minLauncher` was raised in this release, confirm the package you published carries
   that launcher version.
