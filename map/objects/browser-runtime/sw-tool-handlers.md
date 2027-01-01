---
type: object
cluster: browser-runtime
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
title: "Service worker TOOL_HANDLERS"
description: "Map of tool name → handler in the service worker; extended by media, workflow and scheduler modules"
entity: ../../../extension/background/service-worker.js
---

# Service worker TOOL_HANDLERS

`TOOL_HANDLERS` in `extension/background/service-worker.js`: the in-browser implementation of every tool,
called by the bridge, the chat agent, batches and schedules.

## Why this shape

One map is the only place a tool runs in the browser, so every caller (bridge, chat agent, schedules, Code
Mode via bridge) shares behaviour and gates. Helper modules stay pure and are loaded with `importScripts`
into the classic (non-module) MV3 worker; Firefox lists the same files in its manifest instead, plus its own
from `extension/firefox/` (`extension/background/service-worker.js`).

## Shape

- What differs between browsers is asked of `AutoDOMBrowser` ([browser-adapter](browser-adapter.md)), never
  of the user agent. A tool that needs a DevTools protocol command starts with `_withoutDevTools("<tool>",
  "<command>")`, which refuses only where that command is not answered
  ([firefox-protocol](firefox-protocol.md)). `emulate` checks one command per option, and the parts of an
  option (`_emulateParts`), before it applies any.
- `execute_code`, `evaluate_script` and `execute_async_script` end in `_codeResult`: where the page's policy
  blocks code and the browser has no way around it (`can.cspEval` false), the "not possible" error.
- The cookie tools and undo pass the tab's own store (incognito window, Firefox container) as `storeId`:
  `_cookieStore()`, from `AutoDOMBrowser.cookieStoreOf(tab)`. Without one `chrome.cookies` takes the normal
  windows' cookies, so a store that is not known is an error. `fetch_page_source` and its aliases run in the
  worker, whose requests carry the normal cookies: from an incognito tab they go without and say so, and
  `credentials:"include"` is refused. The check decides that (`_asFetched`) and the handler keeps to it, also
  when the tab has closed since; a tab that cannot be read, or a session whose incognito tab has closed,
  counts as incognito. `run_undo` leaves cookies of an incognito tab alone once that tab is gone.
- Module load order (adapter first, then flags, `media-tools` before `agent-tools`):
  `extension/background/service-worker.js`.
- `TOOL_HANDLERS = new Map([...])`, 105 literal entries. Added later: media handlers, workflow engine
  handlers, scheduler handlers.
- Bridge calls enter at `_onWsConn_TOOL_CALL` and reach `handleToolCall`; full hop list in
  [tool-call](../../processes/tool-call.md). `handleToolCall` applies a per-domain rate limit (off by
  default, `rateLimitConfig`), then looks up the handler; a missing one returns `Unknown tool`.
- Chat-agent entry: `executeAgentTool` — rate limit, takeover, ActionGate, then handler.
- Page work: `executeInTab(tabId, func, args, world)` via `chrome.scripting.executeScript`; target tab
  `getActiveTab(ctx)`.
- Where the browser refuses scripts because the page is still on its way (Firefox), nothing was done. So
  `_oncePageIsThere`, around the handler, waits and runs it again: with the cancel, the time and the tab
  guard of that very call, whoever made it. Only when the tab was blank or loading as the try began, a
  script for it was refused (`watchScripts`), and none began: a script that ran is never repeated, whatever
  it said. No script waits by itself. A script that the browser has accepted for a page still
  being parsed cannot be taken back: it runs once the page is parsed, even if its call was cancelled
  meanwhile, and dies with the page if that is replaced. The waits (`_waitInPage`) and
  workflow runs (`execLib`, which asks its run before it acts) retry on their own.
- A page function that still runs when its page is left gives `null`. Chromium does that by itself only for
  a page it throws away; one kept for back and forward would never answer, so `_orPageLeft` ends the call
  half a second after the next page has come.
- Chromium refuses an injection with an `undefined` argument: pass `null` for an optional one that was left
  out. The test harness refuses it too.
- A page function that throws: Chromium gives `null` and no word about it, Firefox the exception, or a
  rejection when that cannot be handed over. `_callHandler` turns a tool result of `null` into an error
  (`_NO_PAGE_ANSWER`). `_waitInPage` takes `null` for a navigation and goes on, so a page function of a wait
  returns `{ threw }`, which ends it. A tool that spreads a page result must check for `null` itself. To say
  what was thrown, catch it in the page (`_runIframeInteractInPage`).
