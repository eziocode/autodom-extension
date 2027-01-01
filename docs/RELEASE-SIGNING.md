# Release signing (maintainer only)

How to make the credentials that the release pipeline needs, and how to sign a release.
**Section 1 is done once.** A new CRX key changes the extension's
ID and breaks updates for every existing managed installation.

> Do **not** commit any private key, PEM file, JWT secret, or `.env` file
> from this page into the repository. The values of sections 1, 3 and 5 are
> **GitHub Actions repository secrets** under
> `Settings → Secrets and variables → Actions`. The update key of section 2 is never on GitHub.

---

## 1. Chromium CRX signing key (`CHROME_CRX_PRIVATE_KEY`)

The CRX private key is what makes every release CRX resolve to the *same*
extension ID. The matching public key is committed to `extension/manifest.json`
as the `key` field (the public half, safe to commit), and the release
workflow writes it again from `CHROME_EXTENSION_KEY` when it builds.

### Generate (once)

```bash
# 2048-bit RSA, PKCS#8, PEM
openssl genrsa 2048 \
  | openssl pkcs8 -topk8 -nocrypt -outform PEM \
  > autodom.pem

# Derive the manifest `key` field (base64 SPKI of the public half):
openssl rsa -in autodom.pem -pubout -outform DER 2>/dev/null \
  | base64 -w0 > autodom.key.b64

# Derive the resulting Chrome extension ID (32-char a–p mangled SHA-256):
openssl rsa -in autodom.pem -pubout -outform DER 2>/dev/null \
  | openssl dgst -sha256 -binary \
  | head -c 16 \
  | xxd -p \
  | tr '0-9a-f' 'a-p'
```

Record three values:
1. **`autodom.pem`** — full PEM, multi-line. Store as the
   `CHROME_CRX_PRIVATE_KEY` Actions secret (paste contents including the
   `-----BEGIN PRIVATE KEY-----` header/footer).
2. **`autodom.key.b64`** — single-line base64. Store as the
   `CHROME_EXTENSION_KEY` Actions secret. The release workflow pipes this
   into the manifest's `key` field before zipping/CRX-packing.
3. **The 32-char extension ID.** Paste into the `<app appid="...">`
   attribute in the generated `updates.xml` and into the policy templates
   under `enterprise/`.

### Store

```bash
gh secret set CHROME_CRX_PRIVATE_KEY < autodom.pem
gh secret set CHROME_EXTENSION_KEY   < autodom.key.b64

# Then delete the local copies: only the secrets should hold them.
#   • Linux:  shred -u autodom.pem autodom.key.b64
#   • macOS:  rm -P autodom.pem autodom.key.b64   (or `gshred -u …` if coreutils installed)
#   • Either: srm -m autodom.pem autodom.key.b64  (if `secure-delete` is installed)
rm -P autodom.pem autodom.key.b64 2>/dev/null || rm -f autodom.pem autodom.key.b64
```

### Rotation

Don't. A new key = a new extension ID = a forked, abandoned install base for
every existing user. If the key is leaked, the only safe way is:
1. Mint a new key (new extension ID).
2. Publish the new version under the new ID.
3. Ship a one-time uninstall + reinstall guide; old installs cannot be migrated.

---

## 2. The update key, on your own computer

Unpacked installs, clones and `~/AutoDOM` take only updates signed with this key. It must never be on
GitHub, not as a secret either: it is what protects users when the repository or the account is taken over.

It does not cover the Firefox add-on. Firefox updates that one by itself and goes by Mozilla's signature
(section 5), so whoever holds the Mozilla account's keys can have a version of it signed. The server that a Firefox user
runs is covered as any other.

### Make it (once)

```bash
node scripts/release-key.mjs
```

It asks for a passphrase, writes the encrypted private key to `~/.autodom-release/update-key.pem` and adds the
public key to `server/update-keys.json`. Commit that file. Put a copy of the private key somewhere safe, such as
a password manager: without it, installs that know only this key can never be updated again.

### After every release

When the release workflow has finished:

```bash
git fetch --tags && node scripts/sign-release.mjs 10.0.0
```

It compares both published archives file by file with the tag in your checkout, checks that the tag on GitHub
is the same commit, shows the commit, asks for the version and the passphrase, and publishes
`updates-signed.json` to `gh-pages`. It is signed only once it says `Signed and published`.
Never sign while a release workflow is running, and start none while you sign: both push to `gh-pages`, and
the one that comes second is refused. Then wait until the other has ended, and run it again. If it finds a difference, do not sign: find out where it comes from.

