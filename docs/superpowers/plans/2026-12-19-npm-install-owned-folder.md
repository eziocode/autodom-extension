# npm Install and AutoDOM-Owned Folder Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A user runs `npm install -g autodom && autodom setup`, adds the extension from a folder that is opened and highlighted for them, and from then on server and extension update themselves together.

**Architecture:** The npm package is a small launcher plus a copy of `server/` and `extension/`. On first run the launcher copies them into a visible folder the product owns (`~/AutoDOM`) and from then on only starts what lives there, so the existing checksum-verified updater (which swaps `server/` and `extension/` side by side) keeps both current without npm. Everything that must stay updatable — the guided setup, the native-helper registration — lives under `server/`, not in the launcher. The bridge tells the extension whether it runs from that folder; the extension proves it does by reading a marker file the bridge wrote there.

**Tech Stack:** Node 20.19+/22.12+/23+ ESM, no new runtime dependencies, Chrome MV3 service worker, `node --test` unit tests (`tests/*.test.mjs`), process tests (`server/test/*.cjs`).

**Spec:** `docs/superpowers/specs/2026-12-18-zero-setup-local-install-design.md` — this plan implements sections 1, 2, 8 and the helper-ownership part of 9. Plan 1 (sections 3–6) is merged. Plan 3 covers sections 7 and 10 and every popup display this plan only provides data for: the Config tab, the "Add AutoDOM to another browser" entry, the notice for a copy loaded from elsewhere, the "which side is older" notice, the `npm update -g autodom` notice (from `install.launcherUpdate`), the migration banner, and `autodom setup` rewriting old IDE entries.

Work on branch `feat/npm-install-owned-folder`, cut from `main` at `062ad70`.

## Global Constraints

- The product's folder is `~/AutoDOM` (`%USERPROFILE%\AutoDOM` on Windows). `AUTODOM_APP_DIR` overrides it. It holds `server/`, `extension/` and `install.json`. User data stays in `~/.autodom` (`AUTODOM_HOME`).
- The MCP entry everywhere is the command `autodom` with no arguments. The install line is exactly `npm install -g autodom && autodom setup`.
- npm package name `autodom`, bin `autodom`, version equal to `server/package.json`'s. The owner publishes by hand; release CI does not publish.
- No test, and no step an implementer runs, may write to the real home folder, the real `~/AutoDOM`, a real browser's `NativeMessagingHosts` folder or the Windows registry, or use ports 9876–9880. Tests set `AUTODOM_APP_DIR`, `AUTODOM_HOME`, `AUTODOM_NATIVE_HOST_HOME` and `AUTODOM_BROWSER_DIRS` to fresh temporary folders.
- An ordinary start repairs the native helper only when the registered path no longer exists. Installing (`npm install`, `autodom setup`, `setup.sh`) claims it.
- Running from a clone with `setup.sh` keeps working, with its absolute-path configs.
- The updater's trust rules do not change: canonical release URL, SHA-256 from `updates.json`, atomic swap with rollback.
- Tool names, schemas and behaviour do not change. `extension/manifest.json` keeps its `key`.
- A map card that cites changed code is updated in the same task; then run `python3 -I map/_tools/index.py objects/<cluster>` and `python3 -I map/_tools/links.py map`.
- Line numbers below are from `main` at `062ad70`; find by name.

## Review Focus

1. `sudo npm install -g autodom`: the postinstall step runs as root and must not create a root-owned `~/AutoDOM` or register the helper for root. → Task 3.
2. Two IDEs start `autodom` at the same instant on a machine with no `~/AutoDOM`: one complete folder, both servers start. → Task 3.
3. `~/AutoDOM` exists but is partial (no `server/index.js`, or no `extension/manifest.json`): the missing half is created, the present half is not touched. → Task 3.
4. A home path with spaces, an apostrophe or non-ASCII characters: the helper wrapper, the folder reveal and the server start all still work. → Tasks 2 and 6.
5. No Chromium browser found, no clipboard tool, no file manager (SSH, headless Linux): `autodom setup` still finishes, prints the folder path and the steps, and exits 0 with `--no-wait`. → Task 6.

---

### Task 1: The product's folder (pure helpers)

**Files:**
- Create: `server/app-home.js`
- Test: `tests/app-home.test.mjs`
- Create: `map/objects/bridge/app-folder.md`

**Interfaces:**
- Consumes: nothing.
- Produces:

```js
export function appDir(env = process.env, home = os.homedir()): string
// env.AUTODOM_APP_DIR (resolved) when set, else join(home, "AutoDOM")

export function installKind(serverDir: string, { appDir, isGit }: { appDir: string, isGit: boolean }): "owned" | "clone" | "bundle"
// "owned" when resolve(serverDir) === join(resolve(appDir), "server"); else "clone" when isGit; else "bundle"

export function readInstallRecord(dir: string): { launcherVersion: string | null, source: string | null, marker: string | null }
// from <dir>/install.json; every field null when the file is missing or unreadable

export function writeInstallRecord(dir: string, patch: { launcherVersion?: string, source?: string, marker?: string }): void
// merges into the existing record; creates dir; never throws

export function ensureInstallMarker(dir: string): string | null
// returns the record's marker, creating a 32-hex-char one when absent, and writes
// <dir>/extension/install-marker.json as {"marker": "<value>"} when that file is missing or differs.
// Returns null, writing nothing, when <dir>/extension/manifest.json does not exist.

export const MARKER_FILE = "install-marker.json";

export function launcherTooOld(launcherVersion: string | null, minLauncher: string | undefined): boolean
// true only when both are X.Y.Z strings and launcherVersion < minLauncher (numeric per part)
```