- Observed actions (`OBSERVED_TOOLS`) report `page_changes` through `_observeAction`. For click, type_text,
  press_key, select_option and fill_form the page observer is armed inside the action's own injection
  (`_wfAct`, page entry `_pageWfObserveAct` `extension/background/workflow-engine.js`); other tools arm with
  a call of their own. `_settleAndCollect` (`extension/background/service-worker.js`) probes and collects in
  one injection once the DOM is quiet. The 50 ms quiet window (`OBSERVE_QUIET_MS`) is the floor of every
  observed action: `docs/action-bench.json`, `scripts/action-bench.mjs`.
- A window the browser blocked: `page_changes.popup_blocked: { url }` and a `hint`. No browser tells an
  extension, so `extension/background/blocked-popups.js` (`AutoDOMBlockedPopups.watch`) wraps `window.open`
  in the page's own world, in every frame, while an observed action runs, and takes it off afterwards.
  `null` from it means blocked; a page's own function in its place is left alone. A `target=_blank` link or
  form and `noopener` tell nothing: there a tab that has not come within a second (`_watchOpens`) means
  blocked. Each try is told at once, because the page may go on to another address. When a dialog interrupts
  the action the watch goes on (`_opensAfterDialog`), and the reply to `handle_dialog` has the result. When
  the dialog goes in another way, the watch ends. A tab has one watch at a time: a new one ends the last
  first. `observe:false` and steps of a workflow run are not watched.
- `wait_for_new_tab` and `wait_for_popup` answer `DIALOG_OPEN` when a dialog is open or opens meanwhile, and
  leave the target alone when the client chose another tab while they waited.
- `wait_for_network_idle` waits for the requests a tab has open. `extension/background/request-watch.js`
  (`AutoDOMRequests`) follows them with `webRequest` from the moment a tab becomes AutoDOM's (`onTabTaken`)
  or is first used, because a page tells only about finished ones; it stops when the tab is closed or given
  back. Event streams, video and audio, WebSockets, and requests open for longer than 5 s (or half the
  `timeout`, if more) count as connections that never end: not waited for, and named in `note`. With a short
  `timeout` also a GET by script with no answer for 3/4 of it (at least 2 s), as in long polling. At most 20
  tabs are watched, never fewer than are waited for; a tab nobody watches is not called idle. Not seen:
  requests of a page's service worker, and those that began before the watch.
- Native dialogs: `_armDialogWatch` enables Page events on AutoDOM's own tabs (`dialogWatch`) before an
  observed action and before `navigate`; a dialog then ends the action (`interrupted: "dialog"`) and other
  tools answer `DIALOG_OPEN`. Arming waits for a page that is loading or busy, up to a second before the
  call's own limit; only then is the page called `PAGE_BLOCKED`. Chromium answers a dialog only through the
  session that was listening when it opened, and holds back `Page.enable` until it is answered. So
  `toolHandleDialog` enables nothing, and `detachDebuggerSafe` ends no session while a dialog is open.
  Ending one also forgets its holds and its watch, so the next action watches again. For a dialog only the
  user can answer (Firefox) the hint says so and why. `navigate` to an address and its reload name a dialog
  too, as soon as it opens: the page asks before it is left, or the next one opens one while it loads. When
  two frames of a tab ask at the same time, Chromium closes the first with Cancel and lets no program answer
  the second (`_crowdedOut`): every tool then says that only the user can.
- A tab has one debugger session for all tools; who needs it is in `_debuggerHolds`. A capture that is
  stopped (`detachDebuggerSafe` with `force`) takes the session, and the debugging bar, off the tab only
  when no emulation, size, rule, trace or drag needs it. `get_console_logs {stop}` during a HAR recording
  leaves the capture to `har_stop`. On a tab of the user's, watching for dialogs only shares a session and
  holds none. An end that an open dialog held up is made up for when the dialog has gone (`_detachDue`).
- The first capture on a page (`get_console_logs`, `get_network_requests`, `har_start`) answers
  `PAGE_BLOCKED` when a dialog nobody watched for blocks it (`_orSilent`). A page busy with a script answers
  `Performance.getMetrics` all the same and is waited for, so 5 s of silence are enough; in a session that
  has just begun nothing tells the two apart, and the limit is Chromium's own 15 s.
