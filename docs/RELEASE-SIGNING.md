# Release-Signing Runbook (maintainer-only)

This document explains how to mint the credentials the release pipeline needs
to publish self-hosted updates for AutoDOM. **Do this once, then never again
unless rotating.** Rotating any of these values changes the extension's
identity and breaks auto-update for every existing installation.

> ⚠ Do **not** commit any private key, PEM file, JWT secret, or `.env` file
> from this runbook into the repository. All values listed below live as
> **GitHub Actions repository secrets** under
> `Settings → Secrets and variables → Actions`.

---

## 1. Chromium CRX signing key (`CHROME_CRX_PRIVATE_KEY`)

The CRX private key is what makes every release CRX resolve to the *same*
extension ID. The matching public key is committed to `extension/manifest.json`
as the `key` field (it's the *public* half — safe to commit) and the release
workflow re-injects it from `CHROME_EXTENSION_KEY` at build time as a defensive
double-check.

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

# Then securely delete the local copies — only the secrets and the runbook
# should ever hold them.
#   • Linux:  shred -u autodom.pem autodom.key.b64
#   • macOS:  rm -P autodom.pem autodom.key.b64   (or `gshred -u …` if coreutils installed)
#   • Either: srm -m autodom.pem autodom.key.b64  (if `secure-delete` is installed)
rm -P autodom.pem autodom.key.b64 2>/dev/null || rm -f autodom.pem autodom.key.b64
```

### Rotation

Don't. A new key = a new extension ID = a forked, abandoned install base for
every existing user. If the key is leaked, the only safe path is:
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
git fetch --tags && node scripts/sign-release.mjs 8.8.0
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

## 3. GitHub Pages publishing token

The release workflow needs to push a regenerated `updates.xml` to the
`gh-pages` branch.

Easiest path (no extra secret):

1. `Settings → Pages → Source = Deploy from a branch → gh-pages / root`.
2. The `release` job in `.github/workflows/release.yml` has `contents: write` and uses the built-in
   `${{ secrets.GITHUB_TOKEN }}`. Besides it only the `firefox` job may write, in a run that signs the
   Firefox add-on. No `GH_PAGES_TOKEN` secret is needed.

If the repository owner enforces a stricter token scope, mint a fine-grained
PAT scoped to **this repo only** with `Contents: Read & Write` and store it
as `GH_PAGES_TOKEN`. The workflow will prefer it over `GITHUB_TOKEN` when
present.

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

## 5. Firefox add-on signing (optional, off by default)

Release versions of Firefox install only add-ons signed by Mozilla. A normal release does not sign
and sends nothing to Mozilla: the `firefox-*` jobs of `release.yml` run only when a person starts the
workflow with **sign_firefox** turned on, and stop before anything is sent when a secret is
missing. Mozilla's keys are in `firefox-sign` only, which installs nothing and runs our own
`scripts/sign-firefox.mjs`.

**This has never been run**, neither on GitHub nor against Mozilla: the first signing is its test. It can sign
only a version whose tag contains `scripts/sign-firefox.mjs`, so none up to 9.0.1.

### Once

1. Sign in at <https://addons.mozilla.org/developers/> with the Mozilla account that will own the
   add-on, with two-step authentication on. Accept the Firefox Add-on Distribution Agreement and the
   policies. The add-on belongs to this account for good.
2. On <https://addons.mozilla.org/developers/addon/api/key/> generate API credentials.
3. Store them as repository secrets (each command asks for the value):

   ```bash
   gh secret set AMO_JWT_ISSUER    # "JWT issuer"
   gh secret set AMO_JWT_SECRET    # "JWT secret"
   ```

The add-on ID `autodom@eziocode.github.io` is fixed with the first signed version. The first run
creates the add-on under your account as **unlisted**: signed for our own distribution, not shown
in Mozilla's catalogue.

### Each time you want a signed Firefox version

1. Read [`FIREFOX-REVIEW-NOTES.md`](FIREFOX-REVIEW-NOTES.md): it is sent along for the reviewers.
   Keep it true and under 3000 characters.
2. Release as usual (Prepare Release) and let that finish.
3. **Actions → Release → Run workflow**, choose the tag `vX.Y.Z` under *Use workflow from*, and turn
   **sign_firefox** on.

   This run only signs. The jobs that release the Chromium files and the npm package are skipped, so
   nothing that Chromium browsers read changes. It builds the add-on from the tag, and stops before
   signing when `vX.Y.Z` is not released or is older than the live Firefox version.
4. The last job builds the tag once more and checks that the signed add-on has the same files with the
   same content, `META-INF/` aside. Then it attaches `autodom-firefox-X.Y.Z.xpi` to the GitHub Release and publishes
   `firefox-updates.json` and `autodom-firefox.xpi` (the link `autodom setup` prints) to `gh-pages`.

Mozilla signs a version number once. A second run finds the add-on on the GitHub Release and uses
it. If Mozilla holds a version for a manual review, the signing step runs into its time limit and
fails. When it is approved, download the .xpi from the developer pages, attach it to the GitHub
Release as `autodom-firefox-X.Y.Z.xpi` and start the workflow the same way again.

Mozilla may refuse the tools that run code in a page, see the audit in `docs/superpowers/specs/`.

### After the first signed version

- Take out the sentences that no signed add-on is published yet: `README.md`, `INSTALL.md`, `UPDATES.md`,
  `SECURITY.md`, `enterprise/README.md`, and the paragraph "This has never been run" above.
- Install it from the link in a normal Firefox. After the next signed version, check that Firefox updates it.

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
- [ ] In the release workflow only the `release` job has `contents: write`, and `firefox` in a signing run.
- [ ] The update key exists, and its public half is in `server/update-keys.json` (section 2).

Once all are checked, tag `vX.Y.Z` and push — the workflow will produce the
first signed CRX and publish the update manifest.