### Replace it

1. Move the old key file away, run `node scripts/release-key.mjs`, and keep both public keys in
   `server/update-keys.json`.
2. Sign that release with the **old** key: installs know only that one until they have the update.
3. Sign the following releases with the new key. Remove the old public key once enough installs moved on.

---

## 3. GitHub Pages

The release workflow pushes a new `updates.xml` to the
`gh-pages` branch. It needs no extra secret:

1. `Settings → Pages → Source = Deploy from a branch → gh-pages / root`.
2. The `release` job in `.github/workflows/release.yml` has `contents: write` and uses the built-in
   `${{ secrets.GITHUB_TOKEN }}`. Besides it only the `firefox` job may write, in a run that signs the
   Firefox add-on.

---

## 4. Bootstrapping the public update URL

Before the first release runs, create the empty `gh-pages` branch with a
placeholder `updates.xml` so the URL resolves `200`:

```bash
git checkout --orphan gh-pages
git rm -rf .
cat > updates.xml <<'EOF'
<?xml version='1.0' encoding='UTF-8'?>
<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'/>
EOF
git add updates.xml
git commit -m "Bootstrap auto-update endpoint"
git push origin gh-pages
git checkout main
```

Then enable Pages on the `gh-pages` branch (Settings → Pages). Confirm:

- <https://eziocode.github.io/autodom-extension/updates.xml> → returns the
  empty `<gupdate>` document.

The first tagged release will overwrite the file with the real entry.

---

## 5. The Firefox add-on

> **Do not submit anything now.** On 1 January 2027 Mozilla turned the add-on's page off. Wait until
> that is settled. A new add-on or another ID would be a way around that decision, so neither is an option.
> Everything below is ready and was tried without Mozilla only: **nothing has been signed with it yet.**

A normal Firefox keeps an add-on only with Mozilla's signature, also one that we distribute ourselves ("unlisted"). You
have a released version signed, when you want. Users never need keys: `autodom setup` and Firefox take the signed file
from our GitHub release and `gh-pages`.

The ID in `scripts/firefox-manifest.mjs` and `server/native-host-install.js` must never change: with another ID it would be
another add-on. Mozilla signs each version number once, and for an ID it does not know it makes a new add-on.

### The keys (once)

Sign in at <https://addons.mozilla.org> with the account that owns the add-on, accept the distribution agreement, and
generate API credentials on <https://addons.mozilla.org/developers/addon/api/key/>. Whoever has them can submit versions
in your name.

The scripts read them from the environment only: `AMO_JWT_ISSUER` ("JWT issuer") and `AMO_JWT_SECRET` ("JWT secret"), or
`WEB_EXT_API_KEY` and `WEB_EXT_API_SECRET`, as `web-ext` calls them. Never put them on a command line or into a file of the
repository. For the workflow, store them as repository secrets (each command asks for the value):

```bash
gh secret set AMO_JWT_ISSUER
gh secret set AMO_JWT_SECRET
```

### Before each signing

1. Release the version as usual (Prepare Release), and let that finish. It has to be 10.2.0 or later.
2. Read [`FIREFOX-REVIEW-NOTES.md`](FIREFOX-REVIEW-NOTES.md), which goes along for the reviewers. Keep it true and within
   3000 characters. Mozilla counts each line break as two; `tests/firefox-updates.test.mjs` does the same.

### On your computer

```bash
git worktree add ../autodom-release vX.Y.Z && cd ../autodom-release
npm ci --ignore-scripts --prefix tools/web-ext
read -rs AMO_JWT_ISSUER && read -rs AMO_JWT_SECRET && export AMO_JWT_ISSUER AMO_JWT_SECRET    # paste each, then Enter
node scripts/sign-firefox.mjs --version X.Y.Z
```

It needs Node.js 22 or newer, bash, rsync, zip and openssl (the one of macOS will do). It checks, in this order, and sends nothing when one fails:

1. both keys are there;
2. the tag exists and is what is checked out, without changes, and the release is on GitHub;
3. the version was not signed before, and is newer than the published one;
4. the manifest has AutoDOM's `gecko.id`;
5. `web-ext lint` finds no error;
6. the declared data fits what AutoDOM can do (the table in `scripts/firefox-data.mjs`; a new permission has to be put there).

Then it asks you to type the version, and runs `web-ext sign --channel=unlisted`. The result is one of these:

