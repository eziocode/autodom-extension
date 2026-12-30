// Registers (or removes) the AutoDOM native-messaging helper,
// "com.autodom.bridge", for every installed Chromium browser.
//
// The helper (server/native-host.js) is what lets the extension's Bridge
// check / Fix kill stale AutoDOM servers and start a fresh one without a
// terminal. This module is the one place that knows how to register it; the
// command scripts/native-host-install.mjs, setup.sh / setup.ps1 and the npm
// launcher all go through it.
//
// Writes, per user (no admin needed):
//   - a launcher wrapper with the absolute node path baked in: Chrome
//     starts native hosts with a minimal PATH that lacks nvm/brew node;
//   - the host manifest into each browser's NativeMessagingHosts dir
//     (macOS/Linux), or registers it under HKCU (Windows).
//
// Two environment overrides choose other folders (both accept ~):
//   AUTODOM_NATIVE_HOST_HOME  where the wrapper (and Windows manifest) go
//   AUTODOM_BROWSER_DIRS      browser user-data roots, split on path.delimiter
//                             (macOS/Linux only)
//
// Under test (AUTODOM_TEST_ROOT set, or run by `node --test`) every path must lead
// into AUTODOM_TEST_ROOT, or nothing is written or removed at all. Tests get that
// folder from tests/helpers/isolate.cjs.

import { execFileSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, relative, resolve, sep } from "node:path";
import { renameWithRetrySync } from "./app-home.js";

export const HOST_NAME = "com.autodom.bridge";
const DEFAULT_EXTENSION_ID = "kpjdffgogiajnkajnjneiboaincnaokf";

// Browser user-data roots whose presence means "this browser is installed".
function posixBrowserDirs(env) {
  const home = homedir();
  if (process.platform === "darwin") {
    const base = join(home, "Library", "Application Support");
    return [
      "Google/Chrome",
      "Google/Chrome Beta",
      "Google/Chrome Dev",
      "Google/Chrome Canary",
      "Chromium",
      "BraveSoftware/Brave-Browser",
      "Microsoft Edge",
      "Microsoft Edge Beta",
      "Microsoft Edge Dev",
      "Microsoft Edge Canary",
      "Arc/User Data",
      "Vivaldi",
      "Zoho/Ulaa",
    ].map((d) => join(base, d));
  }
  const cfg = env.XDG_CONFIG_HOME || join(home, ".config");
  return [
    "google-chrome",
    "google-chrome-beta",
    "google-chrome-unstable",
    "chromium",
    "BraveSoftware/Brave-Browser",
    "microsoft-edge",
    "microsoft-edge-beta",
    "microsoft-edge-dev",
    "vivaldi",
  ].map((d) => join(cfg, d));
}

const WINDOWS_REGISTRY_ROOTS = [
  "HKCU\\Software\\Google\\Chrome",
  "HKCU\\Software\\Chromium",
  "HKCU\\Software\\BraveSoftware\\Brave-Browser",
  "HKCU\\Software\\Microsoft\\Edge",
  "HKCU\\Software\\Vivaldi",
  "HKCU\\Software\\Zoho\\Ulaa",
];

// A path from the environment: absolute, without "..", and with ~ as the home folder.
function givenPath(path) {
  return resolve(path.replace(/^~(?=$|[\\/])/, () => homedir()));
}

export function browserDirs(env = process.env) {
  // A defined override wins, even when empty: empty means "no browsers".
  if (env.AUTODOM_BROWSER_DIRS !== undefined) {
    return env.AUTODOM_BROWSER_DIRS.split(delimiter).filter(Boolean).map(givenPath);
  }
  // A redirected host home (tests) must never reach the real browsers' folders.
  if (env.AUTODOM_NATIVE_HOST_HOME) return [];
  return posixBrowserDirs(env);
}

// Write to a temporary file in the same folder, then rename into place, so a
// concurrent reader sees the old file or the new one, never an empty one. On
// Windows the rename is retried while a scanner or a browser holds the file.
function writeFileAtomic(path, data, mode) {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, data);
    if (mode !== undefined) chmodSync(tmp, mode);
    renameWithRetrySync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export function hostHome(env = process.env) {
  if (env.AUTODOM_NATIVE_HOST_HOME) return givenPath(env.AUTODOM_NATIVE_HOST_HOME);
  if (process.platform === "win32") {
    return join(
      env.LOCALAPPDATA || join(homedir(), "AppData", "Local"),
      "AutoDOM",
      "native-host",
    );
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "AutoDOM", "native-host");
  }
  return join(
    env.XDG_CONFIG_HOME || join(homedir(), ".config"),
    "autodom",
    "native-host",
  );
}

const manifestIn = (browserDir) => join(browserDir, "NativeMessagingHosts", `${HOST_NAME}.json`);

