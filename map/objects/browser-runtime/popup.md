---
type: object
cluster: browser-runtime
universe: live
status: verified
verified: 2026-12-05 @ 97d8275
title: "Popup"
description: "Settings UI: Status, Security, Config, Chat, Features, Logs tabs"
entity: ../../../extension/popup/popup.js
---

# Popup

`extension/popup/popup.html` + `popup.js`: the extension's settings and status UI.

## Why this shape

The side panel is for working; the popup is for configuring: connection port, security (Ask
before act), AI provider, feature flags, logs, update check. It loads `feature-flags.js` directly
so it writes the same normalized key the SW reads (`extension/popup/popup.html:1121-1122`).

## Shape

- Tabs `status`, `security`, `config`, `chat`, `features`, `logs`:
  `extension/popup/popup.html:39-44`. The old Scripts tab is gone (`AUTOMATION.md` lists what
  replaced it).
- Controller `extension/popup/popup.js` (~4k lines); header names the six tabs (`:1-6`).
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
