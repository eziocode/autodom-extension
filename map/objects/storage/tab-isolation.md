---
type: object
cluster: storage
universe: live
status: verified
verified: 2026-12-31 @ 5d57750
title: "Tab isolation"
description: "Sessions and the tabs they hold: one holder per tab, owned tabs closed, adopted tabs restored; state in chrome.storage.local, restored after a reload"
entity: ../../../extension/background/tab-isolation.js
---

# Tab isolation

`AutoDOMTabGroup` (`extension/background/tab-isolation.js`): keeps each session's automation on its own
background tabs, so the user and several agents share one browser.

## Why this shape

The agent must never take over the tab the user is in, nor one another session works in. Tabs AutoDOM opens
("owned") stay in the background; a user tab is touched only when adopted (`pin_tab`, the one way), and its
window, index, group and pinned state are remembered so `release()` puts it back. Ownership is by session id
and tab id, never by group or title: tab groups only show the user whose tabs they are, and a browser
without them is isolated the same way (`extension/background/tab-isolation.js`).

## Shape

- `chrome.storage.local["__autodom_sessions"]` (`stored()`): `sessions`, `releasing` (kept until each tab is
  closed or back, so a stopped worker goes on with it), `ended` `{id, reason, at}`, `unlinkedAt`. Of a page
  only its origin is stored, of a private window's tab nothing. `persist()` has one write on its way and one
  for all who ask meanwhile; a tool's reply waits for `saved()`, so an id an agent has is stored. A write
  that fails is tried again. A tab in no group of ours also has a hash of its address (`pageMark()`).
  Setting `isolationEnabled`: `extension/background/tab-isolation.js`.
- `hydrate()` restores. `run` equals `__autodom_sessions_run` in `storage.session`: the worker only stopped,
  and every tab that exists is taken back. Else it was a reload or a browser start: it waits up to 1 s for
  `runtime.onStartup` (then all are over, "the browser was restarted", also when that comes later), and
  takes a tab back only if its group or its site is the stored one; one that was in no group only on the
  same page. A damaged record costs that session only, another `v` is not read. A session left without any
  of its tabs is over ("could not be restored"); those tabs stay open. The pin comes back through
  `configure({ pins })`; `restoredPage(tabId)` is the page the tab guard then expects.
- Two clocks per session, both over a restart: idle (30 min, or the `isolationIdleMs` it was started with)
  and `disconnectedAt`, set by `serverGone(ids)` (`CLIENT_GONE`) and `linkChanged(false)`. After
  `DISCONNECT_MS` (2 min) it is released. A call ends the wait; a new link only that for the link. The
  workflow runner is `standalone`: it needs no server. `serverBack(ids)` (`SESSIONS_SERVED`) takes a
  `CLIENT_GONE` back. After a sleep of the machine `noteAwake()` moves the clocks on by it. `sweepIdle()`
  (alarm, every 30 s) releases all that are due at once and skips one with a running call.
- `holders` tabId → session record decides who has a tab. `claim()` writes it before any await, once
  `ready()` has restored the stored claims. It keeps the tab until it is closed or back in place, also after
  the session itself is gone; others get `TAB_IN_USE`, which never names the holder.