// Where a path really leads: links resolved, also when its last parts do not exist yet.
// null for a link to nothing: writing there would create what it names.
function leadsTo(path) {
  for (let known = path; ; known = dirname(known)) {
    try {
      return join(realpathSync(known), relative(known, path));
    } catch {
      if (lstatSync(known, { throwIfNoEntry: false }) || dirname(known) === known) return null;
    }
  }
}

// Called before the first write or removal, with every path that could be touched.
function guardTest(paths, env) {
  // Both count, so an `env` handed in cannot widen the limit of the process itself.
  const roots = [process.env.AUTODOM_TEST_ROOT, env.AUTODOM_TEST_ROOT].filter(Boolean);
  if (roots.length === 0) {
    if (!env.NODE_TEST_CONTEXT && !process.env.NODE_TEST_CONTEXT) return; // a real install
    throw new Error("A test must not register the native helper on this machine: load tests/helpers/isolate.cjs, which sets AUTODOM_TEST_ROOT. Nothing was changed.");
  }
  for (const root of new Set(roots)) {
    const real = realpathSync(root);
    for (const path of paths) {
      if (!leadsTo(path)?.startsWith(real + sep)) {
        throw new Error(`A test must not touch ${path}: it is outside the test folder ${real}. Nothing was changed.`);
      }
    }
  }
  if (process.platform === "win32" && !skipsRegistry(env)) {
    throw new Error("A test must not touch the registry: set AUTODOM_NATIVE_HOST_HOME, and the registry is left alone. Nothing was changed.");
  }
}

// Tests redirect the Windows host folder; the registry must stay untouched then.
function skipsRegistry(env) {
  return Boolean(env.AUTODOM_NATIVE_HOST_HOME);
}

// PATH entries npm adds while it runs a package script: a project's
// node_modules/.bin (which may hold a `node` package's shim) and npm's own
// node-gyp-bin. A `node` found there is gone once the script ends.
const NPM_SCRIPT_DIR = /node_modules[\\/]\.bin|node-gyp-bin/;

