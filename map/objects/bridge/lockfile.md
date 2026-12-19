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

It is the only way a new process learns the owner's auth token and path. Written mode 0600 so
only the same OS user can read the token. Written to a temp file and renamed, because readers
(workers, native host) once caught a truncated file mid-write.

## Shape

- Path: `lockFilePath`, `server/index.js:1465`; same path in `brokerLockPath`,
  `server/broker-spawn.js:22`, and `bridgeLockPath`, `server/bridge-client.js:11` (read by
  `readBridgeLock`, `:16`, for the native host and `autodom setup`).
- Fields `pid`, `port`, `httpPort?`, `mcpHttpPort?`, `serverPath`, `startedAt`, `token`:
  `writeLockFile`, `server/index.js:1738-1772`; `readLockFile`, `:1726`.
- Removed only by its owner (`pid` + `serverPath` match): `:1773-1788`.
- Primary re-asserts it every 5 s (30 s when idle) if missing or owned by someone else, because
  peers delete locks with dead pids and can race a fresh primary: `:1574-1593`.
- Spawn race guard is a separate file, `autodom-bridge-<port>.spawn`
  (`server/broker-spawn.js:26`).

## Connected to

- **owns:** distribution of `AUTH_TOKEN` to local peers.
- **owned-by:** the primary / broker ([bridge-roles](bridge-roles.md)).
- **joins:** [ws-auth](../permissions/ws-auth.md) (the token it carries);
  [reaper](reaper.md) (stale locks); [native-host](native-host.md) and `autodom setup`
  ([app-folder](app-folder.md)) read it through `server/bridge-client.js` to query status.
- **looks-like-but-is-not:** the `.spawn` lock (serializes broker start, holds no token).

## If you change this

- **Hits:** file name or fields → `broker-spawn.js`, `bridge-client.js` (native host, setup), proxy token lookup
  (`server/index.js:3052-3068`), stale-lock cleanup (`decideReap`, `server/index.js:4813`); mode 0600 is a security property
  (`SECURITY.md`).
- **Does not hit:** extension (it never reads the lockfile; it probes ports 9876–9880).

## Surfaces

| Surface | Role |
|---|---|
| primary / broker | writes |
| workers, native host, CLI | read |

## See

- Source: `server/index.js:1738`
