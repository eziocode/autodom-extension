---
type: process
status: verified
verified: 2026-12-31 @ 5d57750
description: "Bridge election, then extension WebSocket connect, keepalive, SERVER_INFO and BROWSER_STATE"
consumes: [../objects/bridge/bridge-roles.md, ../objects/bridge/lockfile.md, ../objects/permissions/ws-auth.md, ../objects/bridge/active-browser.md]
produces: [../objects/bridge/bridge-roles.md]
---

# connect-handshake

How a bridge comes up and how the extension attaches to it.

## Input → Movement → Output

An MCP client starts `server/index.js` over stdio. The process serves MCP at once, then elects a role
(spawn/attach to a broker, or own the port). The extension always connects to 127.0.0.1:9876 by itself (no
Connect click), asks the native helper to start a bridge when nothing listens, proves itself and lets the
server prove itself, and is recognised on its first `KEEPALIVE`, which registers the browser and earns a
`SERVER_INFO` and a `BROWSER_STATE`. Several browsers can be linked at once; one is active.

## Why this shape

Election after stdio is up, so `initialize` never waits on a slow election. Keepalive every 20 s keeps the
MV3 worker under Chrome's 30 s idle limit and detects dead sockets. Firefox counts no socket traffic: there
`AutoDOMBrowser.keepAwake` does it ([browser-adapter](../objects/browser-runtime/browser-adapter.md)).

## Steps

1. `bootstrapBridge` (`server/index.js`) → `establishBridgeRole`: `tryAcquireBridge` → `ensureBroker`
   (`server/broker-spawn.js`) → worker connects with `ensureProxyClientConnected` (`server/index.js`) using
   the lockfile token.
2. Port owner listens: `bindWebSocketServer` with `verifyClient`: a token, or an allowed or Firefox origin
   that has to prove itself (`server/index.js`); `wss.on("connection")`.
3. Extension: the run flag is always on (`shouldRunMcp` / `autoConnectEnabled` start true; startup restore
   calls `_setShouldRunMcp(true)` whatever `autoConnect` holds, `extension/background/service-worker.js`);
   `SET_AUTO_CONNECT` / `STOP_MCP` answer `{ ok: true }` and change nothing. `startAutoConnect` and the 30 s
   watchdog (`_bridgeWatchdogTick`) call `connectWebSocket(port)`; both skip a port in its
   `PORT_BUSY_OTHER_BROWSER` back-off, and the watchdog waits while a socket is proving itself. On open both
   sides prove themselves (`openLink`, `extension/background/link-proof.js`): `LINK_CHALLENGE` → helper
   `link-token` → `LINK_PROOF` → `LINK_OK` ([ws-auth](../objects/permissions/ws-auth.md)). Until then the
   socket is `_linking`, not `ws`, so nothing else is sent on it, and the browser counts as not linked. Then
   it becomes `ws` and the session clocks stop (`_linkChanged`); the link counts for the port of that
   socket, whatever `wsPort` was set to meanwhile. A failure sets `_linkProblem` (`_noteLinkRefused`; an
   older server: `_updateOldServer`), shown as "Problem"; without the helper the status is "Set up AutoDOM".
   A refused connect (`onerror` on a socket that never opened) calls `_maybeEnsureBroker`: helper `ensure`
   from the first refusal, at most every 30 s; it also tells of a server too old for Firefox
   (`_noteRefusingServer`). Once linked, `_sendFirstKeepalive` waits for the per-profile `instanceId`
   storage read and the window count, then sends `KEEPALIVE` (`_keepaliveMsg`: `instanceId`, `browser: {
   name, hasWindow }`, `features: ["domains", "approvals"]`: what the bridge may rely on this extension to
   do, see [server-tiers](../objects/permissions/server-tiers.md) and
   [confirmation-hold](../objects/permissions/confirmation-hold.md)), then `BRIDGE_STATUS`, then starts the
   keepalive timer (every 20 s, 10 s pong timeout). Once its stored sessions are restored it sends `SESSIONS
   {ids, over}` (`_announceSessions`), so a restarted bridge finds each session's browser. Later:
   `BROWSER_WINDOWS` on a window count change, `SESSION_RELEASED` from `AutoDOMTabGroup.onRelease`,
   `BROWSER_USE` on the popup's `USE_THIS_BROWSER` (link-status block).
