---
type: object
cluster: bridge
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
title: "Tool lanes"
description: "Two schedulers: extension per-tab FIFO lanes, and server per-client round-robin lanes"
entity: ../../../extension/background/tool-lanes.js
---

# Tool lanes

Two different things share the name. Extension `AutoDOMToolLanes`
(`extension/background/tool-lanes.js`): one FIFO per tab. Server "per-client lanes"
(`_scheduleOnLane` in `server/index.js`): one FIFO per attached worker, served round-robin.

## Why this shape

Calls on different tabs should run in parallel; calls on one tab must stay ordered. On the
broker, one client firing a burst must not starve another. A watchdog force-releases a stuck
holder so one hung handler cannot block a tab forever.

## Shape

- Extension: `makeLanes` (`extension/background/tool-lanes.js:48`): keys (`tab:12`, `win:3`,
  `recorder`) are FIFO mutexes taken in sorted order; shared/exclusive gate; `heldLanes` lets
  nested `batch_actions` steps skip their own keys; `CANCELLED` / `LANE_BUSY`; watchdog grace
  5 s. Header `:1-31`; export `:302`.
- SW instances `_ToolLanes` (per tab) and `_admissionLanes` (per client pin/tab creation):
  `extension/background/service-worker.js:4539-4542`; kill switch
  `chrome.storage.local["autodom.features"].toolLanes === false` (`:4523-4524`).
- `wait_for_new_tab` and `wait_for_popup` take no lane and give up the admission: the click they wait
  for comes while they run.
- Server: `_lanes` per `clientId`, global in-flight cap `max(2, min(8, cpus))`, halved under
  load, override `AUTODOM_MAX_INFLIGHT`: `server/index.js:4200-4231`; used for proxied calls at
  `:4261`.

## Connected to

- **owns:** call ordering.
- **owned-by:** SW (extension lanes); primary/broker (server lanes).
- **joins:** [bridge-roles](bridge-roles.md); [tab-isolation](../storage/tab-isolation.md)
  (exclusive gate only in non-isolated mode); [feature-flags](../storage/feature-flags.md).
- **looks-like-but-is-not:** each other. Server lanes are fairness between clients; extension
  lanes are mutual exclusion per tab. Nor `server/call-order.js`: it only keeps a client's calls in the
  order they came when an upload has to be checked before it leaves
  ([tool-call](../../processes/tool-call.md)).

## If you change this

- **Hits:** concurrency of every bridge, agent and chat call; `batch_actions` nesting;
  tests `tests/tool-lanes.test.mjs`, `tests/sw-tool-lanes.test.mjs`,
  `server/test/test-concurrency.cjs`.
- **Does not hit:** tool tiers, approvals, or what a handler does.

## Surfaces

| Surface | Role |
|---|---|
| all tool callers | wait in lanes |
| `autodom_diagnostics` | reads lane snapshot |

## See

- Source: `extension/background/tool-lanes.js:48`