- Back and forward (`navigate`, `browser_navigate_back`, `run_undo` with navigation) go through
  `_stepHistory`, never `tabs.goBack`, which skips pages no user has used. It uses the debugger session a
  tab already has (`Page.navigateToHistoryEntry`), else the page's own history, and opens no session: that
  would show the debugging bar. A page is first asked something harmless, and only when that fails is
  `tabs.goBack` left; after an order to step no second way is tried. Success needs proof that the step
  happened: `webNavigation` marks it (`forward_back`), or the session's history shows it. A page that went
  somewhere by itself is an error; one that is still loading or failed gets a `note`, without `success`
  unless a session knows it is the right one. Where only "ok" is looked at (batches, the chat agent, the
  step trail) that is not ok: `_whyNotOk`. Nor is a batch with a failed step, whose reply is `ok: false`
  without `error`; the server has both rules in `server/unknown-navigation.js`.
- Every caller runs a handler through `_runToolHandler`, which takes what the page's password fields hold
  out of the result (`_withoutSecrets`, `extension/background/secret-fields.js`: secret by type,
  autocomplete or name; all frames and open shadow roots). Only a string equal to such a value and
  `value="..."` attributes change, never page text. A result that cannot hold a field's value costs no look
  at the page (`mayHoldValue`).
- A selector or text target that is not on the page yet is retried on the worker's clock for
  `params.timeout` ms (default `ACT_AUTOWAIT_MS`; 0 fails at once) in `_actOnTarget`; a miss carries `hint`
  and `waited_ms`.
- `fill_form` has one rule for every kind of field, in the page, in frames and in shadow roots: the page
  library's `setStepOf` (`extension/background/workflow-engine.js`) turns the action "set" into check,
  select or fill. It names what a field accepts, never the value that was given. A field that is disabled or
  read-only is waited for (`timeout`, else 1 s) and named only then; of several matches the one that can be
  set is meant. A transparent box or radio with a size, without a label that shows, counts only when no
  field that shows matches, ready or not (`isClearBox` in the library and in `pageScan`, whose rows say
  `faint`). A box is read again for up to 1.5 s, because a page may put it back or confirm it later
  (`settled`); one that does not say whether it is ticked is "not known". What the fields of a call share is
  in `_beginFill`: at most half of the call's own time for all waiting together, and the documents that were
  there when it began. In a tab that is still loading it is the page in which the first field is found:
  until then a page that gives way to another is only "not there yet" (`arriving`), unless something may
  have run in it. After that, a page or frame that is left meanwhile gets nothing more, nor does the one
  that comes instead (a password could reach another site); a cancelled call stops too. The reply names
  every field as filled, not filled and why, or not known. Frames and roots go through `_fillFieldsInRoot`,
  which waits on the worker's clock and keeps the order of the fields; only custom elements are set in the
  page's own world, which alone sees their value. The reply has `success: true` also when a field failed;
  where only "ok" is looked at that is not ok (`_whyNotOk`, `failedField` in
  `server/unknown-navigation.js`).
- `handle_dialog` answers only a dialog the agent was told about (`_namedDialogs`, kept until the tab
  closes; a restart of the worker loses it, and the tab then counts as new). If another one is open it names
  that one and answers nothing: "no longer open" when the named one went away unanswered, "not been reported
  yet" after an answered one or one that the agent never heard of (`_nameNextDialog`). Only in a tab where
  none was ever named is one answered without that. A dialog counts as named where a reply with it leaves
  for the agent (`_nameDialogs`): when a bridge call is answered and was not cancelled, and in
  `runAgentLoop` when the model has answered a request that shows it. `TOOL_CANCEL` for a finished call
  takes it back (`_takeBackReply`). For the server's notes, `DIALOG_OPENED` and `DIALOG_CLOSED` report the
  dialogs in a client's tab by a key (`_tellOpened`, `_dialogClosed`), and a `TOOL_RESULT` that names one
  says which and whether it is open (`dialogState`). `toldDialogs` in a `TOOL_CALL` are those that only a
  note has named to the agent. The steps of the worker's own `batch_actions` may answer what an earlier step
  has named, and the calls of one model turn (or the steps of one vision plan) what an earlier one opened
  (`_dialogOfThisTurn`). Chromium's protocol has no ID for a dialog, so one that is replaced in the
  milliseconds after the check cannot be told apart. Firefox holds several dialogs at once and binds the
  answer to an ID instead.
