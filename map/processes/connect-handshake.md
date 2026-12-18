---
type: process
status: verified
verified: 2026-12-18 @ 5524063
description: "Bridge election, then extension WebSocket connect, keepalive, SERVER_INFO and BROWSER_STATE"
consumes: [../objects/bridge/bridge-roles.md, ../objects/bridge/lockfile.md, ../objects/permissions/ws-auth.md, ../objects/bridge/active-browser.md]
produces: [../objects/bridge/bridge-roles.md]
---

# connect-handshake

How a bridge comes up and how the extension attaches to it.

## Input → Movement → Output

An MCP client starts `server/index.js` over stdio. The process serves MCP at once, then elects a
role (spawn/attach to a broker, or own the port). The extension connects to 127.0.0.1:9876,
passes origin auth, and is recognised on its first `KEEPALIVE`, which registers the browser and
earns a `SERVER_INFO` and a `BROWSER_STATE`. Several browsers can be linked at once; one is active.

## Why this shape

Election after stdio is up, so `initialize` never waits on a slow election. Keepalive every 20 s
keeps the MV3 worker under Chrome's 30 s idle limit and detects dead sockets.

## Steps

1. `bootstrapBridge` (`server/index.js:2813`) → `establishBridgeRole` (`:2700`):
   `tryAcquireBridge` → `ensureBroker` (`server/broker-spawn.js:92`) → worker connects with
   `ensureProxyClientConnected` (`server/index.js:2866`) using the lockfile token.
2. Port owner listens: `bindWebSocketServer` with `verifyClient` origin-or-token
   (`server/index.js:2545-2560`); `wss.on("connection")` (`:3042`).
3. Extension: `connectWebSocket(port)` (`extension/background/service-worker.js:4979`); keepalive
   every 20 s, 10 s pong timeout (`:5248-5250`), message `KEEPALIVE` with a per-profile
   `instanceId` (`:5270`).
4. Broker: `_handleKeepaliveOrPong` (`server/index.js:4268`) → on the first `KEEPALIVE`,
   `_linkExtensionSocket` (`:4162`): no refusal; id = `instanceId` or `"legacy"`; marks the socket,
   stores it in `extensionSockets` (a relink with the same id replaces and terminates the older
   socket), `browsers.link(id, { label: browser?.name, hasWindow })`, sends `SERVER_INFO`
   {serverPath, port, version}, then the socket's own `BROWSER_STATE` (via `pushBrowserState` when
   the registry changed, else directly). Answers `PONG`. Later frames: `BROWSER_WINDOWS` →
   `browsers.setHasWindow`, `BROWSER_USE` → `browsers.choose`. Socket close unlinks only if it is
   still the stored socket for its id.
   Re-registration: the extension omits `instanceId` until its async storage lookup finishes, so an
   early `KEEPALIVE` links as `"legacy"`. A later `KEEPALIVE` on that socket with a real id →
   `_reregisterLegacySocket` (`:4218`): moves the socket in `extensionSockets`; no other socket on
   the real id → `browsers.rename("legacy", id)`; else the older socket is terminated and replaced
   as in a relink and the `"legacy"` link is dropped (`unlink`). Its `browser` field updates label
   and window state.
5. Extension handles `SERVER_INFO` (`extension/background/service-worker.js:4863`). Ports
   9876–9880 are probed only for diagnostics (`PORT_PROBE_RANGE`, `:3807`).

## If you change this

- **Hits:** keepalive interval vs MV3 idle; `instanceId` rule (one entry per id in
  [active-browser](../objects/bridge/active-browser.md)); `server/test/test-reconnect.cjs`,
  `test-proxy-reconnect.cjs`, `test-multi-browser.cjs`, `server/test/test-wsauth.mjs`.
- **Does not hit:** tool semantics.

## Surfaces

| Surface | Role |
|---|---|
| MCP client | starts process |
| extension | connects |
| popup Status | shows result |

## See

- Objects: [bridge-roles](../objects/bridge/bridge-roles.md), [ws-auth](../objects/permissions/ws-auth.md), [active-browser](../objects/bridge/active-browser.md)
- Source: `server/index.js:2813`
