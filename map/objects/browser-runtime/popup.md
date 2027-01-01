---
type: object
cluster: browser-runtime
universe: live
status: verified
verified: 2026-12-19 @ f58d810
title: "Popup"
description: "Settings UI: Status, Security, Config, Chat, Features, Logs tabs"
entity: ../../../extension/popup/popup.js
---

# Popup

`extension/popup/popup.html` + `popup.js`: the extension's settings and status UI. It is called popup, but it
is shown inside the side panel, behind the gear (`_openSettingsOverlay` in `content/chat-panel.js`).

## Why this shape

The side panel is for working; the popup is for configuring: connection port, security (Ask before act), AI
provider, feature flags, logs, update check. It loads `feature-flags.js` directly so it writes the same
normalized key the SW reads (`extension/popup/popup.html`).

## Shape

- Tabs `status`, `security`, `config`, `chat`, `features`, `logs`: `extension/popup/popup.html`. The old
  Scripts tab is gone (`AUTOMATION.md` lists what replaced it).
- Controller `extension/popup/popup.js` (~4k lines); header names the six tabs.
- Status tab: `popup.js` asks the SW for `GET_STATUS` on open and every 2 s (`refreshStatus`), and
  re-renders on `STATUS_UPDATE`; both carry `link` and `browsers` (and `install` `{ bridge, extension,
  launcherUpdate }`, `linked`, `serverVersion`, `extensionVersion`; see
  [app-folder](../bridge/app-folder.md)). `extension/popup/link-view.js` (`AutoDOMLinkView.linkView`) turns
  them into dot, word, detail, button and browser rows, and `updateUI` only writes that into the DOM. **Use
  this browser** sends `USE_THIS_BROWSER`. There is no Connect button or Auto-connect switch; the port field
  sits in Config, Advanced, and a change stores `mcpPort` and sends `START_MCP`.
- Notice area (`#noticeArea`, `role="status"`, first child of `<main>`, so on every tab):
  `extension/popup/notices.js` (`AutoDOMNotices.notices`) decides which notices exist, their words and
  buttons from the last status, `noticeDismissals` and the platform (`detectPlatform`); `renderNotices` in
  `popup.js` only draws them (`textContent`, `white-space: pre-wrap`), on every `updateUI`. The migrate
  notice's command is `installLine(platform)`: `INSTALL_LINE` (`npm install -g @aswincodes/autodom &&
  autodom setup`), or on `win` `INSTALL_LINES_WINDOWS`, the same two commands on two lines, because Windows
  PowerShell 5.1 rejects `&&`. Copy copies what is shown. Show me how / How to switch open Config with "Move
  to the npm install" expanded. Remind me later stores `{ until }` (7 days), Don't show again `{ forever:
  true }` (both under `migrate`), Dismiss `{ version }` (under `elsewhere`), all in
  `chrome.storage.local.noticeDismissals`.
- Config tab (`extension/popup/popup.html`): Install (the install line, `installLine(detectPlatform())`, two
  lines on Windows and copied as shown, and `GET_INSTALL_INFO` as "Installed" or "Not installed yet");
  Connect your tools (a select over `AutoDOMSnippets.TOOLS` from `extension/popup/mcp-snippets.js`, snippet
  by `snippetFor` for the platform and the stored `mcpPort`, last choice in `configTool`); Add AutoDOM to
  another browser (`appExtensionDir`, else `~/AutoDOM/extension`); Move to the npm install (`#moveDetails`);
  Advanced (the port field). The old Server Path, MCP Config and TOML blocks are gone, so nothing in the
  popup reads the `serverPath` storage key any more (the SW still writes it).
- Config tab, provider section: Effort select and Advanced (temperature, max reply tokens, Ollama context
  window) write storage key `aiProviderTuning` on change, apart from the provider's save and connection test
  (`initProviderTuning`, end of `extension/popup/popup.js`).
- Toolbar icon opens the side panel, not the popup (`default_title` "open chat side panel" in manifest
  `action`; `setPanelBehavior`).

## Connected to

- **joins:** [feature-flags](../storage/feature-flags.md) (Features tab writes);
  [action-gate](../permissions/action-gate.md) (Security tab); [native-host](../bridge/native-host.md)
  (Bridge check / Fix); [update-manifest](../bridge/update-manifest.md) (check update).
- **looks-like-but-is-not:** [chat-panel](chat-panel.md).

## If you change this

- **Hits:** tab ids used by docs (`README.md`, `AUTOMATION.md`); settings keys shared with SW; `GET_STATUS`
  / `STATUS_UPDATE` / `GET_INSTALL_INFO` shapes the notices and Config tab read.
- **Does not hit:** tool execution.

## Surfaces

| Surface | Role |
|---|---|
| user | configures |

## See

- Source: `extension/popup/popup.js`
