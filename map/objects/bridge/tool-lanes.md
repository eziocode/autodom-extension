---
type: object
cluster: bridge
universe: live
status: verified
verified: 2026-12-31 @ 5d57750
title: "Tool lanes"
description: "Who waits for whom: extension lanes per session, tab and browser focus, and server per-client round-robin lanes"
entity: ../../../extension/background/tool-lanes.js
---

# Tool lanes

Two different things share the name. Extension `AutoDOMToolLanes` (`extension/background/tool-lanes.js`): a
FIFO per tab, and by the same code one per session and one for the browser's focus. Server "per-client
lanes" (`_scheduleOnLane` in `server/index.js`): one FIFO per attached worker, served round-robin.

## Why this shape

Calls of different sessions should run in parallel; calls on one tab, and all calls of one session, must
stay ordered. On the broker, one client firing a burst must not starve another. A watchdog force-releases a
stuck holder so one hung handler cannot block a tab forever.

## Shape

- Extension: `makeLanes` (`extension/background/tool-lanes.js`): keys (`tab:12`, `win:3`, `recorder`) are
  FIFO mutexes taken in sorted order; shared/exclusive gate; `heldLanes` lets nested `batch_actions` steps
  skip their own keys; `CANCELLED` / `LANE_BUSY`; watchdog grace 5 s.
- SW instances `_ToolLanes` (per tab), `_admissionLanes` (per client) and `_focusLanes` (one for the
  browser): `extension/background/service-worker.js`, with the order a call takes them in; kill switch
  `chrome.storage.local["autodom.features"].toolLanes === false`.
- `wait_for_new_tab` and `wait_for_popup` take no lane and give up the admission: the click they wait for
  comes while they run.
- A call takes its place in the admission queue as it arrives, before anything is awaited, and enters its
  session (`_enterSession`) inside it: calls sent together run in that order, the first ones too.
- Admission (`_inClientOrder`): a session's call holds it until it ends, so its calls run in order on all
  its tabs. `_LANE_FREE_TOOLS` (`handle_dialog`, `run_cancel`, lists…) pass by it, because the running call
  may be stuck. A client without a session (`mcp_…`) lets the next call in once its tab is known, except for
  calls that move its pin.
- Focus (`_withBrowserFocus`): whoever brings a tab forward (a screenshot Chrome cannot take of a hidden
  tab, `switch_tab {focus:true}`) does it alone, and the tab that was in front comes back, unless the agent
  asked to show its tab.
- Pictures: `_tabSize.capture` takes one per tab at a time ([tab-size](../browser-runtime/tab-size.md)). Its
  turn comes after the tab's lane and is over before a later one is asked for: only when that picture failed
  does the call wait for the capture chain (`_withWindowCapture`), then for focus. Fixed order: admission →
  stored sessions → tab lane (inside it the [tab guard](../browser-runtime/tab-guard.md)) → the tab's
  picture → capture chain → focus.
- Server: `_lanes` per `clientId`, global in-flight cap `max(2, min(8, cpus))`, halved under load, override
  `AUTODOM_MAX_INFLIGHT`: `server/index.js`; also for proxied calls.

## Connected to

- **owns:** call ordering.
- **owned-by:** SW (extension lanes); primary/broker (server lanes).
- **joins:** [bridge-roles](bridge-roles.md); [tab-isolation](../storage/tab-isolation.md) (exclusive gate
  only in non-isolated mode); [tab-size](../browser-runtime/tab-size.md) (pictures);
  [feature-flags](../storage/feature-flags.md).
- **looks-like-but-is-not:** each other. Server lanes are fairness between clients; extension lanes are
  mutual exclusion per tab. Nor `server/call-order.js`: it only keeps a client's calls in the order they
  came when an upload has to be checked before it leaves ([tool-call](../../processes/tool-call.md)).

## If you change this

- **Hits:** concurrency of every bridge, agent and chat call; `batch_actions` nesting; tests
  `tests/tool-lanes.test.mjs`, `tests/sw-tool-lanes.test.mjs`, `tests/sw-sessions.test.mjs`,
  `server/test/test-concurrency.cjs`.
- **Does not hit:** tool tiers, approvals, or what a handler does.

## Surfaces

| Surface | Role |
|---|---|
| all tool callers | wait in lanes |
| `autodom_diagnostics` | reads lane snapshot |

## See

- Source: `extension/background/tool-lanes.js`
