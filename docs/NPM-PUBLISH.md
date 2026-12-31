# Publishing the `@aswincodes/autodom` npm package (maintainer-only)

Users install AutoDOM with `npm install -g @aswincodes/autodom && autodom setup`. The package is built from
this repository by `scripts/build-npm-package.mjs`. **The release workflow publishes it**: pushing a
`vX.Y.Z` tag runs `.github/workflows/release.yml`, whose `npm` job builds the package from a clean
checkout of the tag and publishes it with npm trusted publishing. That needs no token and no 2FA
prompt, and npm attaches a provenance statement. A re-run skips a version that is already on npm.
Sections 2–4 are the manual fallback, for when the workflow cannot publish.

## Trusted publishing: one-time setup

Do this once on npmjs.com, signed in as the package's owner:

1. Open <https://www.npmjs.com/package/@aswincodes/autodom/access> (the package's **Settings**).
2. Under **Trusted Publisher**, choose **GitHub Actions** and enter:
   - Organization or user: `eziocode`
   - Repository: `autodom-extension`
   - Workflow filename: `release.yml`
   - Environment: leave empty
   - Allowed actions: tick **Allow `npm publish`**. `npm stage publish` is always allowed, but the
     workflow runs a plain `npm publish`, which is refused unless this box is ticked. npm labels it
     "not recommended" because the alternative is staged publishing, where the workflow only stages
     a version and you approve each one with two-factor authentication. Leave `npm dist-tag` unticked.
3. Click **Set up connection** and confirm with your two-factor method (a security key, for
   example). The fields cannot be changed afterwards; to change one, delete the connection and
   create a new one.
4. Optionally, under **Publishing access**, choose to require two-factor authentication and
   disallow tokens. Trusted publishing keeps working with that setting, and nobody can then publish
   from a laptop with a stolen token.

A new connection shows **Pending validation**. It becomes valid after one successful publish from
the workflow, and npm expires an unvalidated connection after about two days (the page shows the
deadline). A version already on npm is skipped by the job, so the validating publish needs a new
version: push the next release tag.

Until this is set, the `npm` job fails at `npm publish` with an authentication error. The rest of
the release (GitHub Release, update channel) is not affected, because it runs in the `release` job.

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
`overrides` in `server/package.json` keeps `@hono/node-server` on 2.1.x as long as AutoDOM supports
Node.js 20; drop it when that ends.

## 3. Publish by hand (fallback)

Only when the workflow's `npm` job could not publish:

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

1. Push the release tag `vX.Y.Z`. The `release` job publishes the GitHub Release and the update
   channel, then the `npm` job publishes the package.
2. `npm view @aswincodes/autodom version` shows `X.Y.Z`. If the `npm` job failed, read its log, then
   publish by hand (sections 2–3).
3. Verify in a clean prefix.
4. If `autodom.minLauncher` was raised in this release, confirm the package you published carries
   that launcher version.
