---
type: object
cluster: permissions
universe: live
status: verified
verified: 2026-12-05 @ 97d8275
title: "WebSocket auth"
description: "Bridge socket accepts the pinned extension origin, or a bearer token from the 0600 lockfile"
entity: ../../../server/index.js
---

# WebSocket auth

Who may open the bridge WebSocket on 127.0.0.1: the allowlisted extension origin, or a client
holding `AUTH_TOKEN`.

## Why this shape

Any local web page can open a socket to localhost, so origin is the first gate: Chrome sets
`chrome-extension://<id>` and the packaged ID is stable because `manifest.json` carries a `key`.
Non-browser local clients (proxy bridges, CLI, tests) have no extension origin, so they prove
same-user access with a random token that only the mode-0600 lockfile exposes.

## Shape

- `AUTH_TOKEN` = `AUTODOM_TOKEN` or 32 random bytes per process: `server/index.js:604-605`.
- Default origin `chrome-extension://kpjdffgogiajnkajnjneiboaincnaokf`
  (`DEFAULT_CHROME_EXTENSION_ID`, `:616`); extra IDs/origins (incl. Firefox UUIDs) via
  `AUTODOM_ALLOWED_EXTENSION_ORIGINS` / `..._IDS` / `--allowed-extension-origins`: `:639-651`.
- Token from `?token=` or `Authorization: Bearer`: `tokenFromRequest`, `:680-690`;
  constant-time compare `safeTokenEqual`, `:692-698`.
- Enforced in `verifyClient` of `bindWebSocketServer`: origin OR token, else 401:
  `server/index.js:2478-2487`. Max frame 32 MB (`:611`).
- Token is written into the lockfile for peers: `server/index.js:1555`
  (see [lockfile](../bridge/lockfile.md)).
- Related but separate: opt-in REST API checks `AUTODOM_HTTP_TOKEN` (`:13121-13129`); opt-in
  MCP-over-HTTP allows extension or localhost origins (`:13310-13318`).

## Connected to

- **owns:** `AUTH_TOKEN`, the extension origin allowlist.
- **owned-by:** the bridge process.
- **joins:** [lockfile](../bridge/lockfile.md) (token distribution);
  [bridge-roles](../bridge/bridge-roles.md) (proxies connect with the token).
- **looks-like-but-is-not:** the approval-state HMAC for inline approvals
  (`safeTokenEqual(mac, ...)`, `server/index.js:8736`), which signs a confirmId, not a client.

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
| proxy / broker bridges, CLI, tests | connect by token |
| operator | sets `AUTODOM_TOKEN`, extra origins |

## See

- Source: `server/index.js:2472`
