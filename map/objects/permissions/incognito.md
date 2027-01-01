---
type: object
cluster: permissions
universe: live
status: verified
verified: 2026-12-31 @ feat/incognito
title: "Incognito windows"
description: "Which kind of window a session works in, and the one check on each side before anything about it is written"
entity: ../../../extension/background/tab-isolation.js
---

# Incognito windows

A session works in normal or in incognito (Firefox: private) windows. What is about an incognito tab stays in
memory, in the extension and in the server.

## Why this shape

Everything that opens a tab goes through one function, and everything that writes asks one function per side, so a
new tool or a new storage key has one place to go to. The browser's answers are not trusted: Chromium's
`windows.create({incognito:true})` opens a window and answers `null` when access is off, and Firefox's
`tabs.move` between the two kinds does nothing without a word. So access is asked before, and the tab is
looked at after.

## Shape

- **Mode:** `chooseMode(clientId, {incognito, reason})`: once per session, from the call, else from the window
  the user was in when the session started (`frontIsPrivate`, `lastWindow`: never one AutoDOM made itself).
  Also for clients without a session id, isolation off and the chat (`_modeClient`, `beginWork`; one answer is one
  work, in `works`, never stored; `endWork`, `CLIENT_WORK_OVER`). A scheduled script
  comes with `unattended` and is normal unless it asks. A session restored without a mode is normal; one from
  an older build with `isPrivate` is private.
  A change needs a reason. `adoptTab` sets it to the kind of the tab. Errors `INCOGNITO_OFF`, `_REASON`,
  `_FAILED`, `_LOST`; `_codedErrorResult` passes them on with `stop`.
- **Opening:** `openTab(url, {incognito, clientId})`, one after the other. The window of the session's group,
  of its own tab, the last of that kind, or a new one, which closes with its last tab
  (`made`, `mayClose`). `ofKind` closes a tab that landed in the wrong kind. One group per kind (`groupId`,
  `privateGroupId`).
- **Default:** only what is known to be normal is written; a session known to be normal keeps all it kept
  before there was incognito support (`tests/e2e/kept.mjs` compares two versions). Not known yet: held back in memory and written once it is known
  (`_unsavedRuns`, `onNormal`; in the extension `onKnown`). It never deletes a file. Unknown tab, session without a mode while the user was in
  incognito, reader from before a restart (`blindReaders`): no.
- **Extension, before a write:** `mayStore({tabId, clientId, data})`, for what a call asks to be saved `_mayKeep(ctx)`
  (workflows, schedules, shortcuts). Asked by all that write a tab or session
  to `chrome.storage`: sessions, sizes, Firefox emulation, takeover, sticky tabs, downloads, playback, approvals,
  workflow drafts, runs and undo (`unsavedUndo` keeps it in memory), step numbers, the activity log.
  ActionGate gets `incognito` and notes the tool only. The side panel: `_keepNothing`.
- **Lists:** `_showTabs()` in the service worker, for every list of tabs, windows and downloads. The entries get
  `incognito: true`, and `shows()` remembers address and title for `mayStore`.
- **To the server:** `_markPrivate()` puts `__private` on a reply: `true` (the tab or session is one), `"seen"`
  (marked entries are in it), `false` or `"now"` (known to be normal, for the session or this call), `"unknown"`, or
  the numbers of private tabs that the call named. `incognito.take()` takes it off, first thing in `callExtensionTool`.
- **Server, before a write:** `_mayWrite()`, `_maySave()` (asks the browser first) over `server/incognito.js`: audit, tool-error log, run records and
  scripts, site memory, step frames, HAR, trace, PDF, exports. Raw message logs end (`showsIncognito`).
- After a restart of the extension `hydrate()` knows only the ids; `explainEnd()` says why the session is over. The
  server gets that with `SESSIONS` (`over`, `why`, `boot`) and answers the calls that still ran, if `boot` says that
  it is another start of the extension, never a `finish_session` (`_handleSessions`).

## Connected to

- **owns:** the decision and the two checks.
- **owned-by:** [tab-isolation](../storage/tab-isolation.md).
- **joins:** [browser-adapter](../browser-runtime/browser-adapter.md) (`cookieStoreOf`, `incognitoSetting`);
  [audit-log](../storage/audit-log.md); [scripts-coderuns](../storage/scripts-coderuns.md);
  [workflows-runs](../storage/workflows-runs.md); [step-trail](../storage/step-trail.md).
- **looks-like-but-is-not:** `isPrivateName` in `server/file-access.js`: hidden files and keys.

## If you change this

- **Hits:** a new `chrome.storage` key or a new file of the server: ask `mayStore` / `_mayWrite` first. A new list
  of tabs: `_showTabs`. A new way to open a tab: `openTab`. Then run `tests/e2e/run.mjs --incognito`, which runs
  every case in a private window and looks for the page's address in storage and files, and
  `tests/e2e/incognito.mjs --probe scenarios,works,marker,held`: the last two record every write while it happens, and
  `--plant <name>` shows that they notice a leak.
- **Does not hit:** tiers and approvals: the same in both kinds of window.
- **Outside the tree:** the user's browser setting; `"incognito": "spanning"` in the manifest.

## Surfaces

| Surface | Role |
|---|---|
| IDE agent | `incognito`, `incognitoReason` on four tools; reads the marks |
| user | allows it in the browser |
| service worker, server | decide and check |

## See

- [SECURITY.md](../../../SECURITY.md), [docs/SESSIONS.md](../../../docs/SESSIONS.md)
