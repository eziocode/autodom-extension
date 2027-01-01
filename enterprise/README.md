# Installing AutoDOM by browser policy

These templates use Chromium's enterprise policy to install AutoDOM without a
question to the user, and keep it updated from AutoDOM's own update endpoint:

  https://eziocode.github.io/autodom-extension/updates.xml

Run the installer for your system once per machine (admin/root). The scripts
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

- `installation_mode: force_installed`: installed at the next launch; the user
  cannot turn it off.
- `update_url`: AutoDOM's own update endpoint.

The policy is for this one extension. It does not change any other
extension setting on the machine and does not turn on developer mode.

## Configuring the extension ID

The installers need the extension's ID in `AUTODOM_EXTENSION_ID` and stop without it. The official
AutoDOM has the ID `kpjdffgogiajnkajnjneiboaincnaokf`. A fork that you sign with your own key has another one
([RELEASE-SIGNING.md](../docs/RELEASE-SIGNING.md)). To use a template by hand, replace
`__AUTODOM_EXTENSION_ID__` in it.

```bash
# macOS / Linux
sudo AUTODOM_EXTENSION_ID=kpjdffgogiajnkajnjneiboaincnaokf ./enterprise/install.sh
```

```powershell
# Windows
$env:AUTODOM_EXTENSION_ID = "kpjdffgogiajnkajnjneiboaincnaokf"
powershell -ExecutionPolicy Bypass -File .\enterprise\install.ps1
```

## Firefox

The installers above do not touch Firefox. Firefox has policies of its own, in a file named `policies.json`.

> **Three things first.** Mozilla turned AutoDOM's page off on 1 January 2027, so this cannot work until the page is back.
> It needs version 10.0.1 or newer on
> [the add-on's page at Mozilla](https://addons.mozilla.org/firefox/addon/autodom/); the 2.1.0 before it does not
> work with this AutoDOM. And this is written from Mozilla's documentation: AutoDOM has not been tried with Firefox
> policies on any system.

### Install the add-on by policy

```json
{
  "policies": {
    "ExtensionSettings": {
      "<ID of the add-on>": {
        "installation_mode": "force_installed",
        "install_url": "https://addons.mozilla.org/firefox/downloads/latest/autodom/latest.xpi"
      }
    }
  }
}
```

For `<ID of the add-on>` put the `guid` from <https://addons.mozilla.org/api/v5/addons/addon/autodom/>. Firefox also shows
it on `about:support`, under the add-ons, once AutoDOM is installed.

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
`com.autodom.bridge`, and that is registered for each user, without admin rights. Run this as the user:

```bash
npm install -g @aswincodes/autodom
autodom setup --browsers firefox --yes --no-wait
```

The second command ends with exit code 2 while the add-on is not linked yet. It writes the helper's manifest to the place where Firefox looks for it:

| OS | Manifest of the helper |
|---|---|
| Windows | registry key `HKCU\Software\Mozilla\NativeMessagingHosts\com.autodom.bridge`, which names the file |
| macOS | `~/Library/Application Support/Mozilla/NativeMessagingHosts/com.autodom.bridge.json` |
| Linux | `~/.mozilla/native-messaging-hosts/com.autodom.bridge.json` |

It allows the add-on with the ID of that page only. AutoDOM has no installer for the whole machine here.

### Sites where AutoDOM may not act

`blockedUrlPatterns` works as in Chromium browsers. In Firefox it goes under `3rdparty` in the same file,
next to `ExtensionSettings`:

```json
{
  "policies": {
    "3rdparty": {
      "Extensions": {
        "<ID of the add-on>": {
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
