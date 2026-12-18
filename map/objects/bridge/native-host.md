---
type: object
cluster: bridge
universe: live
status: verified
verified: 2026-12-18 @ 63944f8
title: "Native messaging host"
description: "com.autodom.bridge helper: lets the extension inspect, reap and (re)start the local bridge without a terminal"
entity: ../../../server/native-host.js
---

# Native messaging host

Native-messaging host `com.autodom.bridge`, implemented by `server/native-host.js`. It is a
repair helper, not the MCP server.

## Why this shape

When the bridge is wedged (orphans on the port, legacy versions that cannot self-restart), the
extension has no way to fix processes. Native messaging lets Chrome launch a local helper that
lists bridge processes, applies the reaper policy, and starts a detached `--bridge-only` broker.

## Shape

- Requests `{cmd: "version" | "status" | "flush" | "ensure" | "restart", port?, upgrade?}`:
  `handle`, `server/native-host.js:504-530` (header at `:16` omits `ensure`).
- `scan` (`:215`), `flush` (`:381`, uses `decideReap`), `startBridgeOnly` (`:428`),
  `restart` (`:460`), `ensure` (`:492`); framing 4-byte LE length + JSON (`:537`, `:546`).
- CLI: `node server/native-host.js --cli status|flush|restart|version`.
- Installed per Chromium browser by `scripts/native-host-install.mjs` (host name `:34`), run from
  `setup.sh` / `setup.ps1`; wrapper `native-host.sh` / `.bat` bakes in the node path.
- Extension side: `NATIVE_HOST_NAME`, `sendNativeMessage`:
  `extension/background/service-worker.js:15008-15040`; required permission `nativeMessaging`
  (`extension/manifest.json:24`). Each reply sets the helper state behind the popup's status
  word: `unavailable` → "missing" ("Set up AutoDOM"), anything else → "ok". A refused connect
  sends `ensure` (`_maybeEnsureBroker`, `:13850`; from the first refusal, at most every 30 s).

## Connected to

- **owns:** nothing persistent.
- **owned-by:** Chrome (launched per message).
- **joins:** [reaper](reaper.md), [lockfile](lockfile.md), [bridge-roles](bridge-roles.md)
  (`SIGUSR2` nudges, broker start).
- **looks-like-but-is-not:** the broker (`--bridge-only`), which it may start but is not.

## If you change this

- **Hits:** command names → SW caller (`ensure` on refusal) and popup Bridge check/Fix; install script and setup
  scripts (host manifest paths per OS); `tests/native-host.test.mjs`.
- **Does not hit:** MCP tool calls (never pass through it).
- **Outside the tree:** per-browser `NativeMessagingHosts/com.autodom.bridge.json` manifests and the installed wrapper hold absolute paths to `server/native-host.js`; rerun `scripts/native-host-install.mjs` after moving it. See [effects](../../effects/CONTEXT.md).

## Surfaces

| Surface | Role |
|---|---|
| popup / Bridge check & Fix | calls |
| setup scripts | install |

## See

- Source: `server/native-host.js:504`
