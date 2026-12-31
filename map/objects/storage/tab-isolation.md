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
  `AUTODOM_ISOLATION_IDLE_MS`, sent on every `TOOL_CALL` frame (`server/index.js:847-853`);
  chat-panel requests bypass isolation (`:854-856`).
- Tools `pin_tab` (`server/index.js:11612`), `finish_session` (`:11664`).
- `onTabTaken(fn)` / `onTabReleased(fn)`: a tab becomes AutoDOM's to work in (opened, adopted, claimed),
  or an adopted one is given back.
- `lastNormalWindow()`: the window for a new tab, and the one that gets the focus back. Firefox ignores
  `windowTypes` in `getLastFocused` and may give a popup, so its `type` is checked; `null` when it is not
  known. `newGroup(tabId, look)`: a group in the tab's own window, not in the one used last, which is the
  browser's default. Tabs of a client are grouped one after the other (`intoGroup`), and a group that is
  in a popup window takes no more (`groupWindow`).
- `regroupTab(clientId, tabId)`: back into the client's group after a window of its own for its size
  ([firefox-protocol](../browser-runtime/firefox-protocol.md)).
- `onGiveBack(fn)`: awaited with the tab id before an adopted tab returns to the user, on every path
  (`finish_session`, `unpin_tab`, `close_tab`, idle, disconnect, client gone). The service worker's
  `_giveTabBack` resets the tab's size there and takes the debugger off it, and `AutoDOMBrowser.giveBack`
  ends all other emulation: one path for both browsers. Waited for at most `HOOK_MS`. What a hook could
  not put back is in `problems` of `release()`, and in the reply of `finish_session`.
- **Tabs that pages open.** `childOf(tab)` is the one place that decides whose a new tab is; tools never
  check it themselves. It gives `{ clientId, asIs }`, or null for the user's.
  - A session's own page in the background: the tab is the session's (`owned`), closed when it ends.
  - A page in front, or lent by the user: only while a call acts there or waits for it (`actsOn`,
    `_TAB_OPENING_TOOLS` in the service worker, each step of a workflow run) and for `ACTED_MS` after.
  - A page in a window made for its size (Firefox) is in front there without the user, so it counts as in the
    background unless that window has the focus or had it up to `USER_CLICK_MS` ago (`userIsAway`).
  - `asIs`: the user was at that page when the tab came, or up to `USER_CLICK_MS` before, or it is not
    known. They may have opened it, so it is adopted: AutoDOM works in it but never moves, groups or
    closes it (`staysPut`; in Firefox `set_viewport` is an error there). `finish_session` names it in `leftOpen`.
  - Who opened it comes from `webNavigation.onCreatedNavigationTarget`, not from `openerTabId`: Chromium
    names the tab in front there, for a Cmd+T tab too, and Firefox names none for a popup.
  - The browser shows a tab that a background page opens; the user's tab is put back in front.
  - A popup window stays one: its tab is tracked but never grouped, because grouping would move it out and
    close the window. `finish_session` and `close_tab` close it, with no blank tab in its place.
    `keepWindow` is the one guard that keeps a window from closing with its last tab. `switch_to_popup` refuses
    a window whose tab is not the client's; `wait_for_popup` names such a one only when its time is up, with
    a `hint`, and does not switch to it.
  - `close_popup` closes a popup only when every tab in it is the caller's own (`_whoseTab` in the service
    worker, which `switch_to_popup` asks too). One the user lent, or an `asIs` one, goes back to them and
    stays open; the user's, an unknown one and another client's are refused. Without isolation, and for the
    chat, own is the tab the caller chose (`ctx.chosenTabId`: a pin that was asked for, `switch_tab`), never
    just the one in front, and what a page opened because only this caller acted on it (`actsOn(tabId,
    caller)`, `openedFor`; waiting is not acting). `close_tab` asks the same for the tab of a popup.
  - Because, not while: `touched(tabId, at)` in `extension/background/user-input.js` says whether the user
    had done something on that page (null: not known, then refused).
    It asks every document when the popup opens; no answer within a second, or nobody listening there, is
    not known. A frame that takes no script counts only when it opened the popup. While an action without isolation runs
    and up to 5 s after, `blocked-popups.js` listens in every frame for trusted input. Real input that
    AutoDOM sends itself goes through `_sendInput`, which notes it, so that a press can be matched by kind,
    number and place. With isolation on nothing listens; there `asIs` still goes by who was in front.
  - `onChildTab(fn)` tells the tools (`wait_for_new_tab`, `wait_for_popup`), `openedFrom(tab)` gives the page it came from
    (`page_changes.new_tabs`).

## Connected to

- **owns:** the AutoDOM tab group, owned/adopted tab sets per client.
- **joins:** [tab-size](../browser-runtime/tab-size.md) (`onGiveBack`); [tool-lanes](../bridge/tool-lanes.md) (exclusive gate only without isolation);
  [schedules](schedules.md) (runner tabs); [step-trail](step-trail.md) (`owned` capture);
  [active-browser](../bridge/active-browser.md): `onRelease(clientId, reason)` now drives the
  service worker's `SESSION_RELEASED` frame, which releases that client's binding in the bridge's
  browser registry.
- **looks-like-but-is-not:** user "takeover" (`_takeoverTabs`, user pauses the agent on a tab).

## If you change this

- **Hits:** every tool's choice of target tab; `finish_session` cleanup; when a client's session
  ends, the bridge's binding of that client (through `onRelease` → `SESSION_RELEASED`); tests
  `tests/tab-isolation.test.mjs`, `tests/sw-new-tabs.test.mjs`, `server/test/test-isolation-lifecycle.cjs`.
- **Does not hit:** permissions or tiers.

## Surfaces

| Surface | Role |
|---|---|
| MCP clients | `pin_tab`, `finish_session` |
| user | sees the AutoDOM group |

## See

- Source: `extension/background/tab-isolation.js`, `extension/background/user-input.js`
