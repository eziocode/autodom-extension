// Registers (or removes) the AutoDOM native-messaging helper,
// "com.autodom.bridge", for every installed Chromium browser and for Firefox.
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
//     (macOS/Linux), or registers it under HKCU (Windows). Firefox has a
//     folder and a registry key of its own, and names the add-on differently.
//
// Two environment overrides choose other folders (both accept ~):
//   AUTODOM_NATIVE_HOST_HOME  where the wrapper (and Windows manifest) go
//   AUTODOM_BROWSER_DIRS      browser user-data roots, split on path.delimiter
//                             (macOS/Linux only)
// With either one set, Firefox is left out: its folder is not a browser root.
// Tests of Firefox pass a temporary `home` instead.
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
import { homedir, userInfo } from "node:os";
import { delimiter, dirname, join, relative, resolve, sep } from "node:path";
import { renameWithRetrySync } from "./app-home.js";

export const HOST_NAME = "com.autodom.bridge";
const DEFAULT_EXTENSION_ID = "kpjdffgogiajnkajnjneiboaincnaokf";
// scripts/firefox-manifest.mjs gives the add-on this ID.
export const FIREFOX_EXTENSION_ID = "autodom@eziocode.github.io";

// Browser user-data roots whose presence means "this browser is installed".
function posixBrowserDirs(env, { platform, home }) {
  if (platform === "darwin") {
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

// Where Firefox looks for this user's native hosts, or null when Firefox was
// never run here. On Linux that is ~/.mozilla even when the profiles are in the
// newer ~/.config/mozilla or in the snap's own folder.
function firefoxHostsDir(env, { platform, home }) {
  if (env.AUTODOM_NATIVE_HOST_HOME || env.AUTODOM_BROWSER_DIRS !== undefined) return null;
  const mac = join(home, "Library", "Application Support");
  const [hosts, roots] =
    platform === "darwin"
      ? [join(mac, "Mozilla", "NativeMessagingHosts"), [join(mac, "Firefox"), join(mac, "Mozilla")]]
      : [
          join(home, ".mozilla", "native-messaging-hosts"),
          [join(home, ".mozilla"), join(env.XDG_CONFIG_HOME || join(home, ".config"), "mozilla"), join(home, "snap", "firefox")],
        ];
  return roots.some((dir) => existsSync(dir)) ? hosts : null;
}

const FIREFOX_REGISTRY_KEY = `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${HOST_NAME}`;
const runReg = (args) => execFileSync("reg", args, { stdio: "ignore" });

// Windows: one manifest file per kind of browser, each named by registry keys.
function windowsRegistrations(home) {
  return [
    {
      manifestPath: join(home, `${HOST_NAME}.json`),
      keys: WINDOWS_REGISTRY_ROOTS.map((root) => `${root}\\NativeMessagingHosts\\${HOST_NAME}`),
    },
    { manifestPath: join(home, `${HOST_NAME}.firefox.json`), keys: [FIREFOX_REGISTRY_KEY], firefox: true },
  ];
}

// A path from the environment: absolute, without "..", and with ~ as the home folder.
function givenPath(path, home) {
  return resolve(path.replace(/^~(?=$|[\\/])/, () => home));
}

export function browserDirs(env = process.env, { platform = process.platform, home = homedir() } = {}) {
  // A defined override wins, even when empty: empty means "no browsers".
  if (env.AUTODOM_BROWSER_DIRS !== undefined) {
    return env.AUTODOM_BROWSER_DIRS.split(delimiter).filter(Boolean).map((dir) => givenPath(dir, home));
  }
  // A redirected host home (tests) must never reach the real browsers' folders.
  if (env.AUTODOM_NATIVE_HOST_HOME) return [];
  return posixBrowserDirs(env, { platform, home });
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

export function hostHome(env = process.env, { platform = process.platform, home = homedir() } = {}) {
  if (env.AUTODOM_NATIVE_HOST_HOME) return givenPath(env.AUTODOM_NATIVE_HOST_HOME, home);
  if (platform === "win32") {
    return join(
      env.LOCALAPPDATA || join(home, "AppData", "Local"),
      "AutoDOM",
      "native-host",
    );
  }
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", "AutoDOM", "native-host");
  }
  return join(
    env.XDG_CONFIG_HOME || join(home, ".config"),
    "autodom",
    "native-host",
  );
}

const manifestIn = (browserDir) => join(browserDir, "NativeMessagingHosts", `${HOST_NAME}.json`);

// Every manifest file outside the helper's own folder: one per Chromium browser, and Firefox's.
function manifestPaths(env, place) {
  if (place.platform === "win32") return []; // the registry names files in the helper's folder
  const firefox = firefoxHostsDir(env, place);
  return [...browserDirs(env, place).map(manifestIn), ...(firefox ? [join(firefox, `${HOST_NAME}.json`)] : [])];
}

// Where a path really leads: links resolved, also when its last parts do not exist yet.
// null for a link to nothing: writing there would create what it names. `native` gives the
// names as they are on disk, whatever the letter case they were asked for in.
function leadsTo(path) {
  for (let known = path; ; known = dirname(known)) {
    try {
      return join(realpathSync.native(known), relative(known, path));
    } catch {
      if (lstatSync(known, { throwIfNoEntry: false }) || dirname(known) === known) return null;
    }
  }
}

const TEST_GUARD = "AUTODOM_TEST_GUARD";
const guardError = (message) => Object.assign(new Error(`${message} Nothing was changed.`), { code: TEST_GUARD });

// The real location a test folder would open up, or undefined: it is or holds the home of the
// account (HOME may be redirected), or it is, holds or lies in a place a normal install uses.
function realPlaceIn(root) {
  let home;
  try {
    home = userInfo().homedir;
  } catch {
    return undefined; // an account without an entry has no home to protect
  }
  const place = { platform: process.platform, home };
  const holds = (outer, inner) => inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
  if (holds(root, leadsTo(home) ?? home)) return home;
  return [hostHome({}, place), ...manifestPaths({}, place).map(dirname)].find((path) => {
    const real = leadsTo(path) ?? path;
    return holds(root, real) || holds(real, root);
  });
}

// Called before the first write or removal, with every path that could be touched; also by
// link-auth.js for the tokens. `what`: what a test without a folder of its own must not do.
// registry: whether the real Windows registry would be used.
export function guardTest(paths, env = process.env, registry = false, what = "register the native helper on this machine") {
  // Both count, so an `env` handed in cannot widen the limit of the process itself.
  const roots = [process.env.AUTODOM_TEST_ROOT, env.AUTODOM_TEST_ROOT].filter(Boolean);
  if (roots.length === 0) {
    if (!env.NODE_TEST_CONTEXT && !process.env.NODE_TEST_CONTEXT) return; // a real install
    throw guardError(`A test must not ${what}: load tests/helpers/isolate.cjs, which sets AUTODOM_TEST_ROOT.`);
  }
  for (const root of new Set(roots)) {
    const real = realpathSync.native(root);
    const place = realPlaceIn(real);
    if (place) throw guardError(`AUTODOM_TEST_ROOT must be a folder of the test's own: ${root} opens up ${place}.`);
    for (const path of paths) {
      if (!leadsTo(path)?.startsWith(real + sep)) {
        throw guardError(`A test must not touch ${path}: it is outside the test folder ${real}.`);
      }
    }
  }
  if (registry) {
    throw guardError("A test must not touch the registry: set AUTODOM_NATIVE_HOST_HOME, and the registry is left alone.");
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

function writeWrapper(dir, serverDir, platform) {
  const hostJs = join(serverDir, "native-host.js");
  if (!existsSync(hostJs)) throw new Error(`native-host.js not found in ${serverDir}`);
  mkdirSync(dir, { recursive: true });
  if (platform === "win32") {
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

// caller: which extensions the browser lets start the helper.
function manifestJson(wrapperPath, caller) {
  return JSON.stringify(
    {
      name: HOST_NAME,
      description: "AutoDOM bridge helper — inspect, flush and restart local AutoDOM servers",
      path: wrapperPath,
      type: "stdio",
      ...caller,
    },
    null,
    2,
  ) + "\n";
}

// `platform`, `home` and `reg` are injectable so tests can prove each platform's paths.
export function installNativeHost({
  serverDir,
  extensionIds = [],
  env = process.env,
  platform = process.platform,
  home: userHome = homedir(),
  reg = runReg,
}) {
  const ids = [...new Set([DEFAULT_EXTENSION_ID, ...extensionIds])];
  for (const id of ids) {
    if (!/^[a-p]{32}$/.test(id)) throw new Error(`Invalid extension ID '${id}'`);
  }
  const place = { platform, home: userHome };
  const home = hostHome(env, place);
  guardTest([home, ...manifestPaths(env, place)], env, platform === "win32" && !skipsRegistry(env) && reg === runReg);
  const wrapper = writeWrapper(home, serverDir, platform);
  const manifest = manifestJson(wrapper, { allowed_origins: ids.map((id) => `chrome-extension://${id}/`) });
  const firefoxManifest = manifestJson(wrapper, { allowed_extensions: [FIREFOX_EXTENSION_ID] });
  const registered = [];

  if (platform === "win32") {
    for (const { manifestPath, keys, firefox } of windowsRegistrations(home)) {
      if (skipsRegistry(env)) {
        if (firefox) continue;
        writeFileAtomic(manifestPath, manifest);
        registered.push(manifestPath);
        continue;
      }
      writeFileAtomic(manifestPath, firefox ? firefoxManifest : manifest);
      for (const key of keys) {
        try {
          reg(["add", key, "/ve", "/t", "REG_SZ", "/d", manifestPath, "/f"]);
          registered.push(key);
        } catch {}
      }
    }
  } else {
    const register = (path, text) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileAtomic(path, text);
      registered.push(path);
    };
    for (const browserDir of browserDirs(env, place)) {
      if (existsSync(browserDir)) register(manifestIn(browserDir), manifest);
    }
    const firefoxDir = firefoxHostsDir(env, place);
    if (firefoxDir) register(join(firefoxDir, `${HOST_NAME}.json`), firefoxManifest);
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
export function uninstallNativeHost({
  env = process.env,
  rm = rmSync,
  platform = process.platform,
  home = homedir(),
  reg = runReg,
} = {}) {
  const removed = [];
  const place = { platform, home };
  const foldersOnly = browserFoldersOnly(env);
  const registry = platform === "win32" && !foldersOnly && !skipsRegistry(env) && reg === runReg;
  guardTest([...(foldersOnly ? [] : [hostHome(env, place)]), ...manifestPaths(env, place)], env, registry);
  if (platform === "win32") {
    if (foldersOnly) {
      // Windows registers through the registry and the helper home, never
      // through browser folders: nothing of a test's to remove.
    } else if (skipsRegistry(env)) {
      const manifestPath = join(hostHome(env, place), `${HOST_NAME}.json`);
      if (existsSync(manifestPath)) removed.push(manifestPath);
    } else {
      for (const key of windowsRegistrations(hostHome(env, place)).flatMap((r) => r.keys)) {
        try {
          reg(["delete", key, "/f"]);
          removed.push(key);
        } catch {}
      }
    }
  } else {
    for (const path of manifestPaths(env, place)) {
      if (existsSync(path)) {
        rm(path, { force: true });
        removed.push(path);
      }
    }
  }
  if (!foldersOnly) rm(hostHome(env, place), { recursive: true, force: true });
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
// never take the helper away from another checkout that still exists. Never throws, except for
// a test let out of its folder: that is also printed, since callers go on without the helper.
export function repairNativeHostIfMissing({ serverDir, env = process.env }) {
  try {
    const current = readNativeHostRegistration({ env });
    if (current && current.hostJsExists) return "kept";
    const res = installNativeHost({ serverDir, env });
    return res.registered.length > 0 ? "registered" : "failed";
  } catch (err) {
    if (err?.code === TEST_GUARD) {
      process.stderr.write(`${err.message}\n`);
      throw err;
    }
    return "failed";
  }
}
