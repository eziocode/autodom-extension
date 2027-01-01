---
type: object
cluster: bridge
universe: live
status: verified
verified: 2027-01-01 @ 374a216a
title: "Native messaging host"
description: "com.autodom.bridge helper: lets the extension inspect, reap and (re)start the local bridge without a terminal"
entity: ../../../server/native-host.js
---

# Native messaging host

Native-messaging host `com.autodom.bridge`, implemented by `server/native-host.js`. It is a repair helper,
not the MCP server.

## Why this shape

When the bridge is wedged (orphans on the port, legacy versions that cannot self-restart), the extension has
no way to fix processes. Native messaging lets Chrome launch a local helper that lists bridge processes,
applies the reaper policy, and starts a detached `--bridge-only` broker.

## Shape

- Requests `{cmd: "version" | "browser" | "link-token" | "status" | "flush" | "ensure" | "restart", port?,
  upgrade?, origin?, challenge?, mine?}`: `handle`, `server/native-host.js`. `browser` answers `{ ok,
  version, browser }`: the name of the browser that launched the helper, or null (always null on Windows).
  `server/browser-name.js` walks the parent processes from `process.ppid` up to the first
  `<Name>.app/Contents/MacOS/` (macOS) or executable that is not a shell or runtime wrapper (Linux). The
  extension asks once, only when its own brand list says just "Chromium" (Ulaa does), and uses the answer as
  its label; see [popup](../browser-runtime/popup.md) and `_askHelperForBrowserName` in the service worker.
  `link-token {port, challenge, mine}` answers `{ok, proof, expect}`, the proofs for a link with the server
  on `port` (`linkProofs`, [ws-auth](../permissions/ws-auth.md)). The origin is the one the browser passes
  on the command line; from Firefox, which names only the add-on (`FIREFOX_EXTENSION_ID`), the add-on's own
  `origin`. Any other caller, or no running server of this user: nothing. Without the helper no browser
  links. Firefox starts the helper with `[manifest path, add-on ID]`, Chrome with its extension's origin;
  both wrappers pass arguments through. Requests are logged without the challenge; the proof is not logged.
  `version` also answers `install: { kind, root }` and `launcherVersion` (`installInfo`: `ownedInstall` of
  its own folder, and `install.json`'s `launcherVersion` or null; reads only), see
  [app-folder](app-folder.md).
- `scan`, `flush` (uses `decideReap`), `startBridgeOnly`, `restart`, `ensure`; framing 4-byte LE length +
  JSON. `startBridgeOnly` starts the broker with the parent of the server folder as its current folder
  (`cwd`, or WMI's `CurrentDirectory` on Windows), never `server/` itself, so the updater can rename
  `server/` on Windows.
- Reaching a bridge: the lock file path, `readBridgeLock(port)` and `queryBridgeStatus(port, token,
  timeoutMs = 1500)` (a `BRIDGE_STATUS` request over the bridge's WebSocket with the lock's token; `null` on
  any failure) live in `server/bridge-client.js`, shared with `autodom setup` ([app-folder](app-folder.md)).
  The helper imports them under its old names (`lockPath`, `readLock`), so its behaviour is unchanged.
- CLI: `node server/native-host.js --cli status|flush|restart|version`.
- Registered per Chromium browser, and for Firefox, by `server/native-host-install.js` (`HOST_NAME`,
  `installNativeHost`, `uninstallNativeHost`); `scripts/native-host-install.mjs` is a thin command over it
  (same flags, output, exit 2 when nothing was registered), for doing it by hand. Wrapper
  `native-host.sh` / `.bat` bakes in the node path (`stableNodePath({ env, execPath, platform })`: the first
  `node` on PATH, skipping npm's script folders `node_modules/.bin` and `node-gyp-bin`, else the running
  node, which is what an npm postinstall gets). The `.bat` (`windowsWrapperText`) is `@chcp 65001 >nul`,
  `@echo off`, then the quoted node and `native-host.js` with `%*`, CRLF, UTF-8 without a BOM, so a
  non-ASCII user name in the paths survives cmd's code page; `parseWrapper(text, platform)` reads both it
  and the older form without the `chcp` line. The module lives under `server/` so the product's updater
  keeps it current.
- Where it writes: `hostHome()` and `browserDirs()` read two env overrides, `AUTODOM_NATIVE_HOST_HOME` and
  `AUTODOM_BROWSER_DIRS` (split on the path delimiter, macOS/Linux); `~` is the home folder. A defined
  `AUTODOM_BROWSER_DIRS` wins even when empty (no browsers); with only `AUTODOM_NATIVE_HOST_HOME` set,
  `browserDirs()` is `[]`, so a redirected home never reaches real browsers. With `AUTODOM_NATIVE_HOST_HOME`
  set on Windows the registry is not touched. With only `AUTODOM_BROWSER_DIRS` set, `uninstallNativeHost({
  env, rm })` removes only the manifests in those folders: never the real `hostHome()`, and on Windows
  nothing (`rm` is injectable for tests). The wrapper and each manifest are written to a temp file and
  renamed into place (`writeFileAtomic`, retried on Windows by `renameWithRetrySync`), so a concurrent
  reader never sees a truncated wrapper.
- Firefox (`firefoxHostsDir`, `windowsRegistrations`): its own manifest with `allowed_extensions` in place
  of `allowed_origins`, in `~/Library/Application Support/Mozilla/NativeMessagingHosts` (macOS),
  `~/.mozilla/native-messaging-hosts` (Linux, even when the profiles are elsewhere) or named by
  `HKCU\Software\Mozilla\NativeMessagingHosts\com.autodom.bridge` (Windows, file
  `com.autodom.bridge.firefox.json`). On macOS and Linux only when Firefox was run there. Left out when
  either env override is set; tests pass a temporary `home` (and `platform`, `reg`) instead.
- Kept from one registration to the next, until an uninstall: extension IDs, read back from the manifests
  that name our own wrapper (`keptExtensionIds`), and browser folders given with `--browser-dir`
  (`browser-dirs.json` beside the wrapper, `keptBrowserDirs`). `autodom setup` and
  `scripts/native-host-install.mjs` take `--extension-id` and `--browser-dir`.
- Single browsers: `installNativeHost({ browsers: [ids] })` registers those, and renews the ones that have a
  manifest of ours; `[]` only renews. An id covers its Beta, Dev and Canary folders; one that was never
  started gets the folder of its usual version. `uninstallNativeHost({ browsers, dry })` takes out theirs;
  the wrapper goes with the last. For single browsers it is all or nothing (`remember` puts the files back),
  and a registry key that cannot be written is an error. Of a key's value only the file name is compared:
  `reg.exe` damages other letters than ASCII. `nativeHostState({ browser, serverDir })` says `none`, `current` or `old`.
  The id `folder` (`NAMED_FOLDERS`) is for the kept `--browser-dir` ones. Without `browsers` all that are
  there are registered (`scripts/native-host-install.mjs`). Ulaa's folder on Linux is not known.
- Guard for tests (`guardTest`): with `AUTODOM_TEST_ROOT` set, or inside `node --test`
  (`NODE_TEST_CONTEXT`), install and uninstall check every target before the first write or removal
  (`nativeHostTargets`; links and `~` resolved). The whole call is refused when one leads out of that
  folder, when no root is set, when the real registry would be used (an injected `reg` is fine), or when the
  root itself opens up a real place (`realPlaceIn`): it is or holds the account's home (`userInfo`, not
  HOME), or is, holds or lies in a folder a normal install uses. `tests/helpers/isolate.cjs`, loaded first
  by each test, makes the folder, a home and a temporary folder for the test and everything it starts, and
  removes them at the end. Real installs set neither and are not checked.
- Repair rule: `readNativeHostRegistration()` parses the wrapper (null when absent or unparseable) and
  `repairNativeHostIfMissing({serverDir})` registers only when that is null or the registered
  `native-host.js` no longer exists, and only for browsers that have a manifest of ours (`"none"`: there are none); otherwise `"kept"`. It never throws, except for `guardTest` (also
  printed to stderr). The npm postinstall renews the helper where it is registered, and `autodom setup`
  ([setup](setup.md)) registers it for the chosen browsers; an ordinary start never takes it from a checkout that still
  exists.
- Add-on ID: `FIREFOX_EXTENSION_ID` is the ID of the add-on's page at Mozilla, the same as `FIREFOX_ID` in
  `scripts/firefox-manifest.mjs`. It was another one in 10.0.0, so `server/index.js` calls
  `renewFirefoxManifest({serverDir})` at each start: when the wrapper runs this server's own folder, a
  Firefox manifest of ours that lacks the ID is rewritten with it. It registers nothing new, never takes
  the helper from another checkout and never throws.
- Extension side: `NATIVE_HOST_NAME`, `sendNativeMessage`: `extension/background/service-worker.js`;
  required permission `nativeMessaging` (`extension/manifest.json`). Each reply sets the helper state behind
  the popup's status word: `unavailable` → "missing" ("Set up AutoDOM"), anything else → "ok". A refused
  connect sends `ensure` (`_maybeEnsureBroker`; from the first refusal, at most every 30 s).

## Connected to

- **owns:** nothing persistent.
- **owned-by:** Chrome (launched per message).
- **joins:** [reaper](reaper.md), [lockfile](lockfile.md), [bridge-roles](bridge-roles.md) (`SIGUSR2`
  nudges, broker start).
- **looks-like-but-is-not:** the broker (`--bridge-only`), which it may start but is not.

## If you change this

- **Hits:** command names → SW caller (`ensure` on refusal) and popup Bridge check/Fix; install module,
  command and setup scripts (host manifest paths per OS); `tests/native-host.test.mjs`,
  `tests/native-host-install.test.mjs`, `tests/test-isolation.test.mjs`.
- **Hits (imports):** a module `native-host.js` newly imports must join the copied-file lists of
  `tests/native-host.test.mjs` and the process tests that copy `server/` file by file
  (`test-self-restart*.cjs`, `test-server-self-update.cjs`, `test-legacy-upgrade.cjs`); it already imports
  `bridge-reaper.js`, `app-home.js`, `browser-name.js`, and `bridge-client.js`. `bridge-client.js` is also
  used by [setup](setup.md): its `queryBridgeStatus` reply shape (`collectBridgeStatus`) is what setup's
  wait reads.
- **Does not hit:** MCP tool calls (never pass through it).
- **Outside the tree:** per-browser `NativeMessagingHosts/com.autodom.bridge.json` manifests (and Firefox's
  own) and the installed wrapper hold absolute paths to `server/native-host.js`; rerun
  `scripts/native-host-install.mjs` after moving it. See [effects](../../effects/CONTEXT.md).

## Surfaces

| Surface | Role |
|---|---|
| popup / Bridge check & Fix | calls |
| `autodom setup` / npm postinstall | install for the chosen browsers / renew |

## See

- Source: `server/native-host.js`, `server/native-host-install.js`, `server/bridge-client.js`
