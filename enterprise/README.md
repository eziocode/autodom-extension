# AutoDOM — Enterprise / Internal Auto-Install

These templates use **Chromium enterprise policy** to silently force-install
AutoDOM and keep it auto-updated from our self-hosted update endpoint:

  https://eziocode.github.io/autodom-extension/updates.xml

Run the appropriate installer **once per machine** (admin/root). The scripts
write and verify policy files for Chrome/Edge and best-effort Brave. Managed
installation and updates only begin after the browser reports the policy as
active.

| OS | Run as admin/root | Script |
|---|---|---|
| Windows | yes (elevated PowerShell) | `enterprise\install.ps1` |
| macOS   | yes (`sudo`)              | `enterprise/install.sh` |
| Linux   | yes (`sudo`)              | `enterprise/install.sh` |

Both installers:
- write the known Chrome/Edge/Brave policy targets for the current OS,
- verify the extension ID and update URL after writing,
- print the required browser-side verification steps.

> The installers are for Chromium browsers; for Firefox see [below](#firefox). Managed self-hosted updates are evidence-backed
> for Chrome/Edge and best-effort for Brave. Arc, Ulaa, and other Chromium
> browsers use the unpacked/manual path unless vendor support is verified.

## What gets installed

A single `ExtensionSettings` policy entry, scoped to the AutoDOM extension
ID, with:

- `installation_mode: force_installed` — silently installed on next launch,
  cannot be disabled by the user.
- `update_url` — points at our self-hosted Omaha endpoint.

The policy is **per-extension**, not global. It does not change any other
extension setting on the machine and does not turn on developer mode.

## Configuring the extension ID

The CRX private key generated in `docs/RELEASE-SIGNING.md` produces a
deterministic 32-character extension ID. Before running any installer, set
`AUTODOM_EXTENSION_ID` in your shell or edit the templates and replace the
literal `__AUTODOM_EXTENSION_ID__` placeholder. The installers fail loudly
if the placeholder is still present.

```bash
# macOS / Linux
export AUTODOM_EXTENSION_ID=abcdefghijklmnopabcdefghijklmnop
sudo -E ./enterprise/install.sh
```

```powershell
# Windows
$env:AUTODOM_EXTENSION_ID = "abcdefghijklmnopabcdefghijklmnop"
powershell -ExecutionPolicy Bypass -File .\enterprise\install.ps1
```

## Firefox

The installers above do not touch Firefox. Firefox has policies of its own, in a file named `policies.json`.

> **Two things first.** No signed add-on is published yet, and Firefox installs only signed ones, so this
> works from the first signed version on. And it is written from Mozilla's documentation: AutoDOM has not
> been tried with Firefox policies on any system.

### Install the add-on by policy

```json
{
  "policies": {
    "ExtensionSettings": {
      "autodom@eziocode.github.io": {
        "installation_mode": "force_installed",
        "install_url": "https://eziocode.github.io/autodom-extension/autodom-firefox.xpi"
      }
    }
  }
}
```

`force_installed` installs it and keeps the user from removing it; with `normal_installed` the user can turn
it off. If the machine already has a `policies.json`, add the entry to it instead of replacing the file.

| OS | Where `policies.json` goes |
|---|---|
| Windows | the folder `distribution` next to `firefox.exe` |
| macOS | `Firefox.app/Contents/Resources/distribution` |
| Linux | `/etc/firefox/policies`, or `distribution` in Firefox's own folder |

AutoDOM needs Firefox 153 or newer. After the install Firefox keeps the add-on up to date by itself, see
[UPDATES.md](../UPDATES.md#firefox). Mozilla's list of policies:
<https://firefox-admin-docs.mozilla.org/>.

### The native helper

The policy installs the add-on only. The add-on does not link without the native helper
`com.autodom.bridge`, and that is registered for each user, without admin rights. Run this as the user,
after Firefox was started once:

```bash
npm install -g @aswincodes/autodom
autodom setup --browser firefox --no-wait
```

It writes the helper's manifest to the place where Firefox looks for it:

| OS | Manifest of the helper |
|---|---|
| Windows | registry key `HKCU\Software\Mozilla\NativeMessagingHosts\com.autodom.bridge`, which names the file |
| macOS | `~/Library/Application Support/Mozilla/NativeMessagingHosts/com.autodom.bridge.json` |
| Linux | `~/.mozilla/native-messaging-hosts/com.autodom.bridge.json` |

It allows the add-on `autodom@eziocode.github.io` only. AutoDOM has no installer for the whole machine here.

### Sites where AutoDOM may not act

`blockedUrlPatterns` works as in Chromium browsers. In Firefox it goes under `3rdparty` in the same file,
next to `ExtensionSettings`:

```json
{
  "policies": {
    "3rdparty": {
      "Extensions": {
        "autodom@eziocode.github.io": {
          "blockedUrlPatterns": ["example.com/admin/*", "*.bank.example"]
        }
      }
    }
  }
}
```

### Check it

Open `about:policies` in Firefox: **Active** lists the entries, **Errors** what Firefox did not accept.
AutoDOM is then in `about:addons`, and its popup says **Ready** once the helper is registered.

To remove it, take the entry out of `policies.json` and restart Firefox.

## Verifying

Open `chrome://policy` (or `edge://policy` / `brave://policy`) and look for
`ExtensionSettings`. The AutoDOM ID should be listed with
`installation_mode: force_installed` and the expected `update_url`. Reload
policies and re-launch the browser. A successfully written file is not enough:
do not expect managed installation or updates until the browser reports the
entry as active.

## Uninstalling

Run `install.sh --remove` (Unix) or `install.ps1 -Remove` (Windows). The
policy entry is removed and the extension is uninstalled on next browser
launch.

## File layout

```
enterprise/
├── README.md                       — this file
├── install.sh                      — macOS + Linux bootstrap
├── install.ps1                     — Windows bootstrap
├── windows/
│   └── autodom-policy.reg.tmpl     — Chrome / Edge / Brave registry keys
├── macos/
│   ├── com.google.Chrome.plist.tmpl
│   ├── com.microsoft.Edge.plist.tmpl
│   └── com.brave.Browser.plist.tmpl
├── linux/
│   └── autodom-policy.json.tmpl    — single template; copied per-browser dir
└── common/
    └── extension-settings.json     — canonical policy fragment (reference)
```
