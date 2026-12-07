---
type: object
cluster: browser-runtime
universe: live
status: verified
verified: 2026-12-05 @ 97d8275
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
in its manifest instead (`extension/background/service-worker.js:10-12`).

## Shape

- Module load order (flags first, `media-tools` before `agent-tools`):
  `extension/background/service-worker.js:13-60`.
- `TOOL_HANDLERS = new Map([...])`, 105 literal entries: `:6765-6914`. Added later:
  media handlers (`:6930`, `:6936`), workflow engine handlers (`:6982`), scheduler handlers
  (`:7182`).
- Bridge calls enter at `_onWsConn_TOOL_CALL` (`:4453`) and reach `handleToolCall` (`:7285`);
  full hop list in [tool-call](../../processes/tool-call.md). `handleToolCall` applies a
  per-domain rate limit (off by default, `rateLimitConfig` `:3346`), then looks up the handler;
  a missing one returns `Unknown tool` (`:7361-7362`).
- Chat-agent entry: `executeAgentTool` (`:1443`) — rate limit, takeover, ActionGate, then handler.
- Page work: `executeInTab(tabId, func, args, world)` via `chrome.scripting.executeScript`
  (`:8382`); target tab `getActiveTab(ctx)` (`:8058`).
- Observed actions (`OBSERVED_TOOLS` `:7509`) report `page_changes` through `_observeAction`
  (`:7917`). For click, type_text, press_key, select_option and fill_form the page observer is
  armed inside the action's own injection (`_wfAct` `:7973`, page entry `_pageWfObserveAct`
  `extension/background/workflow-engine.js:1370`); other tools arm with a call of their own.
  `_settleAndCollect` (`extension/background/service-worker.js:7994`) probes and collects in one
  injection once the DOM is quiet. The 50 ms quiet window (`OBSERVE_QUIET_MS`) is the floor of
  every observed action: `docs/action-bench.json`, `scripts/action-bench.mjs`.
- A selector or text target that is not on the page yet is retried on the worker's clock for
  `params.timeout` ms (default `ACT_AUTOWAIT_MS`, `:8705`; 0 fails at once) in `_actOnTarget`
  (`:8707`); a miss carries `hint` and `waited_ms`.
- `snapshotAfter: true` (sent by the server for an action's `snapshot` parameter) makes
  `_withSnapshotAfter` (`:7534`) attach the interactive snapshot as `result.__snapshot`.
- The action cursor is drawn in the background (`_consumeActionPointer` `:8323`); it never
  delays the action's result.
- `hover` bounds each CDP command (`HOVER_CMD_TIMEOUT_MS` `:10107`), emulates focus on a tab
  that is not the visible one, and falls back to synthetic events when a move stalls
  (`toolHover` `:10108`).
- The policy check hands the tab it read to the rate limit (`ctx._preTab`, `:13328`), and a
  page loaded in AutoDOM's own tab group gets the page library at once (`tabs.onUpdated`
  listener above `_contextHighlights`). Time spent settling and waiting on the step barrier is
  counted in `_swCostTotals` (`:4151`) and shown by `autodom_diagnostics`.

## Connected to

- **owns:** tool implementations, rate-limit state, takeover set.
- **owned-by:** the extension service worker.
- **joins:** [tool-registry](../tools/tool-registry.md) (server side of each tool);
  [action-gate](../permissions/action-gate.md); [tool-lanes](../bridge/tool-lanes.md);
  [tab-isolation](../storage/tab-isolation.md); [agent-tools](agent-tools.md);
  [step-trail](../storage/step-trail.md) (`_withStepCapture`).
- **looks-like-but-is-not:** `TOOL_TIERS` on the server (a risk table, not handlers).

## If you change this

- **Hits:** new tool → server `addTool`, both tier tables, maybe [agent-tools](agent-tools.md)
  catalog; handler result shape → server ATK filters and agents; SW harness tests
  `tests/helpers/sw-harness.mjs`, `tests/sw-*.test.mjs`.
- **Does not hit:** bridge election, lockfile.

## Surfaces

| Surface | Role |
|---|---|
| bridge (IDE agents) | `TOOL_CALL` frames |
| chat agent, schedules, batches | direct calls |

## See

- Source: `extension/background/service-worker.js:6765`