- `snapshotAfter: true` (sent by the server for an action's `snapshot` parameter) makes `_withSnapshotAfter`
  attach the interactive snapshot as `result.__snapshot`.
- The action cursor is drawn in the background (`_consumeActionPointer`); it never delays the action's
  result.
- `drag_and_drop` without a real pointer (Firefox, no debugger, a frame of another site, a hidden page that
  held one back): `auto` sends HTML5 drag events (`_pageDragHtml5`) for a source the browser can drag
  natively, and pointer and mouse events (`_pageDragSynth`) for any other, also in a list that only looks
  sortable, and for a link or picture whose `dragstart` the page cancels. `effect` never counts events
  AutoDOM or the browser sent, nor that the page allowed a drop, on any path: the source must have moved or
  left, the drop target have changed (`look` in `_pageDragArm`: elements and text without numbers, compared
  before the press, as the drag gets there, right before the drop and after it; it stays in the page), or
  the page scrolled. A native slider counts by its value. `_noDragEffectHint` says why nothing was seen. A
  cancelled call sends no drop (`_throwIfCancelled` between the steps). For the length of a synthetic mouse
  drag `_pageCaptureStandIn` stands in for `setPointerCapture`, `releasePointerCapture` and
  `hasPointerCapture` in the page's own world, for AutoDOM's pointer id only: the browser refuses to capture
  a pointer it does not know, and many sliders stop on that error. It is taken out at the end, by the next
  drag in that tab (`_captureKeys`), or by itself 10 s after the last event; what the page put there
  meanwhile stays.
- `hover` bounds each CDP command (`HOVER_CMD_TIMEOUT_MS`) and falls back to synthetic events when a move
  stalls (`toolHover`). Chromium holds real input back for seconds in a hidden page, also in the tab in
  front of a minimised window, unless the page is told that it has focus: `hover`, `drag_and_drop` and
  `click_at_coordinates` do that for the length of the call through `_withPageFocus` (`makeFocusEmulation`,
  `extension/background/pointer-input.js`).
- The policy check hands the tab it read to the rate limit (`ctx._preTab`), and a page loaded in AutoDOM's
  own tab group gets the page library at once (`tabs.onUpdated` listener above `_contextHighlights`). Time
  spent settling and waiting on the step barrier is counted in `_swCostTotals` and shown by
  `autodom_diagnostics`.
- `start_recording` keeps one recording per session (`sessionRecordings`); the key null is the user's, which
  takes everything. A session's takes its own calls and tabs (`_recordingsOfTab`).
- `list_downloads` and `wait_for_download` return a session's own downloads and count the rest
  (`otherDownloads`). A download names no tab, so the requests being answered are matched to it by address
  (`_ownerOfNewDownload`; Firefox reports the request after the download, so it waits a moment for one); a
  `blob:` file, which has no request, goes to the session when nobody else, the user included, has a page of
  its origin. Two that ask for one address at once: nobody's. Test `tests/e2e/sessions.mjs --case
  downloads`.
- `_bridgeDiagnostics` lists the caller's pin, tabs, calls and lanes, and counts other sessions.

## Connected to

- **owns:** tool implementations, rate-limit state, takeover set.
- **owned-by:** the extension service worker.
- **joins:** [tool-registry](../tools/tool-registry.md) (server side of each tool);
  [action-gate](../permissions/action-gate.md); [tool-lanes](../bridge/tool-lanes.md);
  [tab-isolation](../storage/tab-isolation.md); [agent-tools](agent-tools.md);
  [step-trail](../storage/step-trail.md) (`_withStepCapture`).
- **looks-like-but-is-not:** `TOOL_TIERS` on the server (a risk table, not handlers).

## If you change this

- **Hits:** a result key that holds page text → `PLAIN` in `secret-fields.js`; new tool → server `addTool`,
  both tier tables, maybe [agent-tools](agent-tools.md) catalog; handler result shape → server ATK filters
  and agents; SW harness tests `tests/helpers/sw-harness.mjs`, `tests/sw-*.test.mjs`,
  `tests/secret-fields.test.mjs`.
- **Does not hit:** bridge election, lockfile.

## Surfaces

| Surface | Role |
|---|---|
| bridge (IDE agents) | `TOOL_CALL` frames |
| chat agent, schedules, batches | direct calls |

## See

- Source: `extension/background/service-worker.js`, `extension/background/blocked-popups.js`,
  `extension/background/request-watch.js`
