---
type: object
cluster: storage
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
title: "Tab group isolation"
description: "Per-client 'AutoDOM' tab group: owned tabs closed, adopted tabs restored; state in chrome.storage.session"
entity: ../../../extension/background/tab-isolation.js
---

# Tab group isolation

`AutoDOMTabGroup` (`extension/background/tab-isolation.js`): keeps automation in a background
"AutoDOM" tab group so user and agent share one browser.

## Why this shape

The agent must never take over the tab the user is in. Tabs AutoDOM opens ("owned") stay in the
background group; a user tab is touched only when adopted (`pin_tab` / `switch_tab` with a
tabId), and its window, index, group and pinned state are remembered so `release()` puts it back.
State is mirrored to `chrome.storage.session` so a SW restart does not orphan tabs
(`extension/background/tab-isolation.js:1-22`).

## Shape

- `STORAGE_KEY "__autodom_tab_groups"` (session storage), setting `isolationEnabled`, title
  "AutoDOM", color blue, idle 300 s: `extension/background/tab-isolation.js:25-30`.
- Per-client state `{groupId, owned, adopted, lastActivity, inflight}` (`:33-34`).
- Server opt-out: `AUTODOM_ISOLATION=0` / `--no-isolation`, idle override
  `AUTODOM_ISOLATION_IDLE_MS`, sent on every `TOOL_CALL` frame (`server/index.js:793-799`);
  chat-panel requests bypass isolation (`:800-802`).
- `onTabTaken(fn)` / `onTabReleased(fn)`: a tab becomes AutoDOM's to work in (opened, adopted, claimed),
  or an adopted one is given back. `restoreAdopted` waits for the hooks, at most `HOOK_MS`: in Firefox the tab may
  first have to leave its viewport window. What a hook could not put back is in `problems` of
  `release()`, and in the reply of `finish_session`.
- `lastNormalWindow()`: the window for a new tab. Firefox ignores `windowTypes` in `getLastFocused` and
  may give a popup, so its `type` is checked; `null` when it is not known. `newGroup(tabId, look)`: a
  group in the tab's own window, not in the one used last, which is the browser's default. Tabs of a
  client are grouped one after the other, and a group that is in a popup window takes no more.
- `regroupTab(clientId, tabId)`: back into the client's group after such a window
  ([firefox-protocol](../browser-runtime/firefox-protocol.md)).
- Tools `pin_tab` (`server/index.js:11575`), `finish_session` (`:11627`).

## Connected to

- **owns:** the AutoDOM tab group, owned/adopted tab sets per client.
- **joins:** [tool-lanes](../bridge/tool-lanes.md) (exclusive gate only without isolation);
  [schedules](schedules.md) (runner tabs); [step-trail](step-trail.md) (`owned` capture);
  [active-browser](../bridge/active-browser.md): `onRelease(clientId, reason)` now drives the
  service worker's `SESSION_RELEASED` frame, which releases that client's binding in the bridge's
  browser registry.
- **looks-like-but-is-not:** user "takeover" (`_takeoverTabs`, user pauses the agent on a tab).

## If you change this

- **Hits:** every tool's choice of target tab; `finish_session` cleanup; when a client's session
  ends, the bridge's binding of that client (through `onRelease` → `SESSION_RELEASED`); tests
  `tests/tab-isolation.test.mjs`, `server/test/test-isolation-lifecycle.cjs`.
- **Does not hit:** permissions or tiers.

## Surfaces

| Surface | Role |
|---|---|
| MCP clients | `pin_tab`, `finish_session` |
| user | sees the AutoDOM group |

## See

- Source: `extension/background/tab-isolation.js`
