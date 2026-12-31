---
type: object
cluster: bridge
universe: live
status: verified
verified: 2026-12-31 @ 5d57750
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

- `BRIDGE_ROLE` + `setBridgeRole`; `isPrimaryServer` is a derived mirror, never assigned directly:
  `server/index.js`.
- `BRIDGE_ONLY` = `--bridge-only`; `BROKER_MODE` = not bridge-only and `AUTODOM_BROKER !== "0"`.
  `AUTODOM_BROKER=0` = legacy "first stdio is primary".
- Election: `establishBridgeRole`, up to `MAX_ELECTION_ROUNDS = 3`: `tryAcquireBridge` (`ensureBroker`,
  else in-process primary) → proxy connect → else `degraded`: `server/index.js`. Entry
  `bootstrapBridge`.
- Spawning the broker once under races: `ensureBroker` with an exclusive `.spawn` lock in tmpdir,
  `server/broker-spawn.js`. `spawnBrokerProcess` starts it detached with the parent of the server folder
  as its current folder (Windows cannot rename a folder a process works in).
- Worker dormancy: idle `AUTODOM_WORKER_IDLE_MS` (5 min) → `CLIENT_IDLE`, close link; next call
  reattaches: `server/index.js`. The link closes 50 ms later, but `proxyClient` is cleared at once: a call
  in between opens a new link instead of losing its answer on the closing one.
- Broker exit: only when no worker is attached and no browser is linked (`extensionSockets.size === 0`)
  for `BROKER_ORPHAN_EXIT_MS` (2 min): `_brokerIdleCheck`, `server/index.js`. A linked browser counts
  like an attached worker, so the 10-minute no-workers rule never fires while one is linked, and a
  broker never starts the inactivity timer (no `SESSION_TIMEOUT` / `INACTIVITY_WARNING` from it). Legacy
  mode (`AUTODOM_BROKER=0`) keeps that timer.
- Client gone: a stdio process exits when its starter dies. stdin `end`/`close`, stdout `EPIPE` and the
  parent heartbeat all call `shutdown`. A `--bridge-only` broker outlives its starter: stdin and
  heartbeat skip it, and it writes nothing to stdout. stderr is a closed pipe by then, so it has an
  `error` listener that drops the failure: unhandled, the keep-alive `uncaughtException` handler would
  log it to stderr again, without end, and while every tick throws Node settles no promise. For that
  reason `shutdown` arms its 3 s hard exit before its first `await`. Test:
  `server/test/test-parent-death.cjs`.
- An older broker on the port: a worker learns its version (`BRIDGE_STATUS` after `PROXY_HELLO`). One
  that says `linksByProof`, or is 9.0.0 or newer, proves itself to the browser. The current extension
  does not link to an older one, so when a call comes back with "no browser" the worker sends
  `BRIDGE_RETIRE`, lets go and waits for the port (`_replaceOldHolder`, `_waitForRetiredBridge`), then
  runs the same call again. At most 3 times in 10 minutes: an old worker that wakes in between can start
  an old broker once more, from its own files. Once a new one holds the port, old workers get 401 (their
  token is in the URL) and cannot take it back. A broker in use by old workers leaves when they are idle
  for 5 minutes.
- Retire on request: frame `BRIDGE_RETIRE` (`_handleBridgeRetire`, `server/index.js`), sent by
  `retireBridge(port, timeoutMs = 1500)` in `server/bridge-client.js` (lock token) for `autodom setup`
  moving off an older install's broker. Accepted only from a socket whose `socket._authBy === "token"`
  (set from `verifyClient`, in the connection handler) and that is not a linked browser; otherwise
  `BRIDGE_RETIRE_RESULT { ok: false }`. Accepted → `{ ok: true, pid, proxyPeers, pendingCalls, localRuns
  }`, then `_beginBrokerRetire` sets `bridgeRetiring` and runs `_brokerIdleCheck` every 250 ms; it calls
  `shutdown(0)` once `proxyPeers.size === 0 && pendingCalls.size === 0 && _brokerLocalRuns === 0`
  (`_brokerLocalRuns`: browser-started runs inside the broker, `RUN_SCRIPT` and `AI_CHAT_REQUEST`,
  counted in try/finally). `closeBridgeResources` then closes browser sockets with 1000 `bridge_retired`
  instead of 1001 `server_shutdown`; no `SESSION_TIMEOUT`; the lock file goes as on any shutdown.
  Non-broker processes answer `ok: false`. While retiring, `_handleProxyHello` refuses new workers:
  `PROXY_REFUSED { reason: "retiring", pid }`, close 1013 `bridge_retiring`, not added to `proxyPeers`,
  later frames on that socket dropped (`socket._autodomRefused`). The refused worker runs
  `_waitForRetiredBridge`: polls `isPortListening` (`server/broker-spawn.js`) and the lock pid every 500
  ms for `AUTODOM_RETIRE_WAIT_MS` (60 s), then re-runs `establishBridgeRole` (spawning a broker from its
  own install); still held → `degraded` with a detail that an older AutoDOM is still in use and to
  restart the other AI tools, shown by the degraded tool error, which then leaves out its usual "Run
  `node server/index.js --stop`" sentence (stopping it would cut those tools off). Meanwhile
  `ensureProxyClientConnected` never rejoins it and `recoverBridge` waits on the same promise. Test:
  `server/test/test-bridge-retire.cjs` (port 19925; includes the relink: after the retiring broker
  exits, `ensureBroker` plus the waiting worker leave one fresh broker and the browser links to it under
  another pid).
