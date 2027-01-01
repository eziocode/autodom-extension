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
(section 5), so whoever holds the Mozilla account's keys can sign a version of it. The server that a Firefox user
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

> **Do not submit anything now.** On 1 January 2027 Mozilla turned the page off after a review by hand. Wait until
> that is settled. A new add-on or another ID would be a way around that decision, so neither is an option.

Firefox users get AutoDOM from [its page at Mozilla](https://addons.mozilla.org/firefox/addon/autodom/). A release of
AutoDOM sends nothing there: you submit the add-on of a released version yourself, when you want. Mozilla
checks it, signs it and publishes it. It may review it by hand, before that (which can take days) or later.

The ID in `scripts/firefox-manifest.mjs` and `server/native-host-install.js` is the one of that page. Never change it:
with another ID it would be another add-on. Mozilla takes each version number once, and it has to be higher than the
last one.

### Before each submission

1. Release the version as usual (Prepare Release), and let that finish.
2. Read [`FIREFOX-REVIEW-NOTES.md`](FIREFOX-REVIEW-NOTES.md), the notes for the reviewers. Keep it true and within
   3000 characters. Mozilla counts each line break as two; `tests/firefox-updates.test.mjs` does the same.
3. [`FIREFOX-LISTING.md`](FIREFOX-LISTING.md) needs a section `## Release notes X.Y.Z` in the released tag.
4. **The page first, then the version.** Compare the summary, the description and the privacy policy on the developer
   pages with that file, and enter what differs. They are not part of a version. A reviewer who looks in between finds
   texts that do not fit the add-on.

### By hand (no keys needed)

1. Build the add-on from the tag, in a folder of its own:

   ```bash
   git worktree add ../autodom-release vX.Y.Z && cd ../autodom-release
   node scripts/build-extensions.mjs      # makes dist/autodom-firefox-X.Y.Z.zip
   ```

2. Pack the source, which step 6 needs: `extension/`, `scripts/build-extensions.mjs`, `scripts/build-chrome.sh`,
   `scripts/firefox-manifest.mjs` and a `BUILD.md` with the command of step 1 and what it needs (bash, rsync, zip,
   Node.js, no npm packages). Unpack it somewhere else, build there, and compare the result with the zip of step 1.
3. Sign in with the account that owns the add-on and open
   <https://addons.mozilla.org/developers/addon/autodom/versions/submit/>. If it asks where the version goes, choose
   **On this site**, not "On your own". "Duplicate add-on ID found" means that this is the form for a new add-on.
4. Upload the zip. For compatibility choose Firefox only, not Firefox for Android.
5. Wait for the validation. Warnings are fine, errors are not.
6. When it asks whether you use tools that generate or process code, answer **Yes** and upload the source of step 2.
   Nothing is minified or bundled, but the build writes `manifest.json`, and the question covers that too.
7. Put the release notes into **Release Notes** and the text of `FIREFOX-REVIEW-NOTES.md` into **Notes to Reviewer**,
   and submit.

### With the workflow

The `firefox-*` jobs of `release.yml` do the same. They run only when a person starts the workflow with
**sign_firefox** turned on. **They have never been run,** neither on GitHub nor against Mozilla.

Once: generate API credentials on <https://addons.mozilla.org/developers/addon/api/key/> with the account that owns the
add-on, and store them as repository secrets (each command asks for the value). Whoever has them can submit versions in
your name.

```bash
gh secret set AMO_JWT_ISSUER    # "JWT issuer"
gh secret set AMO_JWT_SECRET    # "JWT secret"
```

Each time: **Actions → Release → Run workflow**, choose the tag `vX.Y.Z` under *Use workflow from* (10.0.1 or later),
and turn **sign_firefox** on.

- The jobs of a normal release are skipped. Nothing goes to the GitHub Release, to `gh-pages` or to npm.
- `firefox-build` can only read. It stops when `vX.Y.Z` is not released, and builds the add-on from the tag.
- `firefox-submit` holds the keys, installs nothing and runs `scripts/sign-firefox.mjs` only. When a key or the release
  notes are missing, nothing is sent. Else it uploads the add-on for the listing, waits for the validation, makes the
  version with the release notes and the notes for the reviewers, prints where you follow it, and ends.
- It sends no source package. Add it on the developer pages afterwards, or submit by hand.
- If it fails at "Submission" without a clear answer, look at the list of versions on the developer pages before you
  run it again.

### After that

Mozilla writes to you when the version is published, or when a reviewer has questions. Once the version is on the page:

- `autodom setup --browsers firefox` prints the link by itself; it asks Mozilla for the version.
- Install it in a normal Firefox, and check that a Firefox with the version before gets the update.
- After 10.0.1: take out the sentences about 2.1.0 in `README.md`, `INSTALL.md`, `UPDATES.md`, `enterprise/README.md` and
  `launcher/README.md`, and the sentence "They have never been run" above, if they have.

Mozilla may refuse the tools that run code in a page, see the audit in `docs/superpowers/specs/`.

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
- [ ] In the release workflow only the `release` job has `contents: write`.
- [ ] The update key exists, and its public half is in `server/update-keys.json` (section 2).

Once all are checked, tag `vX.Y.Z` and push — the workflow will produce the
first signed CRX and publish the update manifest.
