---
type: object
cluster: bridge
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
title: "Bridge lockfile"
description: "tmpdir/autodom-bridge-<port>.json: owner pid, ports, serverPath, auth token (0600)"
entity: ../../../server/index.js
---

# Bridge lockfile

`<os tmpdir>/autodom-bridge-<port>.json`, written by the process that owns the port.

## Why this shape

It is how a new process learns the owner's auth token and path. The token also lies in
`~/.autodom/run/bridge-<port>.json`, for a helper or an IDE with another temp folder
([ws-auth](../permissions/ws-auth.md)). Written mode 0600 so
only the same OS user can read the token. Written to a temp file and renamed, because readers
(workers, native host) once caught a truncated file mid-write.

## Shape

- Path: `lockFilePath`, `server/index.js:1516`; same path in `brokerLockPath`,
  `server/broker-spawn.js:23`, and `bridgeLockPath`, `server/link-auth.js` (read by
  `readBridgeLock`, `:13`, for the native host and `autodom setup`).
- Fields `pid`, `port`, `httpPort?`, `mcpHttpPort?`, `serverPath`, `startedAt`, `token`:
  `writeLockFile`, `server/index.js:1793-1814`; `readLockFile`, `:1777` (null for a file of another user).
- Removed only by its owner (`pid` + `serverPath` match): `:1816-1833`.
- Primary re-asserts it every 5 s (30 s when idle) if missing or owned by someone else, because
  peers delete locks with dead pids and can race a fresh primary: `:1625-1644`.
- Spawn race guard is a separate file, `autodom-bridge-<port>.spawn`
  (`server/broker-spawn.js:27`).

## Connected to

- **owns:** distribution of the server's token to local peers.
- **owned-by:** the primary / broker ([bridge-roles](bridge-roles.md)).
- **joins:** [ws-auth](../permissions/ws-auth.md) (the token it carries);
  [reaper](reaper.md) (stale locks); [native-host](native-host.md) and `autodom setup`
  ([app-folder](app-folder.md)) read it through `server/bridge-client.js` to query status.
- **looks-like-but-is-not:** the `.spawn` lock (serializes broker start, holds no token).

## If you change this

- **Hits:** file name or fields → `broker-spawn.js`, `bridge-client.js` (native host, setup), proxy token lookup
  (`readProxyAuthToken`, `server/index.js:3096`), stale-lock cleanup (`decideReap`, `server/index.js:4901`); mode 0600 is a security property
  (`SECURITY.md`).
- **Does not hit:** extension (it never reads the lockfile; its helper reads the token, [native-host](native-host.md)).

## Surfaces

| Surface | Role |
|---|---|
| primary / broker | writes |
| workers, native host, CLI | read |

## See

- Source: `server/index.js:1793`
