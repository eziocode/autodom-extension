---
type: process
status: verified
verified: 2026-12-05 @ cc7daaf
description: "Bridge election, then extension WebSocket connect, keepalive and SERVER_INFO"
consumes: [../objects/bridge/bridge-roles.md, ../objects/bridge/lockfile.md, ../objects/permissions/ws-auth.md]
produces: [../objects/bridge/bridge-roles.md]
---

# connect-handshake

How a bridge comes up and how the extension attaches to it.

## Input → Movement → Output

An MCP client starts `server/index.js` over stdio. The process serves MCP at once, then elects a
role (spawn/attach to a broker, or own the port). The extension connects to 127.0.0.1:9876,
passes origin auth, and is recognised on its first `KEEPALIVE`, which earns a `SERVER_INFO`.

## Why this shape

Election after stdio is up, so `initialize` never waits on a slow election. Keepalive every 20 s
keeps the MV3 worker under Chrome's 30 s idle limit and detects dead sockets.

## Steps

1. `bootstrapBridge` (`server/index.js:2675`) → `establishBridgeRole` (`:2562`):
   `tryAcquireBridge` → `ensureBroker` (`server/broker-spawn.js:92`) → worker connects with
   `ensureProxyClientConnected` (`server/index.js:2728`) using the lockfile token.
2. Port owner listens: `bindWebSocketServer` with `verifyClient` origin-or-token
   (`server/index.js:2407-2422`); `wss.on("connection")` (`:2904`).
3. Extension: `connectWebSocket(port)` (`extension/background/service-worker.js:4964`); keepalive
   every 20 s, 10 s pong timeout (`:5233-5235`), message `KEEPALIVE` with a per-profile
   `instanceId` (`:5255`).
4. Broker: `_handleKeepaliveOrPong` — refuses a different browser profile on a busy port
   (`PORT_BUSY_OTHER_BROWSER`, `server/index.js:4040`), marks `extensionSocket`, sends
   `SERVER_INFO` {serverPath, port, version} (`:4051-4069`), answers `PONG` (`:4071`).
5. Extension handles `SERVER_INFO` (`extension/background/service-worker.js:4848`). Ports
   9876–9880 are probed only for diagnostics (`PORT_PROBE_RANGE`, `:3794`).

## If you change this

- **Hits:** keepalive interval vs MV3 idle; `instanceId` rule; `server/test/test-reconnect.cjs`,
  `test-proxy-reconnect.cjs`, `server/test/test-wsauth.mjs`.
- **Does not hit:** tool semantics.

## Surfaces

| Surface | Role |
|---|---|
| MCP client | starts process |
| extension | connects |
| popup Status | shows result |

## See

- Objects: [bridge-roles](../objects/bridge/bridge-roles.md), [ws-auth](../objects/permissions/ws-auth.md)
- Source: `server/index.js:2675`
