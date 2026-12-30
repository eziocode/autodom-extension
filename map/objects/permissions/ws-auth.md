---
type: object
cluster: permissions
universe: live
status: verified
verified: 2026-12-30 @ 5f13b3b
title: "WebSocket auth"
description: "Bridge socket accepts the pinned extension origin, the Firefox token, or a bearer token from the 0600 lockfile"
entity: ../../../server/index.js
---

# WebSocket auth

Who may open the bridge WebSocket on 127.0.0.1: the allowlisted extension origin, the add-on in
Firefox with its token, or a client holding `AUTH_TOKEN`.

## Why this shape

Any local web page can open a socket to localhost, so origin is the first gate: Chrome sets
`chrome-extension://<id>` and the packaged ID is stable because `manifest.json` carries a `key`.
Non-browser local clients (proxy bridges, CLI, tests) have no extension origin, so they prove
same-user access with a random token that only the mode-0600 lockfile exposes. Firefox gives every
install a random `moz-extension://<uuid>`, so there the origin proves only "some add-on". Which
add-on is proven by the native helper: Firefox starts it only for our add-on ID, and it hands over
a token made from `AUTH_TOKEN`, not `AUTH_TOKEN` itself.

## Shape

- `AUTH_TOKEN` = `AUTODOM_TOKEN` or 32 random bytes per process: `server/index.js:620-621`.
- Default origin `chrome-extension://kpjdffgogiajnkajnjneiboaincnaokf`
  (`DEFAULT_CHROME_EXTENSION_ID`, `:632`); extra IDs/origins via
  `AUTODOM_ALLOWED_EXTENSION_ORIGINS` / `..._IDS` / `--allowed-extension-origins`: `:655-667`.
- Token from `?token=` or `Authorization: Bearer`: `tokenFromRequest`, `:703-713`;
  constant-time compare `safeTokenEqual`, `:715-721`.
- Firefox token: `firefoxToken(AUTH_TOKEN)` (`server/bridge-client.js`) = hex HMAC-SHA256 of
  `"autodom-firefox-extension"`. `isFirefoxAddon` accepts it only from a well-formed
  `moz-extension://<uuid>` origin; the socket is then an extension (`_authBy` `"origin"`), never a
  lock file holder. The extension gets it with the helper's `link-token` request
  ([native-host](../bridge/native-host.md)) before each connect, and sends it as `?token=`. Never
  log it, on either side.
- Enforced in `verifyClient` of `bindWebSocketServer`: allowlisted origin, token, or Firefox
  origin + token, else 401:
  `server/index.js:2691-2712`. Max frame 32 MB (`:627`). The gate that passed is kept on the
  socket as `socket._authBy` (`"origin"` or `"token"`, connection handler `:3283`; origin wins
  when both are present); `BRIDGE_RETIRE` is honoured only for `"token"` sockets that are not
  linked browsers (see [bridge-roles](../bridge/bridge-roles.md)).
- Token is written into the lockfile for peers: `server/index.js:1765`
  (see [lockfile](../bridge/lockfile.md)).
- Related but separate: opt-in REST API checks `AUTODOM_HTTP_TOKEN` (`:13667-13675`); opt-in
  MCP-over-HTTP allows extension or localhost origins (`:13856-13864`).

## Connected to

- **owns:** `AUTH_TOKEN`, the extension origin allowlist.
- **owned-by:** the bridge process.
- **joins:** [lockfile](../bridge/lockfile.md) (token distribution);
  [bridge-roles](../bridge/bridge-roles.md) (proxies connect with the token).
- **looks-like-but-is-not:** the approval-state HMAC for inline approvals
  (`safeTokenEqual(mac, ...)`, `server/index.js:9279`), which signs a confirmId, not a client.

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
| extension event page (Firefox) | connects by origin + Firefox token |
| proxy / broker bridges, CLI, tests | connect by token |
| operator | sets `AUTODOM_TOKEN`, extra origins |

## See

- Source: `server/index.js:2685`