| Result | What it means |
|---|---|
| signed | `dist/autodom-firefox-X.Y.Z.xpi` is there. Its signature was verified up to Mozilla's root certificate (`scripts/certs/`), and all its other files are those of the build |
| refused | Mozilla's message says why |
| held | Not approved within 15 minutes, so perhaps held for a review by hand. The message has the address where the file will be |
| timeout | No answer in time. Look at the developer pages before you try again |
| the version exists | Each number is signed once. Take the file from the developer pages, or release a new version |

When Mozilla signed it but the file did not get here whole, that is said too: the number is used up, so take the file from the
developer pages. Ctrl-C stops everything and removes what was made, but the version may be at Mozilla by then: look
there before you run it again.

Only "signed" leaves a file and ends with exit code 0. An unsigned file is never called signed. The keys are taken out of
everything that is shown.

To publish a file that you have (also one that Mozilla approved later): check it, attach it to the release, and run the
workflow as below. It finds the file in the release, needs no keys then, checks it again and publishes it.

```bash
node scripts/build-extensions.mjs
node scripts/check-signed-firefox.mjs --xpi dist/autodom-firefox-X.Y.Z.xpi --build dist/firefox
gh release upload vX.Y.Z dist/autodom-firefox-X.Y.Z.xpi
```

### With the workflow

**Actions → Release → Run workflow**, choose the tag `vX.Y.Z` under *Use workflow from*, and turn **sign_firefox** on. It is
off by default, and a normal release never signs for Firefox. **These jobs have never been run.**

- The jobs of a normal release are skipped.
- `firefox-build` can only read. It builds the add-on from the tag, or takes the signed one of the release.
- `firefox-sign` holds the keys and runs the command above with `--yes`. It can only read.
- `firefox` has no keys and installs nothing. It builds the add-on again, compares, attaches the `.xpi` to the release and
  publishes `firefox-updates.json` and `autodom-firefox.xpi` on `gh-pages`. From then on setup offers it, and Firefox updates to it.

**Who you trust.** Before, the job with the keys ran our own script only. Now it also runs Mozilla's `web-ext` and about 300
packages that it needs. `tools/web-ext/package-lock.json` names each with a checksum, and their install scripts do not run, so a
changed package does not get in. But any of them, as it is now, could read the keys while it signs, and could have a
version signed in your name. It could not publish one: that job cannot write, and what comes back must equal the build.
So read the changes before you raise the version in the lock file. If you would rather not have the keys on GitHub, sign on your own
computer, and use the workflow only to publish.

### After the first signing

- Install the file in a normal Firefox with `autodom setup --browsers firefox`, and look whether `autodom status` says
  signed. Until that was done, the signed way counts as untested.
- Check that a Firefox with the version before gets the next one.
- Then take out the notes "not available at the moment" in `README.md`, `INSTALL.md`, `UPDATES.md`, `enterprise/README.md` and
  `launcher/README.md`, and the sentences "have never been run" and "nothing has been signed" here.

### If the page at Mozilla comes back

The texts for it are in [`FIREFOX-LISTING.md`](FIREFOX-LISTING.md). There is no build for it now. Mozilla refuses an add-on with
`update_url` on its page, and the one we build has it, so this would be needed first: a build without `update_url`
(`toFirefoxManifest` in `scripts/firefox-manifest.mjs`), a version number that was not signed before, since both ways share the
numbers, and a submission for the channel `listed`. Firefox then gets updates from the page and not from us.

---

## 6. Sanity checklist before tagging the first release

- [ ] `CHROME_CRX_PRIVATE_KEY`, `CHROME_EXTENSION_KEY` set in repo secrets.
- [ ] `CHROME_EXTENSION_ID` set in repo variables.
- [ ] Recorded 32-char Chrome extension ID and pasted into
      `enterprise/*` policy templates.
- [ ] `gh-pages` branch exists with placeholder `updates.xml` and Pages is
      serving it.
- [ ] `extension/manifest.json` `update_url` resolves to the Pages URL.
- [ ] `extension/manifest.json` `key` field matches `CHROME_EXTENSION_KEY`.
- [ ] In the release workflow only the jobs `release` and `firefox` have `contents: write`.
- [ ] The update key exists, and its public half is in `server/update-keys.json` (section 2).

Once all are checked, tag `vX.Y.Z` and push — the workflow will produce the
first signed CRX and publish the update manifest.