- [ ] **Step 1: Write the failing tests**

```js
// tests/app-home.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appDir, installKind, readInstallRecord, writeInstallRecord, ensureInstallMarker, MARKER_FILE, launcherTooOld } from "../server/app-home.js";

const tmp = () => mkdtempSync(join(tmpdir(), "autodom app-"));   // the space is deliberate

test("the folder is ~/AutoDOM unless AUTODOM_APP_DIR is set", () => {
  assert.equal(appDir({}, "/home/u"), join("/home/u", "AutoDOM"));
  assert.equal(appDir({ AUTODOM_APP_DIR: "/x/y" }, "/home/u"), "/x/y");
});
test("installKind tells owned, clone and bundle apart", () => {
  assert.equal(installKind("/h/AutoDOM/server", { appDir: "/h/AutoDOM", isGit: false }), "owned");
  assert.equal(installKind("/src/autodom/server", { appDir: "/h/AutoDOM", isGit: true }), "clone");
  assert.equal(installKind("/dl/autodom-8.4.0-share/server", { appDir: "/h/AutoDOM", isGit: false }), "bundle");
});
test("the install record merges and survives a bad file", () => {
  const d = tmp();
  assert.deepEqual(readInstallRecord(d), { launcherVersion: null, source: null, marker: null });
  writeInstallRecord(d, { launcherVersion: "8.5.0", source: "npm" });
  writeInstallRecord(d, { marker: "ab" });
  assert.deepEqual(readInstallRecord(d), { launcherVersion: "8.5.0", source: "npm", marker: "ab" });
  writeFileSync(join(d, "install.json"), "{oops");
  assert.deepEqual(readInstallRecord(d), { launcherVersion: null, source: null, marker: null });
});
test("the marker is created once and rewritten after the extension folder is replaced", () => {
  const d = tmp();
  assert.equal(ensureInstallMarker(d), null);                       // no extension yet
  mkdirSync(join(d, "extension")); writeFileSync(join(d, "extension", "manifest.json"), "{}");
  const m = ensureInstallMarker(d);
  assert.match(m, /^[a-f0-9]{32}$/);
  assert.deepEqual(JSON.parse(readFileSync(join(d, "extension", MARKER_FILE), "utf8")), { marker: m });
  writeFileSync(join(d, "extension", MARKER_FILE), "{}");            // an update swapped the folder
  assert.equal(ensureInstallMarker(d), m);                           // same value, file restored
  assert.deepEqual(JSON.parse(readFileSync(join(d, "extension", MARKER_FILE), "utf8")), { marker: m });
});
test("launcherTooOld", () => {
  assert.equal(launcherTooOld("8.5.0", "8.6.0"), true);
  assert.equal(launcherTooOld("8.10.0", "8.9.0"), false);        // numeric, not string, comparison
  assert.equal(launcherTooOld("8.6.0", "8.6.0"), false);
  assert.equal(launcherTooOld("8.6.0", undefined), false);
  assert.equal(launcherTooOld(null, "8.6.0"), false);
});
test("writeInstallRecord never throws", () => {
  const d = tmp(); const f = join(d, "a-file"); writeFileSync(f, "x");
  assert.doesNotThrow(() => writeInstallRecord(join(f, "sub"), { source: "npm" }));   // parent is a file
  assert.deepEqual(readInstallRecord(join(f, "sub")), { launcherVersion: null, source: null, marker: null });
  assert.equal(existsSync(join(f, "sub")), false);
});
```

- [ ] **Step 2: Run to verify they fail** — `node --test tests/app-home.test.mjs` → FAIL, module not found.
- [ ] **Step 3: Implement `server/app-home.js`** with the exports above (`node:fs`, `node:os`, `node:path`, `node:crypto` only).
- [ ] **Step 4: Run to verify they pass** — same command → PASS, 6 tests.
- [ ] **Step 5: Write the map card** `map/objects/bridge/app-folder.md` (what the folder is, its three entries, `install.json` fields, the marker, the env override; `entity: ../../../server/app-home.js`). Run the two map tools; both exit 0.
- [ ] **Step 6: Commit** — `git add server/app-home.js tests/app-home.test.mjs map/objects/bridge` · `feat: helpers for the AutoDOM-owned folder`

---

### Task 2: Native-helper registration as a module, with repair-only-when-missing

**Files:**
- Create: `server/native-host-install.js` (the logic now in `scripts/native-host-install.mjs:34-225`)
- Modify: `scripts/native-host-install.mjs` (becomes a thin command over the module: same flags, same output, same exit codes)
- Test: `tests/native-host-install.test.mjs`
- Modify: `map/objects/bridge/native-host.md`

**Interfaces:**
- Consumes: nothing from Task 1.
- Produces:

```js
export const HOST_NAME = "com.autodom.bridge";
export function hostHome(env = process.env): string
// env.AUTODOM_NATIVE_HOST_HOME when set, else the per-OS path the script uses today
export function browserDirs(env = process.env): string[]
// POSIX: env.AUTODOM_BROWSER_DIRS split on path.delimiter when set, else today's posixBrowserDirs()
export function installNativeHost({ serverDir, extensionIds = [], env = process.env }):
  { wrapper: string, extensionIds: string[], registered: string[] }
export function uninstallNativeHost({ env = process.env } = {}): { removed: string[] }
export function readNativeHostRegistration({ env = process.env } = {}):
  { wrapper: string, hostJs: string, serverDir: string, hostJsExists: boolean } | null
// parsed from the wrapper file in hostHome(); null when there is no wrapper or it cannot be parsed
export function repairNativeHostIfMissing({ serverDir, env = process.env }): "registered" | "kept" | "failed"
// registers only when readNativeHostRegistration() is null or its hostJsExists is false; never throws
```

