---
type: object
cluster: browser-runtime
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
title: "Chat panel"
description: "The chat, in the browser's side panel only (Ctrl/Cmd+Shift+K)"
entity: ../../../extension/content/chat-panel.js
---

# Chat panel

`extension/content/chat-panel.js`, loaded by the side panel (`extension/sidepanel/index.html`).

## Why this shape

A page can read and click everything in its own document, so the chat, its prompts and its history
live in the extension's page only (`sidepanel/index.html`). `sidepanel/bootstrap.js` sets
`window.__AUTODOM_SIDE_PANEL_MODE__` before the script loads; without it `chat-panel.js` does nothing.
The panel is also where ActionGate prompts appear and where the user changes approval rules
(`/rules`): agents cannot.

## Shape

- `extension/sidepanel/index.html` loads `approvals.js`, `bootstrap.js`, `common/webext-api.js`,
  `content/chat-panel.js`; the toolbar icon opens it (`setPanelBehavior`; `side_panel` in manifest; in Firefox
  `sidebar_action`, and `action.onClicked` toggles it).
- Ctrl/Cmd+Shift+K toggles it (`AutoDOMBrowser.panel.toggle`, [browser-adapter](browser-adapter.md));
  Ctrl/Cmd+Shift+L opens it with the cursor in the prompt (`panel.openPrompt` → `AUTODOM_SIDEPANEL_FOCUS`).
- Prompts: `_askChatUser` in the service worker; with no panel open they wait in `approvals.js`.
- Talks to SW; SW routes to the chat agent ([agent-tools](agent-tools.md)) or to the IDE agent
  over the bridge (`get_pending_chat_requests` / `respond_to_chat`).
- Chat-panel requests act on the user's tab (bypass isolation) under client id
  `<MY_CLIENT_ID>:chat`: `server/index.js:863-870`.
- A chat answered by a command-line tool runs in the bridge: `runCliPrompt` (`server/index.js:8637`), arguments from
  `server/cli-args.js` (AutoDOM's tools or none, the prompt on stdin), Claude and Copilot attached to AutoDOM's
  tools by `_attachChatMcp` (`server/index.js:8593`). Provider addresses: `server/provider-url.js`, same function in
  `extension/background/providers.js`.

## Connected to

- **joins:** [action-gate](../permissions/action-gate.md) (prompts, `/rules`);
  [agent-tools](agent-tools.md); [tab-isolation](../storage/tab-isolation.md);
  [workflows-runs](../storage/workflows-runs.md) (`/teach`); [schedules](../storage/schedules.md)
  (shortcuts as `/<name>`).
- **looks-like-but-is-not:** [popup](popup.md) (settings UI, also has a Chat tab).

## If you change this

- **Hits:** prompt protocol `ACTION_GATE_REQUEST` / `ACTION_GATE_DECISION`;
  `tests/sw-chat-surface.test.mjs`, `server/test/test-chat-stream.cjs`.
- **Does not hit:** MCP tool list.

## Surfaces

| Surface | Role |
|---|---|
| user | chats, approves, sets rules |
| chat AI / IDE agent | answers |

## See

- Source: `extension/content/chat-panel.js`
