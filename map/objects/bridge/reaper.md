---
type: object
cluster: bridge
universe: live
status: verified
verified: 2026-12-05 @ 97d8275
title: "Process reaper"
description: "Pure kill/nudge/keep policy over every bridge process; never kills one whose parent is alive"
entity: ../../../server/bridge-reaper.js
---

# Process reaper

`decideReap` in `server/bridge-reaper.js`: given a snapshot of bridge processes, lock files and
what each primary reports, decide keep / nudge / kill. No I/O.

## Why this shape

Crashed IDEs leave orphan bridges holding ports. Killing is dangerous: an instance whose MCP
client is still alive will reattach on its next call. So the policy only kills processes whose
launching parent is gone, nudges (`SIGUSR2`, re-elect) live-parent stragglers, and is pure so it
can be unit-tested; the native host gathers the snapshot and applies it.

## Shape

- Policy text: `server/bridge-reaper.js:1-21`. Keep: port owner, its listed proxies,
  `--bridge-only` owners, relays, instances under `STARTUP_GRACE_MS` 15 s (`:26`). Kill: PPID 1
  or dead parent. Nudge: the rest.
- `decideReap(...)`: `server/bridge-reaper.js:64`; helpers `portFromCommand` (`:29`),
  `parseEtime` (`:35`).
- Legacy (pre-5.4.0) restart decision: `decideLegacyRestart`, `:186`.
- Applied by native host `flush`: `server/native-host.js:381-426` (nudge, re-decide, kill).
- Also used in the server for stale-lock cleanup only: `server/index.js:4391`.

## Connected to

- **owns:** the kill policy.
- **owned-by:** nobody at runtime (library).
- **joins:** [native-host](native-host.md) (caller); [bridge-roles](bridge-roles.md) (what
  "primary" and "proxy" mean); [lockfile](lockfile.md).
- **looks-like-but-is-not:** broker idle exit (a broker quitting itself, `server/index.js:1329`).

## If you change this

- **Hits:** which processes users lose on Bridge "Fix"; `tests/bridge-reaper.test.mjs`,
  `tests/native-host.test.mjs`.
- **Does not hit:** normal election or tool calls.

## Surfaces

| Surface | Role |
|---|---|
| native host / popup Bridge Fix | runs it |
| user | sees summary of kept / killed |

## See

- Source: `server/bridge-reaper.js:64`