- `refuseTab()` and `refuseWindow()` say why a session may not use a tab or a window, as the error the agent
  gets: `TAB_IN_USE` for another client's and for the user's (then it names `pin_tab`). `_checkTabParams`
  (`extension/background/service-worker.js`) asks once per call, for every `tabId` and `windowId` of every
  tool and batch step, for what `browser_tabs` names by position and for the recording a stop would end; an
  id the caller did not give is not told. Lists show other clients' tabs only as `inUseByOtherSessions:
  <count>`.
- A tab the browser gives a new id (`tabs.onReplaced`) stays with its session: `onTabReplaced()`; pin,
  running calls and guard follow in the service worker.
- A popup's tab joins its session without being grouped: that would close its window (`isPopup()`,
  `extension/background/tab-isolation.js`). Closing it opens no blank replacement tab.
- Session record: `newState()`. One begun with `startSession()` lives until it is released, also without
  tabs. Any other client id (`mcp_…`, chat panel, scripts, workflow runner) is forgotten with its last tab,
  once no call of it is running (`beginCall()`).
- `sessionState()`: live, ended or unknown. The newest 200 ended sessions keep their reason; the wording
  comes from `endReason()`. `assertLive()` throws for the last two, in the words an agent gets
  (`sessionUnknown()`). Who starts a session and when: [sessions](../bridge/sessions.md).
- Group title: `pickTitle()`: the task, else `<site> · <last 4 of the id>`, with ` (2)`… when taken;
  "AutoDOM" for a client that never started a session.
- `release()`: `onRelease` hooks at once and the session ends; then it waits for the session's running calls
  (35 s at most) and for `onBeforeRelease` hooks (2 s); then adopted tabs go back and owned tabs close, one
  session at a time. Never closed: a tab that is pinned or out of the group it was put in, one that shows a
  page the user opened, one they have taken over (`closeOwned()`). A timed release (idle, disconnected) also
  leaves an owned tab the user is looking at open and ungrouped; `finish_session` closes that one.
- Before one tab is given back (`unpin_tab`, `disown`, `close_tab` on an adopted tab) the same
  `onBeforeRelease` hooks run for it, reason `handed_back`. `_endRecordingsOf` (workflow, HAR and video
  recordings) uses them: a session's recording ends with its hold on the tab, or it would go on taking down
  the user.
- `handBack()` is the one way a tab leaves a session and stays open: an adopted tab given back, `disown`,
  and an owned tab that is not closed (it is the user's, a timed release with the user on it, a window that
  cannot be kept open, a close that failed). First it awaits the `onGiveBack(fn)` hooks with the tab id, 2 s
  at most for all of them (10 s in Firefox, `giveBackMs`), while the tab is still in place and taken;
  `inTime()`, their second argument, is false after that. The service worker's `_giveTabBack` resets the
  tab's size there and takes the debugger off it. The user's own HAR recording keeps the debugger; then
  every override is taken back by hand (`_clearOverrides`). A performance trace of the session's ends
  (`_dropTrace`). What was captured on the tab (console, network, screenshot baselines, a macro recorder)
  goes too: the next holder must not read it. A snapshot diff's baseline is kept per client in the server.
  Last, once nobody holds the tab, it calls the `onTabReleased(fn)` hooks (Firefox gives the page its own
  dialogs back).
- A page that asks the user before it is left keeps the browser from answering `tabs.remove`. No close waits
  for that: `AutoDOMBrowser.leavePage` gives up when the question is reported (Chrome without a debugger:
  after 3 s), and `closeTab()` after 5 s in any case, because all releases share one turn. A session's tabs
  close together for the same reason. `close_tab` then leaves the tab with its session. If it was the
  window's last tab, its replacement stays until the page runs again (`removeBlankIfStays`), and for good
  once the user has turned to it; the same at the end of a session. The end of a session hands it to the
  user, debugger off and the question still open; `finish_session` answers with an `error` and `closed`,
  `restored`, `left`, and the session is over all the same.
- Whose page a tab shows, and what a session is told when its tab was closed, moved or navigated
  (`TAB_CLOSED`, `TAB_MOVED`, `TAB_NAVIGATED`), is the [tab guard](../browser-runtime/tab-guard.md)'s. This
  module carries it out: `giveToUser()` takes the tab from every call at once, `mark()` stores what the user
  did in it, and before a close `closeOwned()` and `closeManagedTab()` ask `usersPage()`.
- Who opened a tab: `webNavigation.onCreatedNavigationTarget` only (`openedFrom()`, `onTabOpened()`).
  `openerTabId` of `tabs.onCreated` is, in Chromium, the tab that was in front, and is used only where that
  event does not exist. `wasInFront()` tells the guard whether the user could have clicked in the source. A
  tab of the user's that the browser put in a session's group leaves it (`leaveGroupsOfSessions()`).
  `wait_for_new_tab`, `wait_for_popup` and `page_changes.new_tabs` ask `openedFrom()` too. Real browser:
  `opener` in `tests/e2e/sessions.mjs`.
- Server opt-out: `AUTODOM_ISOLATION=0` / `--no-isolation`, idle override `AUTODOM_ISOLATION_IDLE_MS`, sent
  on every `TOOL_CALL` frame (`server/index.js`); chat-panel requests bypass isolation.
- Tools `pin_tab` (`server/index.js`), `finish_session`.
- `onTabTaken(fn)` / `onTabReleased(fn)`: a tab becomes AutoDOM's to work in (opened, adopted, claimed), or
  an adopted one is given back.
- `openTab(url, { windowId, active })`, used by `createOwnedTab()`, and by `open_new_tab` without isolation:
  without a window it takes the normal one used last that is not private (`publicWindowId()`), and makes one
  when only private ones are open. Where Firefox makes every window private ("Never remember history",
  `extension.inIncognitoContext`), it takes the last one. So a session is never in an incognito window unless
  it took the user's tab there with `pin_tab`.
- From then on (`isPrivate`, also after that tab has closed) its next tabs are in private windows only: in that
  tab's, else in another that is open, else an error (`nextWindow()`).
- `made`, kept in `storage.session`: the windows AutoDOM made. One closes with its last tab while the browser
  has another (`mayClose()`), and until the user turns to it the tab in front there counts as in the
  background (`userIsAway()`).
- `lastNormalWindow()`: the window used last, private or not: the one that gets the focus back. Firefox ignores
  `windowTypes` in `getLastFocused` and may give a popup, so its `type` is checked; `null` when it is not
  known. `newGroup(tabId, look)`: a group in the tab's own window, not in the one used last, which is the
  browser's default. Tabs of a client are grouped one after the other (`groupTab`), and a group that is in
  a popup window takes no more (`groupWindow`).
- `regroupTab(clientId, tabId)`: back into the client's group after a window of its own for its size
  ([firefox-protocol](../browser-runtime/firefox-protocol.md)).
- What a hook of `onGiveBack`, `onBeforeRelease` or `onRelease` could not put back is in `problems` of
  `release()`, and in the reply of `finish_session`, `unpin_tab` and `close_tab`. In Firefox
  `AutoDOMBrowser.giveBack` ends all emulation there. `movedOut(tabId)` and `regroupTab()`: AutoDOM itself
  moved a tab to a window of its own for its size, so the guard does not take it for the user's doing. The
  window is remembered: once the tab is in another, `leftWindow` says that the user took it, and it is theirs.
- **Tabs that pages open.** `childOf(tab)` is the one place that decides whose a new tab is; tools never
  check it themselves. It gives `{ clientId, asIs }`, or null for the user's.
  - A page of a tab the session created: its tab joins the session at once. Then `childIsUsers` (the guard's
    `onChild()`) finds out whether the user opened it; if so it goes to them, and no tool is given it.
  - A page of a lent tab: only while a call acts there or waits for it (`actsOn`, `_TAB_OPENING_TOOLS` in
    the service worker, each step of a workflow run), for `ACTED_MS` after, or when the guard's
    `actedRecently` says so. Then `childIsUsers` is asked too, and here "not known" means the user's.
  - A page in a window made for its size (Firefox) is in front there without the user, so it counts as in
    the background unless that window has the focus or had it up to `USER_CLICK_MS` ago (`userIsAway`). The
    same in a window made because only private ones were open, until the user turns to it.
  - `asIs`: the user was at that page when the tab came, or up to `USER_CLICK_MS` before, or it is not
    known. It is adopted: AutoDOM works in it but never moves, groups or closes it (`staysPut`; in Firefox
    `set_viewport` is an error there). `finish_session` names it in `leftOpen`. A page the user opens in it
    makes it theirs, as in a tab the session created.
  - The browser shows a tab that a background page opens; the user's tab is put back in front.
  - `keepWindow` is the one guard that keeps a window from closing with its last tab. A popup may go, as
    long as the browser has a normal window.
  - `wait_for_new_tab` and `wait_for_popup` are told by `onChildTab(fn)`. Another page's popup is no answer:
    when the time is up, the user's is named in a `hint`, another session's is not.
  - `close_popup` closes a popup only when every tab in it is the caller's own (`_whoseTab` in the service
    worker). With isolation `refuseWindow()` speaks first. A lent or an `asIs` one goes back to the user and
    stays open. Without isolation, and for the chat, own is the tab the caller chose (`ctx.chosenTabId`: a
    pin that was asked for, `switch_tab`), never just the one in front, and what a page opened because only
    this caller acted on it (`actsOn(tabId, caller)`, `openedFor`; waiting is not acting). `close_tab` asks
    the same for the tab of a popup.
  - Because, not while: without isolation `touched(tabId, at)` in `extension/background/user-input.js` says
    whether the user had done something on that page (null: not known, then refused). It asks every document
    when the popup opens; no answer within a second, or nobody listening there, is not known. A frame that
    takes no script counts only when it opened the popup. While such an action runs and up to 5 s after,
    `blocked-popups.js` listens in every frame for trusted input (`AUTODOM_PAGE_INPUT`; the guard's own
    watch is `AUTODOM_USER_INPUT`). Real input that AutoDOM sends itself goes through `_sendInput`, which
    notes it for both.
  - `openedFrom(tab)` gives the page a tab came from (`page_changes.new_tabs`), `openerOf(tab)` as far as it
    is known now. `briefTabOf(tabId)`: whose a tab was that closed again at once, as Firefox makes one for a
    file; `list_downloads` and `wait_for_download` need it.

## Connected to

- **owns:** the sessions, their owned/adopted tabs and their tab groups.
- **joins:** [tab-guard](../browser-runtime/tab-guard.md); [sessions](../bridge/sessions.md);
  [tab-size](../browser-runtime/tab-size.md) (`onGiveBack`, `onBeforeRelease`);
  [tool-lanes](../bridge/tool-lanes.md) (exclusive gate only without isolation); [schedules](schedules.md)
  (runner tabs); [step-trail](step-trail.md) (`owned` capture);
  [active-browser](../bridge/active-browser.md): `onRelease(clientId, reason)` drives the service worker's
  `SESSION_RELEASED` frame, which releases that client's binding in the bridge's browser registry.
- **looks-like-but-is-not:** user "takeover" (`_takeoverTabs`, user pauses the agent on a tab).

## If you change this

- **Hits:** every tool's choice of target tab; `finish_session` cleanup; when a client's session ends, the
  bridge's binding of that client (through `onRelease` → `SESSION_RELEASED`); the stored record, which
  existing installs have (another `v` is not read); tests `tests/tab-isolation.test.mjs`,
  `tests/sw-new-tabs.test.mjs`, `tests/tab-guard.test.mjs`, `tests/sw-sessions.test.mjs`,
  `server/test/test-isolation-lifecycle.cjs`.
- **Does not hit:** permissions or tiers.

## Surfaces

| Surface | Role |
|---|---|
| MCP clients | `pin_tab`, `finish_session` |
| user | sees one tab group per session, where the browser has groups |

## See

- Source: `extension/background/tab-isolation.js`, `extension/background/user-input.js`