- Linked browsers: `extensionSockets` (instanceId → socket, `server/index.js`) plus one `browsers`
  registry deciding the active one; a 1 s `browsers.tick()` interval; the chosen browser is remembered
  in `<AUTODOM_HOME>/active-browser.json`. `TOOL_CALL` and `TOOL_CANCEL` go to the browser the client is
  bound to (`sendToExtension`, see [tool-call](../../processes/tool-call.md)); `SESSION_TIMEOUT` and
  `INACTIVITY_WARNING` (legacy mode only) go to every linked browser (`broadcastToExtensions`).
- Client ids: a process has one of its own (`MY_CLIENT_ID`, `mcp_…`), and gives each conversation it
  serves another (`ses_…`, [sessions](sessions.md)), which is what its tool calls carry. The process
  that holds the port notes which worker used a session last (`sessionWorkers`, also from
  `PROXY_HELLO.sessions`). When a worker ends, `CLIENT_GONE {clientId, sessions}` goes to the browsers
  it and its sessions are bound to (`notifyClientGone`), without a session another process has taken
  over. They stay bound, and the browser keeps them for two minutes: another process may go on with
  them. A worker that goes dormant, or restarts onto a newer version, says `CLIENT_IDLE` first and ends
  nothing; its process is watched instead (`dormantWorkers`). Once a worker is linked (again), its
  browsers get `SESSIONS_SERVED {ids}`, which takes `CLIENT_GONE` back.
- `SIGUSR2` re-runs the election (sent by the native host): `server/index.js`.

## Connected to

- **owns:** the WebSocket listener (primary/broker only), `proxyPeers`, the list of linked browsers
  (`extensionSockets` and the [active-browser](active-browser.md) registry).
- **owned-by:** whichever MCP client or native host started the process.
- **joins:** [lockfile](lockfile.md) (how workers find the broker and its token);
  [ws-auth](../permissions/ws-auth.md); [tool-lanes](tool-lanes.md) (broker schedules workers fairly);
  [sessions](sessions.md); [self-restart](self-restart.md); [reaper](reaper.md).
- **looks-like-but-is-not:** legacy proxy mode (`AUTODOM_BROKER=0`), where the first stdio process owns
  the port; broker mode is the default (`README.md`).

## If you change this

- **Hits:** proxy protocol frames (`PROXY_HELLO`, `INTERNAL_PROXY_CALL`, `CLIENT_IDLE`, `BRIDGE_RETIRE`,
  `PROXY_REFUSED`); native-host `scan` / reaper policy (it reads roles and lock owners); `BRIDGE_STATUS`
  (`collectBridgeStatus`, which adds `browsers: browsers.list()` and `install: { kind, root,
  launcherUpdate }`, see [app-folder](app-folder.md)); tests `server/test/test-proxy-reconnect.cjs`,
  `test-broker-lifecycle.cjs`, `test-reconnect.cjs`, `test-concurrency.cjs`, `test-multi-browser.cjs`,
  `test-bridge-retire.cjs`, `test-parent-death.cjs`, `test-idle-wake.cjs`,
  `tests/bridge-check.test.mjs`.
- **Does not hit:** extension-side tab lanes or isolation; tool tiers and approvals.
- **Outside the tree:** IDE MCP configs start `server/index.js` from a checkout by absolute path; moving
  or renaming it breaks every configured client. See [effects](../../effects/CONTEXT.md).

## Surfaces

| Surface | Role |
|---|---|
| MCP clients (IDE, CLI) | start workers over stdio |
| extension | connects to whichever process owns port 9876; several browsers may link at once |
| `autodom_diagnostics`, popup Bridge check | read role and status |

## See

- Source: `server/index.js`
