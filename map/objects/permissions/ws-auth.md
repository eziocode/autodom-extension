---
type: object
cluster: permissions
universe: live
status: verified
verified: 2026-12-30 @ 7d7164f
title: "WebSocket auth"
description: "Bridge socket accepts a browser that proves itself through its helper, or a bearer token from a 0600 file"
entity: ../../../server/index.js
---

# WebSocket auth

Who may open the bridge WebSocket on 127.0.0.1: a browser that proves itself, or a program that
holds the server's token. `server/link-auth.js` has the token, the proofs and the files.

## Why this shape

An Origin is a claim: any local program can send it. And the extension has to know whose server
listens on the port. The browser starts the native helper for our extension only, and the helper can
read the server's token, so it makes the proof. The extension never sees the token.
Firefox gives every install a random `moz-extension://<uuid>`, so there the origin's form is all the
server can ask for before the proof, and Firefox tells the helper which add-on calls, not its origin.

## Shape

- Token: `createToken` (`server/link-auth.js`), one per server process, or `AUTODOM_TOKEN` (fixed).
  `linkToken`, `server/index.js:637`: rotated every `TOKEN_LIFE_MS` (12 h, the old one works for
  `TOKEN_GRACE_MS` more) and by `BRIDGE_REVOKE` (`_handleBridgeRevoke`, `:5322`, `autodom revoke`,
  no grace, all links closed).
- Files, 0600: `~/.autodom/run/bridge-<port>.json` (`linkFilePath`; ignores `AUTODOM_HOME`, which the
  browser's helper does not know) and the [lockfile](../bridge/lockfile.md). `readBridgeSecret` takes
  the first that names a running process; `readOwnFile` refuses links and files of others.
- Proof: `linkProof(token, role, { port, origin, challenge })`, HMAC-SHA256; role `browser` or `server`.
- Gate: `verifyClient` (`:2660`): loopback Host, then a Bearer token (`tokenFromRequest`, `:717`), then an
  allowed Origin (`DEFAULT_CHROME_EXTENSION_ID`, `:652`, `ALLOWED_EXTENSION_ORIGINS`, `:675`), which
  only makes the socket pending. So does any well-formed `moz-extension://<uuid>` (`isFirefoxOrigin`,
  `server/link-auth.js`), which `isAllowedOrigin` and with it the HTTP ports do not accept. `challengeBrowser` (`:736`): `LINK_CHALLENGE` → `LINK_PROOF` →
  `LINK_OK`; 10 s, 8 sockets, 1 KB. The kind is kept as `socket._authBy`: `"origin"` (a proven
  browser) or `"token"`; `BRIDGE_RETIRE` and `BRIDGE_REVOKE` need `"token"`.
- Extension: `extension/background/link-proof.js` (`openLink`, pure), driven by `connectWebSocket`
  (`extension/background/service-worker.js:5304`). `ws` is a proven link only; `_linking` and
  `_oldServer` hold the others, and only `_updatableSocket` hands out the last one.
- Older side: no challenge within 1.5 s → `_updateOldServer` (`:5268`); a first `KEEPALIVE` →
  `_askOldExtensionToReload` (`server/index.js:800`): once `SELF_UPDATE_RESULT`, then
  `PORT_BUSY_OTHER_BROWSER`.
- Related but separate: the two optional HTTP ports (REST, `startHttpApiServer`,
  `:13679`; MCP over HTTP, `:13874`) share one guard, `createHttpGuard` in
  `server/http-guard.js`: loopback Host, then Origin (none, the extension, a loopback page), then
  `Authorization: Bearer <AUTODOM_HTTP_TOKEN>`. No token configured means 401 for every call; a
  token in the URL is not accepted. `/health` is open. Test `server/test/test-http-guard.cjs`.
- Helper: `link-token` signs for the origin Chrome names as its caller. Our Firefox add-on ID may name
  the origin in the request, only a `moz-extension://` one (`originToSign`, `server/native-host.js`).
- A server from before Firefox support refuses that origin with 401. The helper's `ensure` says so
  (`server.linksFirefox`), and `_noteRefusingServer` shows it.

## Connected to

- **owns:** the token (`linkToken`), the extension origin allowlist.
- **owned-by:** the bridge process.
- **joins:** [lockfile](../bridge/lockfile.md) (token distribution);
  [bridge-roles](../bridge/bridge-roles.md) (proxies connect with the token).
- **looks-like-but-is-not:** the approval-state HMAC for inline approvals
  (`safeTokenEqual(mac, ...)`, `server/index.js:9295`), which signs a confirmId, not a client.

## If you change this

- **Hits:** extension ID or manifest `key` → `DEFAULT_CHROME_EXTENSION_ID` and enterprise
  `__AUTODOM_EXTENSION_ID__`; token transport → proxy connect, CLI, `server/test/*.cjs`;
  `server/test/test-wsauth.mjs`, `test-link-proof.cjs`, `tests/link-auth.test.mjs`, `link-proof.test.mjs`,
  `sw-link-proof.test.mjs`; a test that plays the browser links with `tests/helpers/link.cjs`.
- **Hits:** the proof or its messages → both halves and the helper's `link-token` in one change. In a real
  Chrome: `node tests/e2e/link.mjs [--released <dir of an older version>]`.
- **Does not hit:** what a connected client may do (tiers, ActionGate, confirm mode).
- **Outside the tree:** unpacked installs (e.g. Ulaa) and enterprise policies rely on the manifest `key` ID. See [effects](../../effects/CONTEXT.md).

## Surfaces

| Surface | Role |
|---|---|
| extension SW, or event page (Firefox) | connects by origin and proof |
| proxy / broker bridges, CLI, tests | connect by token |
| operator | sets `AUTODOM_TOKEN`, extra origins; `autodom revoke` (`server/setup/revoke.js`) |

## See

- Source: `server/link-auth.js`, `server/index.js:2654`