Behaviour that must not change: wrapper contents and quoting, manifest JSON, the Windows registry roots and `reg add` calls, `stableNodePath()`, extension-id validation, exit code 2 from the script when nothing was registered. On Windows, when `AUTODOM_NATIVE_HOST_HOME` is set, the registry is not touched (tests only): `registered` lists the manifest path instead.

- [ ] **Step 1: Write the failing tests** (skip the file on `win32` with `{ skip: process.platform === "win32" }`):

```
"registers into the given browser folders only": env with AUTODOM_NATIVE_HOST_HOME=<t>/host and
    AUTODOM_BROWSER_DIRS=<t>/Chrome:<t>/Ulaa (both created), serverDir=<t>/app dir/server holding an empty native-host.js
    → registered deep-equals the two <browser>/NativeMessagingHosts/com.autodom.bridge.json paths;
      each manifest's "path" equals the wrapper; allowed_origins contains chrome-extension://kpjdffgogiajnkajnjneiboaincnaokf/
"a browser folder that does not exist is skipped": AUTODOM_BROWSER_DIRS=<t>/Missing → registered.length === 0
"the wrapper survives a path with a space and an apostrophe": serverDir=<t>/it's here/server
    → running the wrapper with /bin/sh and a native-host.js that prints process.argv[1] prints that exact path
"the registration can be read back": after install → readNativeHostRegistration() deep-equals
    { wrapper, hostJs: join(serverDir,"native-host.js"), serverDir, hostJsExists: true }
"no wrapper means no registration": fresh AUTODOM_NATIVE_HOST_HOME → null
"repair leaves a live registration alone": install for serverDir A, then repairNativeHostIfMissing({ serverDir: B })
    → "kept", and the registration still names A
"repair claims when the registered server is gone": install for A, delete A/native-host.js, repair for B
    → "registered", and the registration names B
"repair never throws": serverDir with no native-host.js → "failed"
"an invalid extension id is refused": installNativeHost({ extensionIds: ["nope"] }) throws /Invalid extension ID/
```

- [ ] **Step 2: Run to verify they fail** — `node --test tests/native-host-install.test.mjs` → FAIL, module not found.
- [ ] **Step 3: Move the logic** into `server/native-host-install.js`; make `scripts/native-host-install.mjs` import it (`../server/native-host-install.js`) and keep only argument parsing and printing.
- [ ] **Step 4: Run** — the new file → PASS, 9 tests; `node --test tests/native-host.test.mjs tests/policy-installers.test.mjs` → PASS; `node scripts/native-host-install.mjs --json` with the two env overrides pointing at temp folders prints the same JSON shape as before (`wrapper`, `extensionIds`, `registered`).
- [ ] **Step 5: Update** `map/objects/bridge/native-host.md` (where the logic lives, the two env overrides, the repair rule). Run the two map tools.
- [ ] **Step 6: Commit** — `feat: native-helper registration as a module with repair-when-missing`

---

### Task 3: The launcher and the npm package

**Files:**
- Create: `launcher/autodom.mjs` (the bin), `launcher/bootstrap.mjs`
- Create: `scripts/build-npm-package.mjs`
- Create: `launcher/README.md` (the npm page: the install line, three steps, link to the repo)
- Test: `tests/launcher-bootstrap.test.mjs`, `tests/npm-package.test.mjs`
- Create: `server/test/test-npm-launcher.cjs`; Modify: `.github/workflows/build.yml` (add it after `test-multi-browser.cjs`)
- Modify: `map/objects/bridge/app-folder.md`, `map/objects/bridge/version.md`

