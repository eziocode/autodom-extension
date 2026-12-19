---
type: object
cluster: bridge
universe: live
status: verified
verified: 2026-12-19 @ 70f93e1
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
  `handle`, `server/native-host.js:504-530` (header at `:16` omits `ensure`). `version` also
  answers `install: { kind, root }` and `launcherVersion` (`installInfo`: the `installKind` of its
  own folder against the real path of `appDir()`, and `install.json`'s `launcherVersion` or null;
  reads only), see [app-folder](app-folder.md).
- `scan` (`:215`), `flush` (`:381`, uses `decideReap`), `startBridgeOnly` (`:428`),
  `restart` (`:460`), `ensure` (`:492`); framing 4-byte LE length + JSON (`:537`, `:546`).
- CLI: `node server/native-host.js --cli status|flush|restart|version`.
- Registered per Chromium browser by `server/native-host-install.js` (`HOST_NAME`, `installNativeHost`,
  `uninstallNativeHost`); `scripts/native-host-install.mjs` is a thin command over it (same flags,
  output, exit 2 when nothing was registered), run from `setup.sh` / `setup.ps1`. Wrapper
  `native-host.sh` / `.bat` bakes in the node path. The module lives under `server/` so the
  product's updater keeps it current.
- Where it writes: `hostHome()` and `browserDirs()` read two env overrides, `AUTODOM_NATIVE_HOST_HOME`
  and `AUTODOM_BROWSER_DIRS` (split on the path delimiter, macOS/Linux). Tests set both to temporary
  folders. A defined `AUTODOM_BROWSER_DIRS` wins even when empty (no browsers); with only
  `AUTODOM_NATIVE_HOST_HOME` set, `browserDirs()` is `[]`, so a redirected home never reaches real
  browsers. With `AUTODOM_NATIVE_HOST_HOME` set on Windows the registry is not touched. The wrapper
  and each manifest are written to a temp file and renamed into place, so a concurrent reader never
  sees a truncated wrapper.
- Repair rule: `readNativeHostRegistration()` parses the wrapper (null when absent or unparseable) and
  `repairNativeHostIfMissing({serverDir})` registers only when that is null or the registered
  `native-host.js` no longer exists; otherwise `"kept"`. It never throws. Installing claims the
  helper; an ordinary start never takes it from a checkout that still exists.
- Extension side: `NATIVE_HOST_NAME`, `sendNativeMessage`:
  `extension/background/service-worker.js:14983-15015`; required permission `nativeMessaging`
  (`extension/manifest.json:24`). Each reply sets the helper state behind the popup's status
  word: `unavailable` → "missing" ("Set up AutoDOM"), anything else → "ok". A refused connect
  sends `ensure` (`_maybeEnsureBroker`, `:13839`; from the first refusal, at most every 30 s).

## Connected to

- **owns:** nothing persistent.
- **owned-by:** Chrome (launched per message).
- **joins:** [reaper](reaper.md), [lockfile](lockfile.md), [bridge-roles](bridge-roles.md)
  (`SIGUSR2` nudges, broker start).
- **looks-like-but-is-not:** the broker (`--bridge-only`), which it may start but is not.

## If you change this

- **Hits:** command names → SW caller (`ensure` on refusal) and popup Bridge check/Fix; install module,
  command and setup scripts (host manifest paths per OS); `tests/native-host.test.mjs`,
  `tests/native-host-install.test.mjs`.
- **Does not hit:** MCP tool calls (never pass through it).
- **Outside the tree:** per-browser `NativeMessagingHosts/com.autodom.bridge.json` manifests and the installed wrapper hold absolute paths to `server/native-host.js`; rerun `scripts/native-host-install.mjs` after moving it. See [effects](../../effects/CONTEXT.md).

## Surfaces

| Surface | Role |
|---|---|
| popup / Bridge check & Fix | calls |
| setup scripts | install |

## See

- Source: `server/native-host.js:504`, `server/native-host-install.js`
