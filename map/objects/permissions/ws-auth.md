---
type: object
cluster: permissions
universe: live
status: verified
verified: 2026-12-30 @ 7d7164f
title: "WebSocket auth"
description: "Bridge socket accepts the pinned extension origin, a proof from Firefox, or a bearer token from the 0600 lockfile"
entity: ../../../server/index.js
---

# WebSocket auth

Who may open the bridge WebSocket on 127.0.0.1: the allowlisted extension origin, the add-on in
Firefox that answers a challenge, or a client holding `AUTH_TOKEN`.

## Why this shape

Any local web page can open a socket to localhost, so origin is the first gate: Chrome sets
`chrome-extension://<id>` and the packaged ID is stable because `manifest.json` carries a `key`.
Non-browser local clients (proxy bridges, CLI, tests) have no extension origin, so they prove
same-user access with a random token that only the mode-0600 lockfile exposes. Firefox gives every
install a random `moz-extension://<uuid>`, so there the origin proves only "some add-on". Which
add-on is proven by the native helper: Firefox starts it only for our add-on ID, and it answers the
bridge's one-time challenge. No reusable secret is sent, because a socket address is not private
inside a browser.

## Shape

- `AUTH_TOKEN` = `AUTODOM_TOKEN` or 32 random bytes per process: `server/index.js:621-622`.
- Default origin `chrome-extension://kpjdffgogiajnkajnjneiboaincnaokf`
  (`DEFAULT_CHROME_EXTENSION_ID`, `:633`); extra IDs/origins via
  `AUTODOM_ALLOWED_EXTENSION_ORIGINS` / `..._IDS` / `--allowed-extension-origins`: `:656-668`.
- Token from `?token=` or `Authorization: Bearer`: `tokenFromRequest`, `:762-772`;
  constant-time compare `safeTokenEqual`, `:774-780`.
- Firefox: challenge and proof (`challengeFirefoxAddon`, `:689`). A well-formed
  `moz-extension://<uuid>` origin that no other rule accepts, and that sent no token, opens as a
  *pending* socket. The bridge sends `LINK_CHALLENGE { challenge }` (32 random bytes, hex); the
  extension has the helper's `link-token` request ([native-host](../bridge/native-host.md)) make
  the proof and sends `LINK_PROOF { proof }`; the bridge computes the same from the `Origin` header
  and, on a match, serves the socket as an extension (`_authBy` `"origin"`, never a lock file
  holder) and sends `LINK_ACCEPTED`. `firefoxProof(authToken, origin, challenge)`
  (`server/bridge-client.js`, shared with the helper) = hex HMAC-SHA256 of
  `JSON.stringify(["autodom-firefox-extension", origin, challenge])`.
- A pending socket is in no list (`extensionSockets`, `proxyPeers`), so it gets no broadcast or
  call and keeps no bridge alive. Its first message must be the right proof; anything else, or
  nothing for 10 s, closes it with 1008. At most 8 wait at once (more: 401 at the upgrade), and
  1024 bytes are read from each. Challenge and proof are never logged, parse errors included.
- A Firefox origin on the allowlist gets no challenge, only `LINK_ACCEPTED`. Chromium and token
  clients get neither message.
- Enforced in `verifyClient` of `bindWebSocketServer`: allowlisted origin, token, or a Firefox
  origin to challenge, else 401: `server/index.js:2750-2773`. Max frame 32 MB (`:628`). The gate
  that passed is kept on the socket as `socket._authBy` (`"origin"` or `"token"`, connection handler `:3344`; origin wins
  when both are present); `BRIDGE_RETIRE` is honoured only for `"token"` sockets that are not
  linked browsers (see [bridge-roles](../bridge/bridge-roles.md)).
- Token is written into the lockfile for peers: `server/index.js:1824`
  (see [lockfile](../bridge/lockfile.md)).
- Related but separate: opt-in REST API checks `AUTODOM_HTTP_TOKEN` (`:13741-13749`); opt-in
  MCP-over-HTTP allows extension or localhost origins (`:13930-13938`).

## Connected to

- **owns:** `AUTH_TOKEN`, the extension origin allowlist.
- **owned-by:** the bridge process.
- **joins:** [lockfile](../bridge/lockfile.md) (token distribution);
  [bridge-roles](../bridge/bridge-roles.md) (proxies connect with the token).
- **looks-like-but-is-not:** the approval-state HMAC for inline approvals
  (`safeTokenEqual(mac, ...)`, `server/index.js:9353`), which signs a confirmId, not a client.

## If you change this

- **Hits:** extension ID or manifest `key` → `DEFAULT_CHROME_EXTENSION_ID` and enterprise
  `__AUTODOM_EXTENSION_ID__`; token transport → proxy connect, CLI, `server/test/*.cjs`;
  `server/test/test-wsauth.mjs` (run in CI, `.github/workflows/build.yml`).
- **Does not hit:** what a connected client may do (tiers, ActionGate, confirm mode).
- **Outside the tree:** unpacked installs (e.g. Ulaa) and enterprise policies rely on the manifest `key` ID. See [effects](../../effects/CONTEXT.md).

## Surfaces

| Surface | Role |
|---|---|
| extension SW | connects by origin |
| extension event page (Firefox) | connects by origin + proof |
| proxy / broker bridges, CLI, tests | connect by token |
| operator | sets `AUTODOM_TOKEN`, extra origins |

## See

- Source: `server/index.js:2744`
