---
type: object
cluster: browser-runtime
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
title: "Popup"
description: "Settings UI: Status, Security, Config, Chat, Features, Logs tabs"
entity: ../../../extension/popup/popup.js
---

# Popup

`extension/popup/popup.html` + `popup.js`: the extension's settings and status UI.

## Why this shape

The side panel is for working; the popup is for configuring: connection port, security (Ask
before act), AI provider, feature flags, logs, update check. It loads `feature-flags.js` directly
so it writes the same normalized key the SW reads (`extension/popup/popup.html:1123-1125`).

## Shape

- Tabs `status`, `security`, `config`, `chat`, `features`, `logs`:
  `extension/popup/popup.html:39-44`. The old Scripts tab is gone (`AUTOMATION.md` lists what
  replaced it).
- Controller `extension/popup/popup.js` (~4k lines); header names the six tabs (`:1-6`).
- Status tab: `popup.js` asks the SW for `GET_STATUS` on open and every 2 s (`refreshStatus`),
  and re-renders on `STATUS_UPDATE`; both carry `link` and `browsers` (and `install`
  `{ bridge, extension, launcherUpdate }`, which the popup does not show yet; see
  [app-folder](../bridge/app-folder.md)).
  `extension/popup/link-view.js` (`AutoDOMLinkView.linkView`) turns them into dot, word, detail,
  button and browser rows, and `updateUI` only writes that into the DOM. **Use this browser**
  sends `USE_THIS_BROWSER`. There is no Connect button or Auto-connect switch; the port field
  sits in Config, Advanced, and a change stores `mcpPort` and sends `START_MCP`.
- Config tab, provider section: Effort select and Advanced (temperature, max reply tokens,
  Ollama context window) write storage key `aiProviderTuning` on change, apart from the
  provider's save and connection test (`initProviderTuning`, end of `extension/popup/popup.js`).
- Toolbar icon opens the side panel, not the popup (`default_title` "open chat side panel" in
  manifest `action`; `setPanelBehavior`).

## Connected to

- **joins:** [feature-flags](../storage/feature-flags.md) (Features tab writes);
  [action-gate](../permissions/action-gate.md) (Security tab); [native-host](../bridge/native-host.md)
  (Bridge check / Fix); [update-manifest](../bridge/update-manifest.md) (check update).
- **looks-like-but-is-not:** [chat-panel](chat-panel.md).

## If you change this

- **Hits:** tab ids used by docs (`README.md`, `AUTOMATION.md`); settings keys shared with SW.
- **Does not hit:** tool execution.

## Surfaces

| Surface | Role |
|---|---|
| user | configures |

## See

- Source: `extension/popup/popup.js`
