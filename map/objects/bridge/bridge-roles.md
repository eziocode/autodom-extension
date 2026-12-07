---
type: object
cluster: bridge
universe: live
status: verified
verified: 2026-12-05 @ 97d8275
title: "Bridge roles"
description: "One server/index.js binary; per process a role: broker (owns port), worker/proxy, legacy primary, degraded"
entity: ../../../server/index.js
---

# Bridge roles

"The bridge" is `server/index.js`. Each process holds one role in `bridgeRole`
(`bootstrapping` / `primary` / `proxy` / `degraded`); "broker" is a `--bridge-only` primary and
"worker" is an MCP client's stdio process running as a proxy to it.

## Why this shape

Several MCP clients (IDEs, CLIs) share one browser. If the first client's stdio process owned
the WebSocket port, quitting that client would drop every other client's tools. Broker mode
(default) puts the port in a detached process no client owns; every stdio process is a worker
that relays over the proxy protocol. Role is elected after stdio is serving, so a slow election
never delays MCP `initialize`.

## Shape

- `BRIDGE_ROLE` + `setBridgeRole`; `isPrimaryServer` is a derived mirror, never assigned
  directly: `server/index.js:2021-2042`.
- `BRIDGE_ONLY` = `--bridge-only` (`:338`); `BROKER_MODE` = not bridge-only and
  `AUTODOM_BROKER !== "0"` (`:2527`). `AUTODOM_BROKER=0` = legacy "first stdio is primary".
- Election: `establishBridgeRole`, up to `MAX_ELECTION_ROUNDS = 3` (`:2413`): `tryAcquireBridge`
  (`ensureBroker`, else in-process primary) → proxy connect → else `degraded`:
  `server/index.js:2559-2608`. Entry `bootstrapBridge` (`:2687`).
- Spawning the broker once under races: `ensureBroker` with an exclusive `.spawn` lock in tmpdir,
  `server/broker-spawn.js:92`, `:26`.
- Worker dormancy: idle `AUTODOM_WORKER_IDLE_MS` (5 min) → `CLIENT_IDLE`, close link; next call
  reattaches: `server/index.js:2529-2557`.
- Broker exit: no workers and no extension for 2 min, or no workers for 10 min:
  `server/index.js:1278-1312`.
- `SIGUSR2` re-runs the election (sent by the native host): `server/index.js:405-416`.

## Connected to

- **owns:** the WebSocket listener (primary/broker only), `proxyPeers` (`:1276`).
- **owned-by:** whichever MCP client or native host started the process.
- **joins:** [lockfile](lockfile.md) (how workers find the broker and its token);
  [ws-auth](../permissions/ws-auth.md); [tool-lanes](tool-lanes.md) (broker schedules workers
  fairly); [self-restart](self-restart.md); [reaper](reaper.md).
- **looks-like-but-is-not:** legacy proxy mode (`AUTODOM_BROKER=0`), where the first stdio
  process owns the port; broker mode is the default (`README.md:51-56`).

## If you change this

- **Hits:** proxy protocol frames (`PROXY_HELLO`, `INTERNAL_PROXY_CALL`, `CLIENT_IDLE`);
  native-host `scan` / reaper policy (it reads roles and lock owners); `BRIDGE_STATUS`
  (`collectBridgeStatus`, `:1327`); tests `server/test/test-proxy-reconnect.cjs`, `test-broker-lifecycle.cjs`,
  `test-reconnect.cjs`, `test-concurrency.cjs`, `tests/bridge-check.test.mjs`.
- **Does not hit:** extension-side tab lanes or isolation; tool tiers and approvals.
- **Outside the tree:** IDE MCP configs start `server/index.js` from a checkout by absolute path; moving or renaming it breaks every configured client. See [effects](../../effects/CONTEXT.md).

## Surfaces

| Surface | Role |
|---|---|
| MCP clients (IDE, CLI) | start workers over stdio |
| extension | connects to whichever process owns port 9876 |
| `autodom_diagnostics`, popup Bridge check | read role and status |

## See

- Source: `server/index.js:2574`
