---
type: object
cluster: browser-runtime
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
title: "Service worker TOOL_HANDLERS"
description: "Map of tool name → handler in the 19k-line service worker; extended by media, workflow and scheduler modules"
entity: ../../../extension/background/service-worker.js
---

# Service worker TOOL_HANDLERS

`TOOL_HANDLERS` in `extension/background/service-worker.js`: the in-browser implementation of
every tool, called by the bridge, the chat agent, batches and schedules.

## Why this shape

One map is the only place a tool runs in the browser, so every caller (bridge, chat agent,
schedules, Code Mode via bridge) shares behaviour and gates. Helper modules stay pure and are
loaded with `importScripts` into the classic (non-module) MV3 worker; Firefox lists the same files
in its manifest instead, plus its own from `extension/firefox/` (`extension/background/service-worker.js`).

## Shape

- What differs between browsers is asked of `AutoDOMBrowser` ([browser-adapter](browser-adapter.md)),
  never of the user agent. A tool that needs a DevTools protocol command starts with
  `_withoutDevTools("<tool>", "<command>")`, which refuses only where that command is not answered
  ([firefox-protocol](firefox-protocol.md)). `emulate` checks one command per option before it applies
  any.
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
- Observed actions (`OBSERVED_TOOLS`) report `page_changes` through `_observeAction`. For click,
  type_text, press_key, select_option and fill_form the page observer is armed inside the action's own
  injection (`_wfAct`, page entry `_pageWfObserveAct` `extension/background/workflow-engine.js`); other
  tools arm with a call of their own. `_settleAndCollect` (`extension/background/service-worker.js`)
  probes and collects in one injection once the DOM is quiet. The 50 ms quiet window
  (`OBSERVE_QUIET_MS`) is the floor of every observed action: `docs/action-bench.json`,
  `scripts/action-bench.mjs`.
- Native dialogs: `_armDialogWatch` enables Page events on AutoDOM's own tabs (`dialogWatch`) before an
  observed action and before `navigate`; a dialog then ends the action (`interrupted: "dialog"`) and
  other tools answer `DIALOG_OPEN`. Arming waits for a page that is loading or busy, up to a second
  before the call's own limit; only then is the page called `PAGE_BLOCKED`. Chromium answers a dialog
  only through the session that was listening when it opened, and holds back `Page.enable` until it is
  answered. So `toolHandleDialog` enables nothing, and `detachDebuggerSafe` ends no session while a
  dialog is open. Ending one also forgets its holds and its watch, so the next action watches again. For
  a dialog only the user can answer (Firefox) the hint says so and why.
- Every caller runs a handler through `_runToolHandler`, which takes what the page's password fields
  hold out of the result (`_withoutSecrets`, `extension/background/secret-fields.js`: secret by type,
  autocomplete or name; all frames and open shadow roots). Only a string equal to such a value and
  `value="..."` attributes change, never page text. A result that cannot hold a field's value costs no
  look at the page (`mayHoldValue`).
- A selector or text target that is not on the page yet is retried on the worker's clock for
  `params.timeout` ms (default `ACT_AUTOWAIT_MS`; 0 fails at once) in `_actOnTarget`; a miss carries
  `hint` and `waited_ms`.
- `snapshotAfter: true` (sent by the server for an action's `snapshot` parameter) makes
  `_withSnapshotAfter` attach the interactive snapshot as `result.__snapshot`.
- The action cursor is drawn in the background (`_consumeActionPointer`); it never delays the action's result.
- `hover` bounds each CDP command (`HOVER_CMD_TIMEOUT_MS`), emulates focus on a tab that is not the
  visible one, and falls back to synthetic events when a move stalls (`toolHover`).
- The policy check hands the tab it read to the rate limit (`ctx._preTab`), and a page loaded in
  AutoDOM's own tab group gets the page library at once (`tabs.onUpdated` listener above
  `_contextHighlights`). Time spent settling and waiting on the step barrier is counted in
  `_swCostTotals` and shown by `autodom_diagnostics`.
- `start_recording` keeps one recording per session (`sessionRecordings`); the key null is the user's,
  which takes everything. A session's takes its own calls and tabs (`_recordingsOfTab`).
- `list_downloads` and `wait_for_download` return a session's own downloads and count the rest
  (`otherDownloads`). A download names no tab, so the requests being answered are matched to it by
  address (`_ownerOfNewDownload`; Firefox reports the request after the download, so it waits a
  moment for one); a `blob:` file, which has no request, goes to the session when nobody
  else, the user included, has a page of its origin. Two that ask for one address at once: nobody's.
  Test `tests/e2e/sessions.mjs --case downloads`.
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

- **Hits:** a result key that holds page text → `PLAIN` in `secret-fields.js`; new tool → server
  `addTool`, both tier tables, maybe [agent-tools](agent-tools.md) catalog; handler result shape →
  server ATK filters and agents; SW harness tests `tests/helpers/sw-harness.mjs`, `tests/sw-*.test.mjs`,
  `tests/secret-fields.test.mjs`.
- **Does not hit:** bridge election, lockfile.

## Surfaces

| Surface | Role |
|---|---|
| bridge (IDE agents) | `TOOL_CALL` frames |
| chat agent, schedules, batches | direct calls |

## See

- Source: `extension/background/service-worker.js`
