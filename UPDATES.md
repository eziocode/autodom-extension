# Updates

AutoDOM is not in the Chrome Web Store or in Mozilla's catalogue. It updates itself from an update channel
of its own on GitHub Pages. How depends on the browser and on how it was installed.

**Updating to 10.0.0?** Read [what changes for agents](CHANGELOG.md#1000).

"The popup" means AutoDOM's settings: click AutoDOM's icon, then the gear in the side panel.

| Browser | Install path | Updates? |
|---|---|---|
| Chrome / Edge | Managed enterprise policy, when the browser/device accepts externally hosted force-installed extensions | Silent background updates after the policy is confirmed active |
| Brave | Existing Chromium-style policy templates | Best-effort; verify `ExtensionSettings` on `brave://policy` before relying on it |
| Any supported browser, npm install | `npm install -g @aswincodes/autodom && autodom setup` (Windows PowerShell 5.1: run `npm install -g @aswincodes/autodom` and `autodom setup` as two commands); the extension is loaded from `~/AutoDOM/extension` | Bridge updater: server and extension update together from `~/AutoDOM`. npm is for the first install; `npm update -g @aswincodes/autodom` is needed only when a release must change the launcher itself. |
| Firefox | Not available at the moment, see [INSTALL.md](INSTALL.md#install-for-users-the-add-on-from-mozilla) | None while Mozilla has the page turned off, see [Firefox](#firefox). An add-on loaded temporarily is never updated and is gone after a restart. |
| Arc / Ulaa / other Chromium browsers | Vendor-managed policy support is not established by AutoDOM | Use an unpacked share bundle or manual update path |
| Any supported unpacked browser | `Load unpacked` from a clone or share bundle | Bridge updater, automatically when *Auto-apply updates* is on. Share bundles are replaced from the verified ZIP; clean clones are moved to the release tag with Git. |

> Why is there a policy install? Chromium vendors restrict off-store
> installs. A policy file is only the enrollment request; the browser and
> device must meet that vendor's management prerequisites and report the
> policy as active. AutoDOM cannot bypass those browser restrictions.

## Chromium (managed install + auto-update)

From a clone, `./setup.sh --company-policy` (Windows: `powershell -ExecutionPolicy Bypass -File .\setup.ps1 -CompanyPolicy`) runs the enrollment; without that option setup
does not touch policies. The standalone scripts below are for fleet rollouts or for re-enrolling.

### One-time setup (per machine, as administrator)

```bash
# macOS / Linux
sudo AUTODOM_EXTENSION_ID=kpjdffgogiajnkajnjneiboaincnaokf ./enterprise/install.sh
```

```powershell
# Windows (elevated PowerShell)
$env:AUTODOM_EXTENSION_ID = "kpjdffgogiajnkajnjneiboaincnaokf"
powershell -ExecutionPolicy Bypass -File .\enterprise\install.ps1
```

That is the ID of the official extension. A fork that you sign yourself has another one
([docs/RELEASE-SIGNING.md](docs/RELEASE-SIGNING.md)).

What this does:

- Writes and verifies `ExtensionSettings` policy files for Chrome, Edge, and
  best-effort Brave targets.
- Pins AutoDOM's `installation_mode` to `force_installed` and points its
  `update_url` at AutoDOM's update endpoint.

What you'll see:

1. Restart Chrome / Edge / Brave.
2. Open the browser policy page and confirm AutoDOM's `ExtensionSettings`
   entry is active with the expected `update_url`.
3. Only after that confirmation should AutoDOM appear as a managed extension
   and poll the update endpoint on the browser's cadence.

### Verifying it worked

Open `chrome://policy` (or `edge://policy` / `brave://policy`):

- `ExtensionSettings` should be listed.
- The AutoDOM extension ID should show
  `installation_mode = force_installed`.

### Rolling out to many machines

Push `enterprise/install.{sh,ps1}` and the matching `enterprise/<os>/` files
through whatever fleet management you already use:

- **Windows**: Group Policy startup script, Intune script, SCCM, or a plain
  `.bat` file dropped in NETLOGON.
- **macOS**: MDM (Jamf, Kandji, Mosyle) configuration profile *or* `sudo
  ./enterprise/install.sh` from your provisioning script.
- **Linux**: Ansible / Chef / Puppet running `install.sh` once.

### Removing

```bash
sudo ./enterprise/install.sh --remove                                    # macOS / Linux
powershell -ExecutionPolicy Bypass -File .\enterprise\install.ps1 -Remove # Windows
```

The next browser launch removes AutoDOM.

## Manual / developer install (no policy)

For local development on the extension itself:

- `chrome://extensions` → enable *Developer mode* → *Load unpacked* → pick
  the `extension/` folder.

The source manifest carries the canonical signing `key`, so an unpacked load
resolves to the same extension ID as the published CRX. Chromium does not
update an unpacked extension at all. AutoDOM therefore updates unpacked
installs through its local bridge, and picks the method from what it finds on
disk:

| Install root | Method | Notes |
|---|---|---|
| `~/AutoDOM` (npm install; `AUTODOM_APP_DIR` moves it) | Verified share bundle | Streams the release's share bundle, checks it against the signed `updates-signed.json`, and swaps `server/` and `extension/` together, atomically with rollback. `install.json` is left alone and `extension/install-marker.json` is written back after the swap. |
| No `.git` (share bundle) | Verified share bundle | Streams the release's share bundle, checks it against the signed `updates-signed.json`, validates both staged halves, and swaps `server/` and `extension/` together, atomically with rollback (only `server/` when the extension is loaded from another folder). A release without a share bundle falls back to the Chrome ZIP, which updates `extension/` only. |
| Clean clone of `eziocode/autodom-extension` | `git fetch --tags` + `checkout v<X.Y.Z>` | Moves `extension/` and `server/` together and leaves the checkout coherent. Ends on a detached release tag. |
| Clone with uncommitted changes | Refused | Commit or stash first. AutoDOM never discards local work. |
| Clone with a different `origin` (fork) | Refused | Update it yourself with `git pull`. |
| Install root nested inside another repository | Refused | AutoDOM will not move a checkout it does not own. |

The swap and its rollback when a later folder fails to move are tested in
`server/test/test-update-utils.mjs`; the owned folder end to end (both halves,
a refused bundle that leaves every file as it was, a server-only update) in
`server/test/test-owned-folder-update.cjs`.

With **Auto-apply updates** enabled this needs no interaction: the background
update check notices the new release, the bridge applies it, and the extension
reloads itself. Otherwise click the ↻ button at the top of the popup once.

The `bash update.sh` script performs the same update from a terminal, using the
same rules.

A copy of the extension loaded from any folder other than `~/AutoDOM/extension` (an
older `Load unpacked` of a clone, say) keeps working against the bridge, but the updater
never replaces it: the extension compares its own `install-marker.json` with
the bridge's marker, and when they differ the updater changes the server only. Update
that copy by hand (`git pull` and Reload on the extensions page,
or load `~/AutoDOM/extension` instead).

**What an update does to your setup:** nothing. AI tools, helper registrations and extension stay as they are, and no
update needs `autodom setup`. An update adds the helper to no browser that did not have it. Only a
[skill file](INSTALL.md#the-agent-guide-as-a-skill) is not renewed by an update: `autodom status` says when it is of another
version, and `autodom setup` renews it.

To move a clone install to the npm install, run `npm install -g @aswincodes/autodom && autodom setup`
(in Windows PowerShell 5.1, which rejects `&&`, run `npm install -g @aswincodes/autodom`, then `autodom setup`).
Setup ticks the AI tools that still start the clone, changes their entries when you confirm (with a backup first), and
asks the old bridge to stop once nothing is using it. Its steps tell you to remove the AutoDOM you loaded from the old
folder first. An AutoDOM installed by your company stays as it is. See
[INSTALL.md](INSTALL.md#moving-from-a-clone).

npm is for the first install only. After `npm install -g @aswincodes/autodom` has copied
`server/` and `extension/` into `~/AutoDOM`, the bridge keeps that folder
current through the verified share bundle above, both halves together. The
updater needs npm only when a release changes the server's dependencies (it
then runs `npm ci`, or `npm install`, on the staged server before anything goes
live); otherwise it reuses the installed `node_modules`. It looks for npm on your login shell's
`PATH` and in the usual install folders, not only on the short `PATH` a browser gives. Versions before
9.0.1 did not: if their update fails with `spawn npm ENOENT`, follow the steps under 9.0.1 in
[CHANGELOG.md](CHANGELOG.md). Run
`npm update -g @aswincodes/autodom` only when the launcher itself must change: a release whose `server/package.json` raises `autodom.minLauncher`
above the installed launcher's version, which the bridge reports to the
extension as `install.launcherUpdate`.

## Firefox

> Mozilla turned AutoDOM's page off on 1 January 2027. Until it is back there are no updates from it, and Firefox may
> stop an AutoDOM that was installed from it. The rest of this section is for when the page is back.

Firefox updates the add-on by itself, from [its page at Mozilla](https://addons.mozilla.org/firefox/addon/autodom/).
Mozilla checks and signs each version, and may review it by hand, also later, so Firefox can stay behind the Chromium version for a while. An update
that Firefox gets from the page has not been tried yet.

- **From 2.1.0 to 10.0.1:** the new version needs more permissions, so Firefox asks you first and keeps 2.1.0 until you
  accept. It also needs the AutoDOM server and its helper: run `npm install -g @aswincodes/autodom`, then
  `autodom setup --browsers firefox`. Your settings stay. The key of an AI provider has to be entered again.
- **From a server of version 10.0.0:** the helper there allows another add-on ID. Update AutoDOM; the server
  corrects this when it starts, without `autodom setup`.
- An add-on cannot ask Firefox to look for updates. The ↻ button in the popup says so; to look now,
  open `about:addons`, press the gear button and choose **Check for Updates**.
- Once Firefox has downloaded a new version, the popup offers **Update**, and *Auto-apply updates*
  applies it without a click. Otherwise it is applied when Firefox restarts.
- *Periodic update checks* is not shown: Firefox has its own schedule.
- The bridge never replaces the add-on. But when the add-on is newer than the server, the server gets the release from
  GitHub and updates itself **without asking**. `AUTODOM_SERVER_SELF_UPDATE=0` turns that off. Set it for your whole
  user account: Firefox can start the server too, and then the `env` block of an IDE does not count. If the
  server is too old to know Firefox, the sidebar names it and says to run `autodom setup`.
- An add-on loaded temporarily is never updated. Get the new files, build again and load it again
  ([INSTALL.md](INSTALL.md#install-for-development-the-temporary-add-on)).
- For AutoDOM's own updater an update counts only when its maintainer signed it. For the Firefox add-on
  Mozilla's signature counts instead ([SECURITY.md](SECURITY.md#updates)).

## "Check for updates" button

The top of the popup shows the running version. Click the small ↻ button next
to it to ask the browser to run an update check now. Possible
results:

| Label | Meaning |
|---|---|
| `up to date` | The browser already has the latest published version. |
| `update → vX.Y.Z` | A newer release exists. It is not ready to apply until Chromium reports a downloaded pending update. |
| `auto-install blocked` warning | A newer version was found, but the browser did not apply it. Run `./setup.sh --company-policy` to refresh policy enrollment, or update manually from the browser extensions page. |
| `rate-limited` | The browser throttles update checks. Try again in a few minutes. |
| In Firefox: a message, no label | Firefox updates the add-on by itself. The message says how to look for an update in `about:addons`. |
| `not supported` | This browser does not expose a programmatic update check. Use the browser's built-in flow instead (`chrome://extensions` → *Update*). |
| `error: …` | Update endpoint unreachable, or the browser refused the request. |

AutoDOM stores a separate lifecycle phase: `idle`, `available`, `ready`,
`applying`, `applied`, `blocked`, or `failed`. A published version only reaches
`ready` after Chromium reports a downloaded pending package. Apply attempts
record source/target versions, install type, browser family, timestamp, and
attempt count. If Chromium restarts but keeps running the old version beyond
the grace period, AutoDOM marks `reload_did_not_apply`, removes the pending
reload marker, and stops retrying.

For support diagnostics, open AutoDOM's side panel, right-click in it, choose **Inspect**, and run this in
the console (the service worker answers only the side panel):

```js
chrome.runtime.sendMessage(
  { type: "AUTODOM_GET_UPDATE_DIAGNOSTICS" },
  console.log,
);
```

The answer includes manifest preflight/runtime status, pending-event receipt,
apply attempts, policy/install guidance inputs, bridge connection/status, and
the last concrete failure.

## Popup update controls

The popup's **Updates** panel also includes:

- **Auto-apply updates**: lets downloaded updates apply automatically when the
  browser reports one is ready.
- **Periodic update checks**: the extension looks for a new version every 30 minutes; turn
  it off if you only want to check by hand.
- **Blocked-install prompt**: if Chromium reports that an available update could
  not be applied, the popup shows a one-time warning for that version with setup
  and manual-update guidance.
- **Clear extension cache**: clears cached provider model lists, repeated page
  context fingerprints, stale update availability, and stale bridge-port hints.
  The button asks for a second click and shows a toast for confirmation, success,
  or failure.

## How updates flow end-to-end

```
maintainer pushes git tag vX.Y.Z
            │
            ▼
.github/workflows/release.yml
   • validate tag against committed manifest/package versions
   • re-validate the embedded Chrome `key` (already in source manifest)
   • build chrome zip
   • crx-pack signed CRX with CHROME_CRX_PRIVATE_KEY
   • pack the share bundle (server + extension)
   • upload + verify signed CRX, unpacked ZIP and share bundle
   • node scripts/build-update-manifests.mjs
            │
            ├──► gh-pages branch (updates.xml + updates.json)
            │       ▲
            │       └── updates-signed.json, by the maintainer (scripts/sign-release.mjs)
            │       │
            │       └─► https://eziocode.github.io/autodom-extension/updates.xml
            │              ▲
            │              │
            │     Chromium reads it on its own schedule
            │              │
            └──► GitHub Release vX.Y.Z
                  • autodom-X.Y.Z.crx ◀───────┘
                  • autodom-chrome-X.Y.Z.zip
                  • autodom-X.Y.Z-share.zip   (server + extension)
```

These addresses stay the same for every release:

- Chromium update manifest: <https://eziocode.github.io/autodom-extension/updates.xml>
- What a release consists of, with checksums: <https://eziocode.github.io/autodom-extension/updates.json>
- The same, signed: <https://eziocode.github.io/autodom-extension/updates-signed.json>
- The Firefox add-on, at Mozilla: <https://addons.mozilla.org/firefox/addon/autodom/> (turned off at the moment, see [Firefox](#firefox))

`updates-signed.json` is what an unpacked install goes by. The maintainer signs it on their own computer
after comparing the release with the source, and the install checks the signature with the keys in its
`server/update-keys.json`. Until a release is signed it is no update: the updater says that it is published,
but not signed yet. It pins SHA-256 digests for both release artifacts. The bridge
streams the ZIP into a bounded temporary file, verifies its digest, validates
the staged manifest, and swaps directories atomically with rollback.

Managed installs take the CRX branch for the extension; unpacked installs take
the bridge branch, which reads `updates-signed.json` and then either replaces
`extension/` and `server/` from the verified share bundle or checks the clone
out at the signed commit.

### The server updates itself too

The bridge server is a separate program, which the browser does not update. It updates
itself; no update needs `setup.sh`:

1. **Server catches up to the extension.** When the extension connects to a bridge
   that is older than itself, the bridge downloads the share bundle named in
   `updates-signed.json`, verifies signature and SHA-256, installs dependencies into the staged
   copy (reusing `node_modules` when `package-lock.json` is unchanged), and swaps
   `server/` atomically. If any step fails the running server is left untouched.
   Managed installs do this without asking; unpacked installs follow the
   *Auto-apply updates* switch. A clone is moved to the signed commit with Git.
2. **Running bridges restart onto the new files.** A bridge that sees a newer
   `server/` on disk waits until it is idle, then starts a fresh process and stays
   behind as a relay for the IDE's pipes, so the IDE keeps the same connection.
   The MCP handshake is replayed to the new process. `--bridge-only` daemons
   respawn themselves. Other IDEs' bridges are told over their link and do the
   same.

**Bridge check → Fix** does both on demand. Bridges older than 5.4.0
cannot do either and need one manual
step: get the new files (`git pull`, or unzip the new share bundle over the old
folder and run `./setup.sh`) and restart the MCP server in your IDE. From then
on they take care of themselves.

Opt out with `AUTODOM_AUTO_RESTART=0` and/or `AUTODOM_SERVER_SELF_UPDATE=0`.

For maintainer-side setup (signing keys, gh-pages bootstrap), see
[`docs/RELEASE-SIGNING.md`](docs/RELEASE-SIGNING.md).

## Troubleshooting

| Symptom | Fix |
|---|---|
| Chrome shows "Disabled by administrator" instead of installing | The policy was written but the browser hasn't reloaded it. Open `chrome://policy` → *Reload policies* → fully quit and relaunch the browser. |
| `chrome://policy` does not list `ExtensionSettings` after running `install.sh` | The browser binary you're testing wasn't covered by the installer (e.g. a snap/flatpak Chrome on Linux uses a non-standard policy directory). Drop `enterprise/linux/autodom-policy.json.tmpl` into the policy dir for that variant manually. |
| Popup stays on `update available` | Confirm the running install is managed (not unpacked), verify AutoDOM under `ExtensionSettings` on the browser policy page, then retry. A restart cannot apply a CRX that the browser never downloaded. |
| Diagnostics show `reload_did_not_apply` | Chromium restarted but still runs the source version. Reload policies, verify the exact extension ID/update URL, then use the browser's extension update control. AutoDOM stops automatic reloads after the bounded attempt. |
| Bridge reports "Uncommitted changes in …" | The clone has local edits. `git commit` or `git stash` them, then retry. AutoDOM will not discard local work. |
| Bridge reports "not the official AutoDOM repository" | You are on a fork. Update it yourself with `git pull`. |
| Popup says the bridge is not connected | The bridge applies unpacked updates, so it must be running. The extension links by itself: wait for the popup to show Ready (open Bridge check if it shows a Problem), then click ↻ again. |
| Updates worked for months, then silently stopped on a managed install | Your device-management agent (Jamf, Intune, ManageEngine, …) most likely re-pushed its profile and erased AutoDOM's `ExtensionSettings`. Confirm with `grep -rl <extension-id> "/Library/Managed Preferences"` on macOS — no hit means enrollment is gone. `enterprise/install.sh` writes into that MDM-owned directory, so every profile push clobbers it. Ask your MDM admin to add AutoDOM to the managed policy itself, or use the unpacked + bridge path above, which no MDM push can undo. |
| Browser unaware of any updates after a release | Confirm the gh-pages URL returns the new version (`curl https://eziocode.github.io/autodom-extension/updates.xml`). If it's stale, re-run the release workflow — the publish step may have failed. |
