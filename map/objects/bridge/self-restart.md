---
type: object
cluster: bridge
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
title: "Self-restart"
description: "A stale bridge hands its work to a fresh process and stays as a relay, keeping the IDE's PID and pipes"
entity: ../../../server/self-restart.js
---

# Self-restart

In-place restart onto newer server code: `restartInPlace` in `server/index.js`, pure pieces in
`server/self-restart.js`.

## Why this shape

An update replaces files under `server/`, but running processes keep old code in memory. The IDE
owns those processes (stdio, tracked PID), so killing them drops the MCP connection. Instead the
old process spawns a fresh one and becomes a relay: `IDE ⇄ old PID (relay) ⇄ new process`. The
client's MCP `initialize` is replayed so the stateful session survives
(`server/self-restart.js:1-25`).

## Shape

- Pure helpers: `readDiskVersion` (`server/self-restart.js:38`), `isNewerVersion` (`:50`),
  `preflightServer` (`:64`), `createHandshakeTap` (`:90`), `startRelay` (`:164`).
- The Node for the new process: `nodeToRun` (`server/cli-resolver.js`), the running one unless it was
  deleted meanwhile (`brew upgrade`), then the installed one. A new broker uses it too.
- Switch: `SELF_RESTART_ENABLED` unless `--no-auto-restart` / `AUTODOM_AUTO_RESTART=0`
  (`server/index.js:2127`); settle delay `AUTODOM_RESTART_SETTLE_MS` 10 s (`:2137`).
- Gate: `maybeRestartForUpdate` waits for stale code to settle and the bridge to be idle, retries
  forced requests: `server/index.js:2268-2292`. `restartInPlace` preflights the new code first
  and stays on the old version if it is not ready: `:2184-2196`.
- Fleet: primary sends `BRIDGE_CHECK_STALE` to every proxy, then restarts itself:
  `requestFleetRestartCheck`, `:2293-2303`.
- Bridges older than `SELF_RESTART_MIN_VERSION` 5.4.0 cannot do this; the native host restarts
  them (`server/bridge-reaper.js:164`, `decideLegacyRestart` `:186`).

## Connected to

- **owns:** relay processes (a bridge whose child is a bridge).
- **owned-by:** the bridge process being replaced.
- **joins:** [version](version.md) (`server/package.json` on disk vs running);
  [update-manifest](update-manifest.md) (self-update triggers it); [reaper](reaper.md) (keeps relays).
- **looks-like-but-is-not:** native host `restart` (kills and starts a broker from outside).

## If you change this

- **Hits:** MCP handshake replay (SDK protocol changes); reaper "relay" keep rule; tests
  `tests/self-restart.test.mjs`, `server/test/test-self-restart.cjs`,
  `test-self-restart-fleet.cjs`, `test-self-restart-silent.cjs`, `test-server-self-update.cjs`, `test-legacy-upgrade.cjs`.
- **Does not hit:** the extension's own update (Chrome reloads the extension separately).

## Surfaces

| Surface | Role |
|---|---|
| IDE (MCP client) | none visible (same PID, same pipes) |
| operator | disables via flag or env |

## See

- Source: `server/self-restart.js`
