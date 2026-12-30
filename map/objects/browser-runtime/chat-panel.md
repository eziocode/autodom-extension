---
type: object
cluster: browser-runtime
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
title: "Chat panel"
description: "One chat-panel.js in two hosts: Chrome side panel and in-page overlay (Ctrl/Cmd+Shift+K)"
entity: ../../../extension/content/chat-panel.js
---

# Chat panel

`extension/content/chat-panel.js`, rendered in two hosts: the Chrome side panel
(`sidepanel/index.html`) and an in-page overlay injected into the tab.

## Why this shape

One UI, two places: the side panel stays open across tabs; the overlay sits on the page. A flag set
before load (`window.__AUTODOM_SIDE_PANEL_MODE__`) tells the shared script to render full-window
instead of injecting into a host page (`extension/sidepanel/bootstrap.js:1-4`). The panel is
also where ActionGate prompts appear and where the user changes approval rules (`/rules`) —
agents cannot.

## Shape

- Side panel: `extension/sidepanel/index.html:22-24` loads `bootstrap.js`,
  `common/webext-api.js`, `content/chat-panel.js`; toolbar icon opens it
  (`setPanelBehavior`, `extension/background/service-worker.js:13989-13992`;
  `side_panel` in manifest). The shortcut's open/close toggle is `AutoDOMBrowser.panel.toggle`
  ([browser-adapter](browser-adapter.md)).
- Overlay: injected by `ensureChatPanelInjected` (`:13875`); command `toggle-chat-panel`
  Ctrl/Cmd+Shift+K (manifest `commands`).
- Talks to SW; SW routes to the chat agent ([agent-tools](agent-tools.md)) or to the IDE agent
  over the bridge (`get_pending_chat_requests` / `respond_to_chat`).
- Chat-panel requests act on the user's tab (bypass isolation) under client id
  `<MY_CLIENT_ID>:chat`: `server/index.js:800-807`.

## Connected to

- **joins:** [action-gate](../permissions/action-gate.md) (prompts, `/rules`);
  [agent-tools](agent-tools.md); [tab-isolation](../storage/tab-isolation.md);
  [workflows-runs](../storage/workflows-runs.md) (`/teach`); [schedules](../storage/schedules.md)
  (shortcuts as `/<name>`).
- **looks-like-but-is-not:** [popup](popup.md) (settings UI, also has a Chat tab).

## If you change this

- **Hits:** both hosts at once; prompt protocol `ACTION_GATE_REQUEST` / `ACTION_GATE_DECISION`;
  `tests/chat-panel-reload.test.mjs`, `server/test/test-chat-stream.cjs`.
- **Does not hit:** MCP tool list.

## Surfaces

| Surface | Role |
|---|---|
| user | chats, approves, sets rules |
| chat AI / IDE agent | answers |

## See

- Source: `extension/content/chat-panel.js`