**Interfaces:**
- Consumes: `appDir`, `writeInstallRecord` (Task 1, imported from the package's own `server/app-home.js`); `installNativeHost`, `repairNativeHostIfMissing` (Task 2, imported from `<app>/server/native-host-install.js` at run time).
- Produces:

```js
// launcher/bootstrap.mjs
export function resolveCommand(argv: string[]):
  { kind: "setup" | "postinstall" | "version" | "help" | "server", args: string[] }
// argv[0] === "setup" → setup with the rest; "--postinstall" → postinstall; "--version" | "-v" → version;
// "--help" | "-h" → help; anything else (including no arguments) → server with every argument passed through

export async function ensureAppInstalled({ packageRoot, appDir, launcherVersion }):
  Promise<{ server: "created" | "present", extension: "created" | "present" }>
// server is "present" when <appDir>/server/index.js exists, extension when <appDir>/extension/manifest.json exists.
// A missing half is staged in <appDir>/.staging-<pid>-<random>/ then renamed into place; the server half gets
// <packageRoot>/node_modules copied to server/node_modules. A present half is never touched. Losing the rename
// race to another process counts as "present". Writes install.json { launcherVersion, source: "npm" } on every run
// where either value differs from the record (so an `npm update -g autodom` is recorded even when nothing was created).

export function shouldRunPostinstall({ uid, env }): boolean
// false when uid === 0 (sudo), when env.npm_config_global !== "true", or when env.AUTODOM_SKIP_POSTINSTALL is set

export { launcherTooOld } from "../server/app-home.js";   // defined in Task 1
```

`launcher/autodom.mjs` behaviour:

| Command | What it does |
|---|---|
| `autodom` (any server arguments) | `ensureAppInstalled`, then `repairNativeHostIfMissing` (failures ignored), then spawns `node <app>/server/index.js <args>` with inherited stdio and `AUTODOM_LAUNCHER_PID`, `AUTODOM_LAUNCHER_VERSION` in its environment; forwards SIGINT and SIGTERM, ignores SIGHUP, exits with the child's code — exactly the pattern at `server/cli.js:461-500` |
| `autodom setup …` | `ensureAppInstalled`, then runs `node <app>/server/setup/cli.js …` with inherited stdio (Task 6) and exits with its code |
| `autodom --postinstall` | when `shouldRunPostinstall`: `ensureAppInstalled` and `installNativeHost`; every error swallowed; no output; always exit 0 |
| `autodom --version` | prints `autodom <launcher version> (app <version in <app>/server/package.json or "not installed">)` |
| `autodom --help` | usage: the install line, `autodom setup`, `autodom --version` |

Nothing is written to stdout on the server path (stdout is the MCP channel). If `<app>/server/package.json` has `autodom.minLauncher` and `launcherTooOld`, the launcher writes one line to stderr: `AutoDOM: this launcher is older than the installed app needs. Run: npm update -g autodom`.

`scripts/build-npm-package.mjs [--out <dir>] [--name <npm name>]` (defaults `dist/npm`, `autodom`) writes:
- `package.json`: `name`, `version` and `engines` and `dependencies` and `license` from `server/package.json`; `type: "module"`; `bin: { "autodom": "bin/autodom.mjs" }`; `files: ["bin/", "server/", "extension/"]`; `scripts: { "postinstall": "node bin/autodom.mjs --postinstall" }`; `repository`, `description`.
- `bin/autodom.mjs`, `bin/bootstrap.mjs` (from `launcher/`), `README.md` (from `launcher/README.md`).
- `server/` without `node_modules/` and `test/`; `extension/` as `scripts/build-chrome.sh` selects it.

- [ ] **Step 1: Write the failing unit tests**

```
tests/launcher-bootstrap.test.mjs
"resolveCommand": [] → server/[]; ["--port","9877"] → server/["--port","9877"]; ["setup","--no-wait"] → setup/["--no-wait"];
    ["--postinstall"] → postinstall; ["-v"] → version; ["--help"] → help
"a first run creates both halves": packageRoot with server/index.js, server/package.json, extension/manifest.json,
    node_modules/ws/package.json; empty appDir → { server: "created", extension: "created" };
    <app>/server/index.js, <app>/server/node_modules/ws/package.json, <app>/extension/manifest.json exist;
    install.json has launcherVersion and source "npm"; no .staging-* folder is left
"a second run touches nothing": write a sentinel into <app>/server/index.js, run again → both "present", sentinel intact
"a newer launcher is recorded": run with launcherVersion "8.5.0", then again with "8.6.0" → install.json launcherVersion "8.6.0"
"a missing half is created and the present half is left alone": delete <app>/extension, sentinel in server → 
    { server: "present", extension: "created" }, sentinel intact
"two runs at once leave one complete folder": Promise.all of two ensureAppInstalled on an empty appDir → both resolve;
    exactly one of them reports server "created"; the folder is complete; no .staging-* folder is left
"postinstall is skipped under sudo, outside a global install, or when switched off":
    ({uid:0, env:{npm_config_global:"true"}}) false; ({uid:501, env:{}}) false;
    ({uid:501, env:{npm_config_global:"true", AUTODOM_SKIP_POSTINSTALL:"1"}}) false; ({uid:501, env:{npm_config_global:"true"}}) true

tests/npm-package.test.mjs  (runs the builder with --out <temp>)
"the package is named autodom and exposes the autodom command": name "autodom"; bin deep-equals { autodom: "bin/autodom.mjs" };
    version === server/package.json version; dependencies deep-equal server/package.json dependencies;
    scripts.postinstall === "node bin/autodom.mjs --postinstall"; files deep-equals ["bin/","server/","extension/"]
"it carries the server and the extension and nothing heavy": bin/autodom.mjs, bin/bootstrap.mjs, server/index.js,
    server/app-home.js, server/native-host-install.js, extension/manifest.json exist; server/node_modules and server/test do not
"--name changes only the name": --name @scope/autodom → name "@scope/autodom", bin unchanged
```

- [ ] **Step 2: Run to verify they fail** — `node --test tests/launcher-bootstrap.test.mjs tests/npm-package.test.mjs` → FAIL, modules not found.
- [ ] **Step 3: Implement** `launcher/bootstrap.mjs`, `launcher/autodom.mjs`, `scripts/build-npm-package.mjs`, `launcher/README.md`.
- [ ] **Step 4: Run to verify they pass** — same command → PASS, 11 tests.
- [ ] **Step 5: Write the process test** `server/test/test-npm-launcher.cjs` (style of `server/test/test-broker-lifecycle.cjs`; port `19921`; temp folders for `AUTODOM_APP_DIR`, `AUTODOM_HOME`, `AUTODOM_NATIVE_HOST_HOME`, `AUTODOM_BROWSER_DIRS`, and an npm prefix; `AUTODOM_AUTO_RESTART=0`, `AUTODOM_SERVER_SELF_UPDATE=0`):

```
1. node scripts/build-npm-package.mjs --out <t>/pkg; then `npm install -g --prefix <t>/prefix <t>/pkg` with HOME=<t>/home
       → exit 0; <t>/prefix/bin/autodom exists; the postinstall created <AUTODOM_APP_DIR>/server/index.js and
         registered the helper under <AUTODOM_BROWSER_DIRS>/NativeMessagingHosts (one browser folder is pre-created)
2. `autodom --version`                       → stdout matches /^autodom \d+\.\d+\.\d+ \(app \d+\.\d+\.\d+\)$/
3. start `autodom --port 19921` with piped stdio; send tools/call list_tabs as test-broker-lifecycle does;
   a fake browser links (Origin chrome-extension://kpjdffgogiajnkajnjneiboaincnaokf) and answers TOOL_CALL
       → the call returns the fake browser's result; nothing but JSON-RPC lines was written to stdout;
         a process whose command line contains <AUTODOM_APP_DIR>/server/index.js is running
4. delete <AUTODOM_APP_DIR>/extension, start a second `autodom --port 19921` → it starts; the extension folder is back
5. point the helper registration at a folder that no longer exists, start `autodom --port 19921`
       → the registration now names <AUTODOM_APP_DIR>/server
6. register the helper for another existing folder (a stand-in clone holding native-host.js), start `autodom --port 19921`
       → the registration still names the stand-in clone
```

- [ ] **Step 6: Run** — `cd server && node test/test-npm-launcher.cjs` → every check `ok`, exit 0. (Needs network for `npm install` of the package's dependencies, as CI's `npm ci` does.)
- [ ] **Step 7: Update** map cards (`app-folder.md`: launcher, bootstrap rules, postinstall guard; `version.md`: the npm package takes the server version). Run the two map tools.
- [ ] **Step 8: Commit** — `feat: autodom launcher and npm package builder`

---

### Task 4: The bridge says where it runs; the extension proves where it was loaded from

**Files:**
- Modify: `server/index.js` — `SERVER_INFO` frame (`:4276-4286`), `collectBridgeStatus`, after the successful swap in `_runSelfUpdateInBackground` (`:4721`), startup
- Modify: `server/native-host.js` — `version` reply (`:510`)
- Modify: `extension/background/service-worker.js` — `_onWsConn_SERVER_INFO` (`:4947`), `GET_STATUS` / `STATUS_UPDATE`, `_maybeAutoSelfUpdateViaBridge` (`:14481`), `_startBridgeSelfUpdate`
- Modify: `scripts/build-chrome.sh` (leave `install-marker.json` out of the zip if present)
- Test: `tests/sw-install-place.test.mjs`; extend `tests/bridge-check.test.mjs` or `tests/native-host.test.mjs` for the `version` reply
- Modify: `map/objects/bridge/app-folder.md`, `map/processes/update.md`

**Interfaces:**
- Consumes: `appDir`, `installKind`, `ensureInstallMarker`, `readInstallRecord`, `MARKER_FILE` (Task 1); `classifyInstallRoot` (`server/update-utils.js:327`).
- Produces:
  - `SERVER_INFO` gains `install: { kind: "owned" | "clone" | "bundle", root: string, marker: string | null, launcherUpdate: boolean }` (`marker` only for `owned`; `launcherUpdate` is `launcherTooOld(<launcher version>, <server/package.json autodom.minLauncher>)`, where the launcher version is `AUTODOM_LAUNCHER_VERSION` when set, else `install.json`'s `launcherVersion`; false when the kind is not `owned`).
  - `collectBridgeStatus()` gains the same `install` object without `marker`.
  - Helper `version` reply gains `install: { kind, root }` and `launcherVersion: string | null`.
  - Extension: `GET_STATUS` and `STATUS_UPDATE` gain `install: { bridge: "owned" | "clone" | "bundle" | "unknown", extension: "owned" | "elsewhere" | "unknown", launcherUpdate: boolean }`. The popup does not display any of it yet (plan 3).

Behaviour:
- The bridge works out `install` once at start. For `owned` it calls `ensureInstallMarker(root)` at start and again right after a self-update has swapped the extension folder. It never writes a marker into a clone or a share bundle.
- The extension, on `SERVER_INFO`: `install.bridge` is the frame's `kind`, or `"unknown"` for an older bridge. `install.extension` is `"unknown"` unless the bridge is `owned`; then it fetches `chrome.runtime.getURL("install-marker.json")` and is `"owned"` when the file's `marker` equals the frame's, else `"elsewhere"`.
- When `install.extension === "elsewhere"`, the extension never asks the bridge to replace the extension folder: `_maybeAutoSelfUpdateViaBridge` returns false, and a self-update it starts for the server's sake is sent with `scope: "server"`. For `"owned"` and `"unknown"` everything behaves as today.

- [ ] **Step 1: Write the failing tests** `tests/sw-install-place.test.mjs` (harness as `tests/sw-always-link.test.mjs`):

```
"an older bridge leaves the place unknown": SERVER_INFO without install → GET_STATUS.install deep-equals { bridge: "unknown", extension: "unknown" }
"a clone bridge leaves the extension unknown": install { kind: "clone", root: "/src" } → { bridge: "clone", extension: "unknown" }
"the owned folder is proven by the marker": install { kind: "owned", root: "/h/AutoDOM", marker: "abc" } and a fetch of
    chrome-extension://…/install-marker.json answering {"marker":"abc"} → { bridge: "owned", extension: "owned" }
"a copy from elsewhere is recognised": same frame; the fetch fails (404) or answers another marker → { bridge: "owned", extension: "elsewhere" }
"a copy from elsewhere is not replaced by the bridge": extension "elsewhere", auto-apply on, a newer version reported
    → no SELF_UPDATE frame was sent
"the owned copy still updates through the bridge": extension "owned", same conditions → one SELF_UPDATE frame without scope "server"
"a launcher that is too old is passed on": install { kind: "owned", root, marker: "abc", launcherUpdate: true } → GET_STATUS.install.launcherUpdate === true
```

and one bridge-side check in `server/test/test-owned-folder-update.cjs` (Task 5) that `SERVER_INFO.install.launcherUpdate` is true when `install.json` records an older `launcherVersion` than `server/package.json`'s `autodom.minLauncher`.

and one unit assertion that the helper's `version` reply carries `install.kind` and `launcherVersion` (run `server/native-host.js --cli version` with `AUTODOM_APP_DIR` set to a temp folder holding `install.json`).

- [ ] **Step 2: Run to verify they fail** — `node --test tests/sw-install-place.test.mjs` → FAIL (first test: `install` undefined).
- [ ] **Step 3: Implement** the bridge, helper, extension and build-script changes.
- [ ] **Step 4: Run** — the new file → PASS, 7 tests; `node --test tests/*.test.mjs server/test/test-update-utils.mjs` → all pass; `cd server && node test/test-multi-browser.cjs` → PASS.
- [ ] **Step 5: Update** map cards (`app-folder.md`: who writes and who reads the marker; `update.md`: the gate). Run the two map tools.
- [ ] **Step 6: Commit** — `feat: bridge reports its install, extension proves its folder`

---

### Task 5: The updater on the owned folder

**Files:**
- Create: `server/test/test-owned-folder-update.cjs`; Modify: `.github/workflows/build.yml` (add after `test-server-self-update.cjs`)
- Modify: `server/index.js` only if a check below fails
- Modify: `UPDATES.md` (the owned-folder row and the "npm is for the first install" paragraph), `map/processes/update.md`, `map/objects/bridge/update-manifest.md`

**Interfaces:**
- Consumes: the existing `SELF_UPDATE` flow (`server/index.js:4697-4900`, `server/update-utils.js`), its test hooks `AUTODOM_UPDATE_METADATA_URL` and the download-base override used by `server/test/test-server-self-update.cjs`; `ensureInstallMarker` (Task 1); `SERVER_INFO.install` (Task 4).
- Produces: nothing new for other tasks.

- [ ] **Step 1: Write the process test** in the style of `server/test/test-server-self-update.cjs` (reuse its way of building a fake release and serving `updates.json`; port `19923`; temp `AUTODOM_APP_DIR`, `AUTODOM_HOME`):

```
Setup: <app>/server and <app>/extension copied from this checkout at version V-old (rewrite the three version fields),
       <app>/server/node_modules copied from server/node_modules, <app>/install.json { launcherVersion, source: "npm", marker: M };
       a fake release of version V-new (share zip with the same lockfile) and its updates.json.
1. Start `node <app>/server/index.js --bridge-only --port 19923`; a fake browser links
       → its SERVER_INFO has install.kind "owned", install.root === <app>, install.marker === M;
         <app>/extension/install-marker.json holds M
2. The fake browser sends SELF_UPDATE (scope "all")
       → SELF_UPDATE_RESULT ok; <app>/server/package.json and <app>/extension/manifest.json are at V-new;
         <app>/install.json still has source "npm" and marker M; <app>/extension/install-marker.json holds M again;
         <app>/server/node_modules/ws exists
3. Serve a release whose share zip does not match its SHA-256, send SELF_UPDATE again
       → SELF_UPDATE_RESULT not ok; both folders still at V-new; no .autodom-update-* or backup folder left in <app>
4. The fake browser sends SELF_UPDATE with scope "server" against a newer good release
       → the server half moves to the newer version; the extension half stays where it was
5. Write install.json launcherVersion "0.0.1" and add "autodom": { "minLauncher": "99.0.0" } to <app>/server/package.json,
   restart the bridge (without AUTODOM_LAUNCHER_VERSION), relink the fake browser
       → SERVER_INFO.install.launcherUpdate === true
```

- [ ] **Step 2: Run** — `cd server && node test/test-owned-folder-update.cjs`. Expected before any change: check 2's marker assertion fails if Task 4's re-ensure is missing; everything else passes because the folder is an ordinary non-git install root. Record what failed.
- [ ] **Step 3: Fix only what the test shows** in `server/index.js` (the swap must leave `install.json` alone and re-ensure the marker). Do not change the trust rules.
- [ ] **Step 4: Run** — the new test → all `ok`; `cd server && node test/test-server-self-update.cjs && node test/test-self-restart.cjs` → PASS.
- [ ] **Step 5: Update** `UPDATES.md` and the two map cards. Run the two map tools.
- [ ] **Step 6: Commit** — `test: the updater keeps the owned folder whole`

---

### Task 6: `autodom setup`

**Files:**
- Create: `server/bridge-client.js` (move `readLock` and `queryBridgeStatus` out of `server/native-host.js:141-213`; `native-host.js` imports them — no behaviour change)
- Create: `server/setup/platform.js`, `server/setup/cli.js`
- Test: `tests/setup-platform.test.mjs`, `tests/setup-cli.test.mjs`
- Modify: `server/test/test-npm-launcher.cjs`
- Modify: `map/objects/bridge/app-folder.md`, `map/objects/bridge/native-host.md`

**Interfaces:**
- Consumes: `appDir`, `ensureInstallMarker` (Task 1); `installNativeHost` (Task 2); `ensureBroker` (`server/broker-spawn.js:92`); `collectBridgeStatus().browsers` — `Array<{ instanceId, label, state, hasWindow }>` (plan 1).
- Produces:

```js
// server/bridge-client.js
export async function readBridgeLock(port: number): Promise<{ pid, port, token, serverPath } | null>
export function queryBridgeStatus(port: number, token: string, timeoutMs = 1500): Promise<object | null>

// server/setup/platform.js — pure tables, no I/O
export const BROWSERS: Array<{ id: string, name: string, macApp?: string, winExe?: string, linuxBins?: string[] }>
// ids: chrome, edge, brave, ulaa, vivaldi, chromium, arc
export function revealCommand(platform: string, path: string): { cmd: string, args: string[] } | null
// darwin: open -R <path>; win32: explorer /select,<path>; linux: xdg-open <parent folder>; else null
export function clipboardCommand(platform: string, has: (bin: string) => boolean): { cmd: string, args: string[] } | null
// darwin: pbcopy; win32: clip; linux: wl-copy, else xclip -selection clipboard, else null
export function extensionsPageCommand(platform: string, browser: { id, macApp?, winExe?, linuxBins? }, has): { cmd, args } | null
// opens chrome://extensions in that browser; null when it cannot be done on this platform
export function detectBrowsers({ platform, exists, has }): Array<{ id, name }>

// server/setup/cli.js
export async function runSetup({ argv, env, platform, io, run, sleep, ensureBridge, status, now }): Promise<number>
// io: { log(line), ask(question) -> Promise<string>, isTTY }; run(cmd, args, { input? }) -> Promise<boolean> (true on exit 0);
// ensureBridge(port) -> Promise<void>; status(port) -> Promise<{ browsers: Array<{ label }> } | null>. Returns the exit code.
```

Flags: `--port <n>` (default 9876), `--browser <id|none>`, `--no-wait`. Commands are always run with an argument array, never through a shell string.

Flow and exact output (two-space indent; `~` stands for the home folder when the path is inside it):

```
AutoDOM setup
  ✓ Installed to ~/AutoDOM
  ✓ Helper registered for 2 browsers            | "  ! No Chromium browser found to register the helper for"
  ✓ Folder opened, path copied                  | "  ✓ Folder opened" | "  ✓ Path copied" | (neither: no line)
  ✓ Chrome extensions page opened               | "  Open this page in your browser: chrome://extensions"

  1. Turn on Developer mode (top right)
  2. Drag the highlighted "extension" folder onto the page
     (or press Load unpacked and paste: <full path of the extension folder>)

  Waiting for the extension…
  ✓ Linked: Chrome. You're done.
```

- With two or more browsers found and no `--browser`: on a TTY ask `Which browser? [1] Google Chrome  [2] Ulaa …` and open the chosen one; without a TTY open none and print the "Open this page" line.
- Waiting: `ensureBridge(port)`, note the browsers already linked, then every 1000 ms call `status(port)`; the first browser label that was not linked at the start ends the wait with the `✓ Linked` line and exit code 0. After 110 s print:

```
  The extension has not linked yet. Check:
   - Developer mode is on, and the "extension" folder from ~/AutoDOM is the one you added
   - the AutoDOM popup: "Set up AutoDOM" means the browser needs a restart to see the helper
  Run "autodom setup" again at any time.
```

  and exit with code 2. `--no-wait` skips the wait and exits 0 after the numbered steps.
- When `<app>/extension/manifest.json` is missing: print `  ✗ AutoDOM is not installed in <path>. Run: npm install -g autodom` and exit 1.

- [ ] **Step 1: Write the failing tests**

```
tests/setup-platform.test.mjs
"reveal": ("darwin","/h/Auto DOM/extension") → { cmd:"open", args:["-R","/h/Auto DOM/extension"] };
    ("win32","C:\\Users\\José\\AutoDOM\\extension") → { cmd:"explorer", args:["/select,C:\\Users\\José\\AutoDOM\\extension"] };
    ("linux","/h/AutoDOM/extension") → { cmd:"xdg-open", args:["/h/AutoDOM"] }; ("aix", x) → null
"clipboard": darwin → pbcopy; win32 → clip; linux with wl-copy → wl-copy; linux with only xclip → xclip -selection clipboard; linux with neither → null
"extensions page": ("darwin", chrome) → { cmd:"open", args:["-a","Google Chrome","chrome://extensions"] }; a browser with no entry for the platform → null
"detectBrowsers returns only what exists, in table order"

tests/setup-cli.test.mjs  (fake io collecting lines, fake run recording calls, fake status)
"the happy path prints the steps and the link": one browser found, run always true, status returns [] then [{label:"Chrome"}]
    → exit 0; lines include, in order: "AutoDOM setup", "  ✓ Installed to …", "  ✓ Folder opened, path copied",
      "  ✓ Chrome extensions page opened", "  1. Turn on Developer mode (top right)",
      "  2. Drag the highlighted \"extension\" folder onto the page", "  Waiting for the extension…", "  ✓ Linked: Chrome. You're done."
"a browser that was already linked does not end the wait": status returns [{label:"Chrome"}] from the start, then adds {label:"Ulaa"}
    → the link line names Ulaa
"nothing can be opened": no browsers, run always false, --no-wait
    → exit 0; lines include "  ! No Chromium browser found to register the helper for",
      "  Open this page in your browser: chrome://extensions", and the "(or press Load unpacked and paste: …)" line with the full path;
      no "Folder opened" line
"several browsers without a terminal": two browsers, io.isTTY false → no extensions-page command was run; the "Open this page" line is printed
"--browser picks without asking": two browsers, --browser ulaa → ask was never called; the Ulaa command was run
"no link in time": status always [] with a fake clock → exit 2; lines include "  The extension has not linked yet. Check:"
"not installed": no extension/manifest.json in the app folder → exit 1 and the "not installed" line
"commands get argument arrays": every recorded run call has args as an array and no element contains the whole command line
```

- [ ] **Step 2: Run to verify they fail** — `node --test tests/setup-platform.test.mjs tests/setup-cli.test.mjs` → FAIL, modules not found.
- [ ] **Step 3: Implement** `server/bridge-client.js` (and the import in `native-host.js`), `server/setup/platform.js`, `server/setup/cli.js` (its main wires the real `run`, `ensureBroker`, `readBridgeLock` + `queryBridgeStatus`, and `process.exit`).
- [ ] **Step 4: Run** — the two files → PASS, 12 tests; `node --test tests/native-host.test.mjs tests/bridge-check.test.mjs` → PASS.
- [ ] **Step 5: Extend the process test** `server/test/test-npm-launcher.cjs`:

```
7. `autodom setup --no-wait --browser none --port 19921` (stdout captured, PATH without clipboard or file-manager tools)
       → exit 0; stdout contains "AutoDOM setup", the full path of <AUTODOM_APP_DIR>/extension, and "Turn on Developer mode"
8. `autodom setup --browser none --port 19921`; two seconds later a fake browser links with browser.name "Chrome"
       → exit 0 and stdout contains "✓ Linked: Chrome. You're done."
```

- [ ] **Step 6: Run** — `cd server && node test/test-npm-launcher.cjs` → all `ok`.
- [ ] **Step 7: Update** map cards. Run the two map tools.
- [ ] **Step 8: Commit** — `feat: autodom setup walks the user through adding the extension`

---

### Task 7: Words, docs and the release note

**Files:**
- Modify: `extension/background/link-status.js` (`SETUP_HINT`), `tests/link-status.test.mjs`
- Modify: `INSTALL.md`, `README.md`, `UPDATES.md`, `SECURITY.md`, `CHANGELOG.md`
- Create: `docs/NPM-PUBLISH.md`
- Modify: `map/effects/CONTEXT.md`, `map/processes/release.md`, `map/CONTEXT.md`

**Interfaces:** consumes the names from Tasks 1–6; produces nothing for other tasks.

- `SETUP_HINT` becomes exactly `Run: npm install -g autodom && autodom setup`.
- `INSTALL.md` and `README.md` lead with three steps: the install line; add the extension as `autodom setup` shows; paste the MCP entry `{ "command": "autodom" }` (and the TOML and `claude mcp add autodom -- autodom` forms). The clone and `setup.sh` path moves under a "From a clone (development, fleets)" heading, unchanged in content.
- `UPDATES.md`: a row for the npm install (both halves update together from `~/AutoDOM`; npm is for the first install; `npm update -g autodom` only when the launcher itself must change); a copy of the extension loaded from another folder is updated by hand.
- `SECURITY.md`: the folder, what the postinstall step does and when it does nothing (sudo, non-global), the helper claim rule.
- `docs/NPM-PUBLISH.md` for the owner: check the name is free (`npm view autodom`), `node scripts/build-npm-package.mjs`, `npm publish dist/npm` (add `--access public` for a scoped fallback), then verify with `npm install -g autodom` in a clean prefix. States that CI does not publish. Explains `autodom.minLauncher` in `server/package.json`: set it to the first launcher version that a release needs only when the launcher itself changed in a way older launchers cannot run; leave it unset otherwise.
- `CHANGELOG.md`: one Unreleased entry.
- `map/effects/CONTEXT.md`: two "outside the tree" rows — users' `~/AutoDOM` folders (layout, `install.json`, marker) and IDE configs that name the command `autodom`; one "inside the tree" row for changing the folder layout. `map/processes/release.md`: the manual npm step. `map/CONTEXT.md`: a name-collision row for "launcher" (npm bin) vs "wrapper" (helper script) vs `server/cli.js` (the older `npx autodom-server` entry).

- [ ] **Step 1: Change the test** in `tests/link-status.test.mjs` that pins `SETUP_HINT` to expect the new text; run it → FAIL.
- [ ] **Step 2: Change `SETUP_HINT`**; run `node --test tests/link-status.test.mjs tests/sw-always-link.test.mjs` → PASS.
- [ ] **Step 3: Write the docs and map changes.** Run `python3 -I map/_tools/links.py map` → 0 broken.
- [ ] **Step 4: Commit** — `docs: lead with the npm install and the owned folder`

---

### Task 8: Whole-change verification

**Files:** none new.

- [ ] **Step 1: Run everything CI runs**, one process test at a time, in `build.yml`'s order (including the two new ones): the syntax check, the manifest check, `test-wsauth.mjs`, the unit suite, every process test, `node scripts/codemode-bench/bench.mjs --check`, `bash scripts/build-chrome.sh` (then delete the untracked `dist/`), `python3 -I map/_tools/links.py map`. Expected: every command exits 0.
- [ ] **Step 2: Package check.** `node scripts/build-npm-package.mjs --out <temp>` then `npm pack --dry-run` in that folder: the file list contains `bin/autodom.mjs`, `server/index.js`, `extension/manifest.json`, and no `node_modules`, `test/`, `install-marker.json` or `.DS_Store`.
- [ ] **Step 3: Re-anchor map line citations** changed by this branch (`server/index.js`, `server/native-host.js`, `extension/background/service-worker.js`): for each card citing those files, re-verify and correct the numbers, as the pass after plan 1 did.
- [ ] **Step 4: Commit** anything steps 1–3 changed.

**Handed to the owner (cannot be automated here):** a real `npm install -g` from the built folder into the real home, `autodom setup` with a real browser on macOS (and Windows if available), one real update from the previous release, and the publish itself.