// Prefer the `node` found on PATH (e.g. /opt/homebrew/bin/node, a stable
// symlink) over process.execPath, which resolves to a version-pinned Cellar
// path that disappears on the next `brew upgrade`. npm's script folders are
// skipped; when none stable remains (an npm postinstall, npm_lifecycle_event
// set, or no node on PATH at all) the running node is used.
export function stableNodePath({ env = process.env, execPath = process.execPath, platform = process.platform } = {}) {
  const exe = platform === "win32" ? "node.exe" : "node";
  for (const dir of (env.PATH || env.Path || "").split(delimiter)) {
    if (!dir || NPM_SCRIPT_DIR.test(dir)) continue;
    const candidate = join(dir, exe);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return execPath;
}

function wrapperName() {
  return process.platform === "win32" ? "native-host.bat" : "native-host.sh";
}

// The Windows wrapper. cmd reads a .bat in the console's code page, so a
// path with a non-ASCII user name (C:\Users\Zoë\...) breaks unless the first
// line switches to UTF-8 (65001); the file is written as UTF-8 without a BOM
// (a BOM would be read as part of the first command). `@` keeps that line
// silent and `@echo off` still silences the rest.
export function windowsWrapperText(nodePath, hostJs) {
  return `@chcp 65001 >nul\r\n@echo off\r\n"${nodePath}" "${hostJs}" %*\r\n`;
}

function writeWrapper(dir, serverDir) {
  const hostJs = join(serverDir, "native-host.js");
  if (!existsSync(hostJs)) throw new Error(`native-host.js not found in ${serverDir}`);
  mkdirSync(dir, { recursive: true });
  if (process.platform === "win32") {
    const path = join(dir, "native-host.bat");
    writeFileAtomic(path, windowsWrapperText(stableNodePath(), hostJs));
    return path;
  }
  const path = join(dir, "native-host.sh");
  const q = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
  writeFileAtomic(
    path,
    `#!/bin/sh\n# Generated by AutoDOM setup — re-run setup to refresh.\nexec ${q(stableNodePath())} ${q(hostJs)} "$@"\n`,
    0o755,
  );
  return path;
}

function manifestJson(wrapperPath, extensionIds) {
  return JSON.stringify(
    {
      name: HOST_NAME,
      description: "AutoDOM bridge helper — inspect, flush and restart local AutoDOM servers",
      path: wrapperPath,
      type: "stdio",
      allowed_origins: extensionIds.map((id) => `chrome-extension://${id}/`),
    },
    null,
    2,
  ) + "\n";
}

export function installNativeHost({ serverDir, extensionIds = [], env = process.env }) {
  const ids = [...new Set([DEFAULT_EXTENSION_ID, ...extensionIds])];
  for (const id of ids) {
    if (!/^[a-p]{32}$/.test(id)) throw new Error(`Invalid extension ID '${id}'`);
  }
  const home = hostHome(env);
  guardTest([home, ...browserDirs(env).map(manifestIn)], env);
  const wrapper = writeWrapper(home, serverDir);
  const manifest = manifestJson(wrapper, ids);
  const registered = [];

  if (process.platform === "win32") {
    const manifestPath = join(home, `${HOST_NAME}.json`);
    writeFileAtomic(manifestPath, manifest);
    if (skipsRegistry(env)) {
      registered.push(manifestPath);
    } else {
      for (const root of WINDOWS_REGISTRY_ROOTS) {
        const key = `${root}\\NativeMessagingHosts\\${HOST_NAME}`;
        try {
          execFileSync("reg", ["add", key, "/ve", "/t", "REG_SZ", "/d", manifestPath, "/f"], {
            stdio: "ignore",
          });
          registered.push(key);
        } catch {}
      }
    }
  } else {
    for (const browserDir of browserDirs(env)) {
      if (!existsSync(browserDir)) continue;
      const path = manifestIn(browserDir);
      mkdirSync(dirname(path), { recursive: true });
      writeFileAtomic(path, manifest);
      registered.push(path);
    }
  }
  return { wrapper, extensionIds: ids, registered };
}

// A test that redirects only the browser folders (AUTODOM_BROWSER_DIRS) but
// not the helper's home: its uninstall must not reach the real home folder or
// the registry, only the given browser folders.
function browserFoldersOnly(env) {
  return env.AUTODOM_BROWSER_DIRS !== undefined && !env.AUTODOM_NATIVE_HOST_HOME;
}

// `rm` is injectable so tests can prove which paths would be removed.
export function uninstallNativeHost({ env = process.env, rm = rmSync } = {}) {
  const removed = [];
  const foldersOnly = browserFoldersOnly(env);
  guardTest([...(foldersOnly ? [] : [hostHome(env)]), ...browserDirs(env).map(manifestIn)], env);
  if (process.platform === "win32") {
    if (foldersOnly) {
      // Windows registers through the registry and the helper home, never
      // through browser folders: nothing of a test's to remove.
    } else if (skipsRegistry(env)) {
      const manifestPath = join(hostHome(env), `${HOST_NAME}.json`);
      if (existsSync(manifestPath)) removed.push(manifestPath);
    } else {
      for (const root of WINDOWS_REGISTRY_ROOTS) {
        const key = `${root}\\NativeMessagingHosts\\${HOST_NAME}`;
        try {
          execFileSync("reg", ["delete", key, "/f"], { stdio: "ignore" });
          removed.push(key);
        } catch {}
      }
    }
  } else {
    for (const browserDir of browserDirs(env)) {
      const path = manifestIn(browserDir);
      if (existsSync(path)) {
        rm(path, { force: true });
        removed.push(path);
      }
    }
  }
  if (!foldersOnly) rm(hostHome(env), { recursive: true, force: true });
  return { removed };
}

// Reads one POSIX shell word starting at `i`: runs of '...' joined by \' .
function readShellWord(s, i) {
  let out = "";
  let any = false;
  while (i < s.length) {
    if (s[i] === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) return null;
      out += s.slice(i + 1, end);
      i = end + 1;
      any = true;
    } else if (s[i] === "\\" && s[i + 1] === "'") {
      out += "'";
      i += 2;
      any = true;
    } else break;
  }
  return any ? { word: out, next: i } : null;
}

// The native-host.js a wrapper's text runs, or null. The Windows form is
// matched on any line, so a wrapper with or without the chcp line reads back.
export function parseWrapper(text, platform = process.platform) {
  if (platform === "win32") {
    const m = /^"([^"\r\n]+)" "([^"\r\n]+)" %\*\s*$/m.exec(text);
    return m ? m[2] : null;
  }
  const line = text.split("\n").find((l) => l.startsWith("exec "));
  if (!line) return null;
  const node = readShellWord(line, "exec ".length);
  if (!node || line[node.next] !== " ") return null;
  const host = readShellWord(line, node.next + 1);
  return host ? host.word : null;
}

// What the installed wrapper points at, or null when there is no wrapper or it
// cannot be parsed.
export function readNativeHostRegistration({ env = process.env } = {}) {
  try {
    const wrapper = join(hostHome(env), wrapperName());
    if (!existsSync(wrapper)) return null;
    const hostJs = parseWrapper(readFileSync(wrapper, "utf8"));
    if (!hostJs) return null;
    return {
      wrapper,
      hostJs,
      serverDir: dirname(hostJs),
      hostJsExists: existsSync(hostJs),
    };
  } catch {
    return null;
  }
}

// Registers only when nothing usable is registered: an ordinary start must
// never take the helper away from another checkout that still exists.
export function repairNativeHostIfMissing({ serverDir, env = process.env }) {
  try {
    const current = readNativeHostRegistration({ env });
    if (current && current.hostJsExists) return "kept";
    const res = installNativeHost({ serverDir, env });
    return res.registered.length > 0 ? "registered" : "failed";
  } catch {
    return "failed";
  }
}
