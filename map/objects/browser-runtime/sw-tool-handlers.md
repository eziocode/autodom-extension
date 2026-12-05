---
type: object
cluster: browser-runtime
universe: live
status: verified
verified: 2026-12-05 @ cc7daaf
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
- `TOOL_HANDLERS = new Map([...])`, 105 literal entries: `:6750-6899`. Added later:
  media handlers (`:6915`, `:6921`), workflow engine handlers (`:6967`), scheduler handlers
  (`:7167`).
- Bridge calls enter at `_onWsConn_TOOL_CALL` (`:4438`) and reach `handleToolCall` (`:7270`);
  full hop list in [tool-call](../../processes/tool-call.md). `handleToolCall` applies a
  per-domain rate limit (off by default, `rateLimitConfig` `:3333`), then looks up the handler;
  a missing one returns `Unknown tool` (`:7341-7342`).
- Chat-agent entry: `executeAgentTool` (`:1430`) — rate limit, takeover, ActionGate, then handler.
- Page work: `executeInTab(tabId, func, args, world)` via `chrome.scripting.executeScript`
  (`:8297`); target tab `getActiveTab(ctx)` (`:7984`).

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

- Source: `extension/background/service-worker.js:6750`