4. Broker: `_handleKeepaliveOrPong` (`server/index.js`) → on the first `KEEPALIVE`, `_linkExtensionSocket`:
   no refusal; id = `instanceId` or `"legacy"`; marks the socket, stores it in `extensionSockets` (a relink
   with the same id replaces and terminates the older socket), `browsers.link(id, { label: browser?.name,
   hasWindow })`, sends `SERVER_INFO` {serverPath, port, version, install: {kind, root, marker,
   launcherUpdate}} (`install` from `SERVER_INSTALL`, see [app-folder](../objects/bridge/app-folder.md);
   older extensions ignore it), then the socket's own `BROWSER_STATE` (via `pushBrowserState` when the
   registry changed, else directly). Answers `PONG`. Later frames: `BROWSER_WINDOWS` →
   `browsers.setHasWindow`, `BROWSER_USE` → `browsers.choose`. Socket close unlinks only if it is still the
   stored socket for its id. Re-registration: an older extension omits `instanceId` until its async storage
   lookup finishes, so its early `KEEPALIVE` links as `"legacy"` (this one waits for the id, step 3). A
   later `KEEPALIVE` on that socket with a real id → `_reregisterLegacySocket`: moves the socket in
   `extensionSockets`; no other socket on the real id → `browsers.rename("legacy", id)`; else the older
   socket is terminated and replaced as in a relink and the `"legacy"` link is dropped (`unlink`). Its
   `browser` field updates label and window state.
5. Extension handles `SERVER_INFO` (`_onWsConn_SERVER_INFO`: keeps `version` as `_serverVersion` (null when
   an older bridge sends none), stores port and path, then `_noteInstallPlace(message.install)`, which reads
   back `install-marker.json` for an owned bridge and saves a known kind as `chrome.storage.local`
   `lastInstallKind`, before any server sync; `install` is sent in `GET_STATUS` / `STATUS_UPDATE` (before
   this link's `SERVER_INFO` with the stored kind as `bridge`, or no `bridge` when none is stored), with
   `linked` (= `connected`), `serverVersion` (`_serverVersionNow`: kept through a blip, null once the link
   has been down for `LINK_BLIP_GRACE_MS`) and `extensionVersion` (the manifest's)) and `BROWSER_STATE`
   (stored in memory and `chrome.storage.session.browserState`, then a `STATUS_UPDATE`). The popup's status
   word comes from `AutoDOMLinkStatus.linkStatus` (`extension/background/link-status.js`), sent as `link`
   and `browsers` in `GET_STATUS` and `STATUS_UPDATE`. A socket close shows nothing (no "Disconnected", no
   border or chat teardown) until `LINK_BLIP_GRACE_MS` (10 s) passes without a new link
   (`_deferLinkLostNotice`). Older bridges: `PORT_BUSY_OTHER_BROWSER` sets a problem and a 5-minute
   back-off; `SESSION_TIMEOUT` closes the socket and reconnects. Ports 9876–9880 are probed only for
   diagnostics (`PORT_PROBE_RANGE`).

## If you change this

- **Hits:** keepalive interval vs MV3 idle; first-keepalive wait (`tests/sw-always-link.test.mjs`);
  `serverVersion` / `extensionVersion` / `linked` and the blip rule (`tests/sw-install-info.test.mjs`);
  status words (`tests/link-status.test.mjs`); `instanceId` rule (one entry per id in
  [active-browser](../objects/bridge/active-browser.md)); the Firefox path
  (`tests/browser-adapter.test.mjs`, `tests/e2e/` group `lifecycle`); `server/test/test-reconnect.cjs`,
  `test-proxy-reconnect.cjs`, `test-multi-browser.cjs`, `server/test/test-wsauth.mjs`.
- **Does not hit:** tool semantics.

## Surfaces

| Surface | Role |
|---|---|
| MCP client | starts process |
| extension | connects |
| popup Status | shows result |

## See

- Objects: [bridge-roles](../objects/bridge/bridge-roles.md), [ws-auth](../objects/permissions/ws-auth.md),
  [active-browser](../objects/bridge/active-browser.md)
- Source: `server/index.js`
