---
type: object
cluster: browser-runtime
universe: live
status: verified
verified: 2026-12-31 @ 5d57750
title: "Tab guard"
description: "AutoDOMTabGuard: whose page a tab shows (judge), what the user did in it, and what a session is told before it acts"
entity: ../../../extension/background/tab-guard.js
---

# Tab guard

`AutoDOMTabGuard` (`extension/background/tab-guard.js`): decides whose page is in a tab a client holds,
gives the tab to the user when it is theirs, and stops a session's action that was meant for another page.
Who holds which tab is [tab isolation](../storage/tab-isolation.md)'s.

## Why this shape

The user can click, type an address or go back in a tab an agent works in. Then the agent's next action
would land on a page it has never seen, and the end of its session would close a page the user wants. So one
rule: an agent never closes or leaves a page the user opened. The browser does not say who opened a page.
The guard infers it, in one place, and when it does not know, the page is the user's.

## Shape

- `judge()` is the only place that decides, in this order; the first that fits counts:

  | What is known | Whose |
  |---|---|
  | the user drives the tab for the session (`_userDrives`: takeover, or a workflow recording) | session |
  | the user did something: typed an address; or, unless it is what the session's `navigate` asked for, acted on the page after the session last sent input, or went back or reloaded in front with no such tool or click of the session's | user |
  | the session's `navigate`, or what its input led to | session |
  | the page by itself: in the background, or in front with nobody touching it | page (stays with the session) |
  | not known | user |

  `verdict()` collects the facts for it; `arrived()`, `arrival()`, `usersPage()` and `onChild()` only ask.
  The whole table is a test ("judge: the whole table").
- Where a navigation came from: `onNavigation()` gets the events of webNavigation and webRequest. It goes by
  when the load began, which of the session's tools ran then (`begin()` and the function it returns; a tool
  that was refused or held counts as not run, `isRefused`), the transition and the request's initiator. What
  Chrome reports for each way is the table at the top of the file. Firefox sends the events of one load in
  any order; a load that fails has no commit.
- Input evidence: `pageWatchInput()` is put into every frame of a held tab that is in front, again for each
  document, and sends `AUTODOM_USER_INPUT` for trusted events (`userInput()`). AutoDOM's own input is known
  by when it is sent (`_sendInput()` → `ownInput()`); a tool that acts by page script counts from the moment
  it found its target (`_wfAct()` → `acted()`), so what the user does while it looks is theirs. A page can
  stop an event before the watcher gets it, or make a message up: the first is "not known", the second can
  only leave the page's own tab to the user.
- Hand-over, in a tab a client or its page opened (`isCreated`, so an `asIs` one too): `found()` → `giveToUser()` as soon as the page is noticed. From then
  on no call gets the tab and no release closes it; the mark (`users`) is stored until it is handed over. A
  session is told once (`TAB_NAVIGATED` with `theirs: true`). Clients without a session are not told. A lent
  tab (`pin_tab`) stays with the session, which is only told. A reload by the user is told, and the page
  stays the session's.
- While the user drives the tab, what they open is the session's. If the session ends meanwhile the tab
  stays open; that is stored with it (`mark()`: `takeover`, `opened`). `handedOver()` ends it.
- Every close asks `usersPage()` first: `closeOwned()` at a session's end, `closeManagedTab()` for
  `close_tab`, `close_popup` and a run's clean-up. `finish_session` names such tabs as `usersPages` or
  `takenOver`.
- A tab opened from a session's tab joins the session unless the user opened it: `onChild()`.
- Before an action, for sessions only: `run()` calls `check()` once the call has the tab's lane, right
  before the handler (`_runBridgeTool`); each `batch_actions` step does the same. Answers, each told once
  and with `stop: true`:

  | Code | When |
  |---|---|
  | `TAB_CLOSED` | the tab is gone. A lone `navigate {url}` or `open_new_tab` gets a new tab instead; in a script (`captureUndo` on the frame) it is a stop too |
  | `TAB_MOVED` | the user pinned it or took it out of the group; the session loses it, also between calls (`onTabUpdated`) |
  | `TAB_NAVIGATED` | something else opened a page (`from`, `to`). Also in place of a read's result, and after an action during which it happened |
  | `TAB_IN_USE`, `SESSION_UNKNOWN` | from tab isolation |

- Every address in a stop's text, `from` and `to` goes through `redactUrl` (`debug-capture.js`, `shown`). A
  masked one is not offered for going back.

  Only the session's own navigation settles a finding before it is told. `_actOnTarget` checks again before
  each try.
- A stop holds for every call the session had sent by the time it was answered, and for all later calls of
  the same script: `makeStops()`, asked in `_runBridgeToolCall`.
- A call that waits for a script in a page that has been left is answered (`whileOurs()`): Chrome never
  does.
- Workflow runs: `_checkRunTab` before each step, see [workflows-runs](../storage/workflows-runs.md).
- After a restart of the worker `expect(tabId, page)` sets the page the session was on; `pin_tab` uses it as
  well. `replaced()` follows a tab to its new id.

## Connected to

- **owns:** the expected page, the running tools and the last input of each held tab; in memory only.
- **owned-by:** the service worker (`_tabGuard`, `_tabStops`), which feeds it the browser's events.
- **joins:** [tab-isolation](../storage/tab-isolation.md) (holders, `giveToUser`, `mark`, the group a tab
  should be in); [tool-lanes](../bridge/tool-lanes.md) (asked inside the tab's lane);
  [sw-tool-handlers](sw-tool-handlers.md).
- **looks-like-but-is-not:** the approval check that a page is still the one the user was asked about
  (`pageChanged`, [confirmation-hold](../permissions/confirmation-hold.md)); [tab-size](tab-size.md), which
  protects the tab's size.

## If you change this

- **Hits:** a tool that opens a page, sends input or only reads belongs in the right set at the top of the
  file (`NAVIGATING`, `PRESSING`, `SENDING`, `READING`); new code that sends input goes through `_sendInput`
  or `_wfAct`, or the user gets the blame for it; new code that closes a tab goes through
  `closeManagedTab()`; both browsers, which send different events in a different order.
- **Tests:** `tests/tab-guard.test.mjs`, `tests/tab-isolation.test.mjs`, `tests/sw-sessions.test.mjs`; in a
  real browser `tests/e2e/sessions.mjs` (cases `user-*`, `opener`; `--browser firefox` runs them there).
- **Does not hit:** the server, tool schemas, approvals.

## Surfaces

| Surface | Role |
|---|---|
| MCP clients | get the codes above |
| user | keeps every page they open |

## See

- Source: `extension/background/tab-guard.js`
