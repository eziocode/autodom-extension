---
type: object
cluster: bridge
universe: live
status: verified
verified: 2026-12-05 @ 97d8275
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

- Path: `lockFilePath`, `server/index.js:1268`; same path in `brokerLockPath`,
  `server/broker-spawn.js:22`, and native host `lockPath`, `server/native-host.js:61`.
- Fields `pid`, `port`, `httpPort?`, `mcpHttpPort?`, `serverPath`, `startedAt`, `token`:
  `writeLockFile`, `server/index.js:1486-1520`; `readLockFile`, `:1474`.
- Removed only by its owner (`pid` + `serverPath` match): `:1511-1526`.
- Primary re-asserts it every 5 s (30 s when idle) if missing or owned by someone else, because
  peers delete locks with dead pids and can race a fresh primary: `:1302-1321`.
- Spawn race guard is a separate file, `autodom-bridge-<port>.spawn`
  (`server/broker-spawn.js:26`).

## Connected to

- **owns:** distribution of `AUTH_TOKEN` to local peers.
- **owned-by:** the primary / broker ([bridge-roles](bridge-roles.md)).
- **joins:** [ws-auth](../permissions/ws-auth.md) (the token it carries);
  [reaper](reaper.md) (stale locks); [native-host](native-host.md) (reads it to query status).
- **looks-like-but-is-not:** the `.spawn` lock (serializes broker start, holds no token).

## If you change this

- **Hits:** file name or fields → `broker-spawn.js`, `native-host.js`, proxy token lookup
  (`server/index.js:2710-2726`), stale-lock cleanup (`decideReap`, `server/index.js:4336`); mode 0600 is a security property
  (`SECURITY.md`).
- **Does not hit:** extension (it never reads the lockfile; it probes ports 9876–9880).

## Surfaces

| Surface | Role |
|---|---|
| primary / broker | writes |
| workers, native host, CLI | read |

## See

- Source: `server/index.js:1486`
