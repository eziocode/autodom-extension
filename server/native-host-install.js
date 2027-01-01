// Registers (or removes) the AutoDOM native-messaging helper,
// "com.autodom.bridge", for every installed Chromium browser and for Firefox.
//
// The helper (server/native-host.js) is what lets the extension's Bridge
// check / Fix kill stale AutoDOM servers and start a fresh one without a
// terminal. This module is the one place that knows how to register it;
// setup (server/setup), the command scripts/native-host-install.mjs and the
// npm launcher all go through it.
//
// Writes, per user (no admin needed):
//   - a launcher wrapper with the absolute node path baked in: Chrome
//     starts native hosts with a minimal PATH that lacks nvm/brew node;
//   - the host manifest into each browser's NativeMessagingHosts dir
//     (macOS/Linux), or registers it under HKCU (Windows). Firefox has a
//     folder and a registry key of its own, and names the add-on differently.
//
// Two environment overrides exist so tests never touch the real machine:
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
  mkdirSync,
  lstatSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { renameWithRetrySync } from "./app-home.js";

export const HOST_NAME = "com.autodom.bridge";
const DEFAULT_EXTENSION_ID = "kpjdffgogiajnkajnjneiboaincnaokf";
// The ID of the add-on's page at Mozilla; scripts/firefox-manifest.mjs gives the add-on the same.
export const FIREFOX_EXTENSION_ID = "aswin2kumarforme@gmail.com";

// Browser user-data roots whose presence means "this browser is installed", by the browser's id in
// setup/platform.js. The first is the one of its usual version, the others of its Beta, Dev and Canary.
const MAC_DIRS = {
  chrome: ["Google/Chrome", "Google/Chrome Beta", "Google/Chrome Dev", "Google/Chrome Canary"],
  chromium: ["Chromium"],
  brave: ["BraveSoftware/Brave-Browser"],
  edge: ["Microsoft Edge", "Microsoft Edge Beta", "Microsoft Edge Dev", "Microsoft Edge Canary"],
  arc: ["Arc/User Data"],
  vivaldi: ["Vivaldi"],
  ulaa: ["Zoho/Ulaa"],
};
// Where Ulaa keeps its data on Linux is not known: there it takes --browser-dir.
const LINUX_DIRS = {
  chrome: ["google-chrome", "google-chrome-beta", "google-chrome-unstable"],
  chromium: ["chromium"],
  brave: ["BraveSoftware/Brave-Browser"],
  edge: ["microsoft-edge", "microsoft-edge-beta", "microsoft-edge-dev"],
  vivaldi: ["vivaldi"],
};

// [{ browser, dir }]
function posixBrowsers(env, { platform, home }) {
  const mac = platform === "darwin";
  const base = mac ? join(home, "Library", "Application Support") : env.XDG_CONFIG_HOME || join(home, ".config");
  return Object.entries(mac ? MAC_DIRS : LINUX_DIRS).flatMap(([browser, dirs]) => dirs.map((d) => ({ browser, dir: join(base, d) })));
}

const WINDOWS_REGISTRY_ROOTS = {
  chrome: "HKCU\\Software\\Google\\Chrome",
  chromium: "HKCU\\Software\\Chromium",
  brave: "HKCU\\Software\\BraveSoftware\\Brave-Browser",
  edge: "HKCU\\Software\\Microsoft\\Edge",
  vivaldi: "HKCU\\Software\\Vivaldi",
  ulaa: "HKCU\\Software\\Zoho\\Ulaa",
};

// Where Firefox looks for this user's native hosts: { hosts, used: whether Firefox was ever run here },
// or null when a test redirects the folders. On Linux that is ~/.mozilla even when the profiles are in
// the newer ~/.config/mozilla or in the snap's own folder.
function firefoxPlace(env, { platform, home }) {
  if (env.AUTODOM_NATIVE_HOST_HOME || env.AUTODOM_BROWSER_DIRS !== undefined) return null;
  const mac = join(home, "Library", "Application Support");
  const [hosts, roots] =
    platform === "darwin"
      ? [join(mac, "Mozilla", "NativeMessagingHosts"), [join(mac, "Firefox"), join(mac, "Mozilla")]]
      : [
          join(home, ".mozilla", "native-messaging-hosts"),
          [join(home, ".mozilla"), join(env.XDG_CONFIG_HOME || join(home, ".config"), "mozilla"), join(home, "snap", "firefox")],
        ];
  return { hosts, used: roots.some((dir) => existsSync(dir)) };
}

function firefoxHostsDir(env, place) {
  const firefox = firefoxPlace(env, place);
  return firefox?.used ? firefox.hosts : null;
}

// A folder named by an environment override. `~` is the home folder, as in a shell.
function givenDir(dir, home) {
  return resolve(/^~(?=$|[\\/])/.test(dir) ? join(home, dir.slice(1)) : dir);
}

const FIREFOX_REGISTRY_KEY = `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${HOST_NAME}`;
const runReg = (args) => execFileSync("reg", args, { stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", windowsHide: true });

// Windows: one manifest file per kind of browser, each named by registry keys.
function windowsRegistrations(home) {
  return [
    {
      manifestPath: join(home, `${HOST_NAME}.json`),
      keys: Object.values(WINDOWS_REGISTRY_ROOTS).map((root) => `${root}\\NativeMessagingHosts\\${HOST_NAME}`),
    },
    { manifestPath: join(home, `${HOST_NAME}.firefox.json`), keys: [FIREFOX_REGISTRY_KEY], firefox: true },
  ];
}

export function browserDirs(env = process.env, { platform = process.platform, home = homedir() } = {}) {
  // A defined override wins, even when empty: empty means "no browsers".
  if (env.AUTODOM_BROWSER_DIRS !== undefined) {
    return env.AUTODOM_BROWSER_DIRS.split(delimiter).filter(Boolean).map((dir) => givenDir(dir, home));
  }
  // A redirected host home (tests) must never reach the real browsers' folders.
  if (env.AUTODOM_NATIVE_HOST_HOME) return [];
  return posixBrowsers(env, { platform, home }).map((b) => b.dir);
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
  if (env.AUTODOM_NATIVE_HOST_HOME) return givenDir(env.AUTODOM_NATIVE_HOST_HOME, home);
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
  const firefox = firefoxHostsDir({}, place);
  // On Windows the registry names files in the helper's folder.
  const manifestDirs = place.platform === "win32" ? [] : [...browserDirs({}, place).map((dir) => dirname(manifestIn(dir))), ...(firefox ? [firefox] : [])];
  return [hostHome({}, place), ...manifestDirs].find((path) => {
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

function wrapperName(platform = process.platform) {
  return platform === "win32" ? "native-host.bat" : "native-host.sh";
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

// ─── Kept from one registration to the next ──────────────────
// Setup, each npm install and a repair register anew. What the user added by hand stays until an
// uninstall: extension IDs, read back from our own manifests, and browser folders that setup does
// not know, listed in the helper's folder.

const KEPT_DIRS = "browser-dirs.json";

function keptBrowserDirs(env, helperDir) {
  if (browserFoldersOnly(env)) return []; // the helper's folder is not the test's
  try {
    const dirs = JSON.parse(readFileSync(join(helperDir, KEPT_DIRS), "utf8"));
    return dirs.filter((dir) => typeof dir === "string" && isAbsolute(dir));
  } catch {
    return [];
  }
}

function keptExtensionIds(manifests, wrapper) {
  const ids = manifests.flatMap((path) => {
    try {
      const { name, path: runs, allowed_origins: origins } = JSON.parse(readFileSync(path, "utf8"));
      if (name !== HOST_NAME || runs !== wrapper) return []; // somebody else's
      return origins.map((origin) => /^chrome-extension:\/\/([a-p]{32})\/$/.exec(origin)?.[1]).filter(Boolean);
    } catch {
      return [];
    }
  });
  return [...new Set(ids)];
}

// A browser's folder as the user gave it: absolute or with ~, and there.
function namedBrowserDir(dir, { platform, home }) {
  if (platform === "win32") throw new Error("On Windows a browser finds the helper through the registry, so a browser folder does not help");
  const path = /^~(?=$|\/)/.test(dir) ? givenDir(dir, home) : dir;
  if (!isAbsolute(path) || !statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`'${dir}' is no browser folder: give the full path of a folder that is there (on chrome://version it is the part of "Profile Path" before the last name)`);
  }
  return resolve(path);
}

// Every file and folder an install can write, by the same rules it uses. Only names them.
export function nativeHostTargets({ env = process.env, platform = process.platform, home = homedir(), extraDirs = [] } = {}) {
  const place = { platform, home };
  const helperDir = hostHome(env, place);
  if (platform === "win32") return { helperDir, manifests: windowsRegistrations(helperDir).map((r) => r.manifestPath) };
  const chromium = [...new Set([...browserDirs(env, place), ...keptBrowserDirs(env, helperDir), ...extraDirs])];
  const dirs = [...chromium.map((dir) => join(dir, "NativeMessagingHosts")), firefoxHostsDir(env, place)];
  return { helperDir, manifests: dirs.filter(Boolean).map((dir) => join(dir, `${HOST_NAME}.json`)) };
}

// ─── Single browsers ─────────────────────────────────────────

/** The id for the folders that the user named with --browser-dir. */
export const NAMED_FOLDERS = "folder";

// Every place a browser finds the helper through: { browser, manifest, key?, there, first }.
// browser: its id, or null for a folder that a test gave (AUTODOM_BROWSER_DIRS), which stands for every
// Chromium browser. there: the browser has been run. first: of its usual version.
function helperPlaces(env, place, helperDir) {
  if (place.platform === "win32") {
    const [chromium, firefox] = windowsRegistrations(helperDir);
    if (skipsRegistry(env)) return [{ browser: null, manifest: chromium.manifestPath, there: true }];
    return [
      ...Object.entries(WINDOWS_REGISTRY_ROOTS).map(([browser, root]) => ({ browser, manifest: chromium.manifestPath, key: `${root}\\NativeMessagingHosts\\${HOST_NAME}`, there: true, first: true })),
      { browser: "firefox", manifest: firefox.manifestPath, key: FIREFOX_REGISTRY_KEY, there: true, first: true },
    ];
  }
  const given = env.AUTODOM_BROWSER_DIRS !== undefined || env.AUTODOM_NATIVE_HOST_HOME;
  const known = given ? browserDirs(env, place).map((dir) => ({ browser: null, dir })) : posixBrowsers(env, place);
  const seen = new Set();
  const list = [...known, ...keptBrowserDirs(env, helperDir).map((dir) => ({ browser: NAMED_FOLDERS, dir }))].map(({ browser, dir }) => {
    const first = browser !== null && !seen.has(browser);
    seen.add(browser);
    return { browser, manifest: manifestIn(dir), there: existsSync(dir), first };
  });
  const firefox = firefoxPlace(env, place);
  return [...list, ...(firefox ? [{ browser: "firefox", manifest: join(firefox.hosts, `${HOST_NAME}.json`), there: firefox.used, first: true }] : [])];
}

const isFor = (browser) => (p) => p.browser === browser || (p.browser === null && browser !== "firefox" && browser !== NAMED_FOLDERS);

// The places of one browser to register: where it has been run, or else where its usual version will look.
function placesOf(places, browser) {
  const mine = places.filter(isFor(browser));
  const used = mine.filter((p) => p.there);
  return used.length ? used : mine.filter((p) => p.first && browser !== NAMED_FOLDERS);
}

// The manifest a browser finds there when it is ours (it names our wrapper), or null.
function ourManifest({ manifest, key }, wrapper, reg) {
  try {
    if (key) {
      // The key is there, and it names a file called like ours. Its whole path is not compared: reg.exe
      // prints in the console's code page, which damages a name such as Zoë.
      const value = /REG_SZ\s+(.+?)\s*$/m.exec(String(reg(["query", key, "/ve"]) ?? ""))?.[1];
      if (value?.split(/[\\/]/).pop() !== basename(manifest)) return null;
    }
    const data = JSON.parse(readFileSync(manifest, "utf8"));
    return data?.name === HOST_NAME && data.path === wrapper ? data : null;
  } catch {
    return null;
  }
}

/**
 * Is the helper registered for `browser`, and is it the one in `serverDir`? { state: "none" | "current"
 * | "old", wrapper, runs, targets }. runs: the server folder that the helper belongs to now, or null.
 * targets: the files or registry keys of that browser, [{ target, registered }].
 */
export function nativeHostState({ serverDir, browser, env = process.env, platform = process.platform, home = homedir(), reg = runReg }) {
  const place = { platform, home };
  const helperDir = hostHome(env, place);
  const wrapper = join(helperDir, wrapperName(platform));
  const all = helperPlaces(env, place, helperDir).filter(isFor(browser));
  const targets = placesOf(all, browser);
  const found = new Map(all.map((p) => [p, ourManifest(p, wrapper, reg)]));
  const runs = readNativeHostRegistration({ env, platform, home });
  const allowed = (m) => (browser === "firefox" ? m?.allowed_extensions?.includes(FIREFOX_EXTENSION_ID) : m?.allowed_origins?.includes(`chrome-extension://${DEFAULT_EXTENSION_ID}/`));
  const right = targets.length > 0 && targets.every((p) => allowed(found.get(p))) && runs?.hostJsExists && leadsTo(runs.hostJs) === leadsTo(join(serverDir, "native-host.js"));
  return {
    state: right ? "current" : [...found.values()].some(Boolean) ? "old" : "none",
    wrapper,
    runs: runs?.hostJsExists ? runs.serverDir : null,
    targets: targets.map((p) => ({ target: p.key ?? p.manifest, registered: Boolean(found.get(p)) })),
  };
}

// `platform`, `home` and `reg` are injectable so tests can prove each platform's paths.
// browsers: the ids to register; those that have the helper already stay and are renewed, and with an
// empty list nothing else happens. Without it: every browser that is there (scripts/native-host-install.mjs).
export function installNativeHost({
  serverDir,
  extensionIds = [],
  browserDirs: named = [],
  browsers,
  env = process.env,
  platform = process.platform,
  home: userHome = homedir(),
  reg = runReg,
}) {
  for (const id of extensionIds) {
    if (!/^[a-p]{32}$/.test(id)) throw new Error(`Invalid extension ID '${id}'`);
  }
  const place = { platform, home: userHome };
  const extraDirs = named.map((dir) => namedBrowserDir(dir, place));
  const targets = nativeHostTargets({ env, ...place, extraDirs });
  const home = targets.helperDir;
  const places = browsers ? helperPlaces(env, place, home) : [];
  guardTest([home, ...targets.manifests, ...places.map((p) => p.manifest)], env, platform === "win32" && !skipsRegistry(env) && reg === runReg);
  let chosen = null; // null: all
  const added = []; // registry keys that were not ours before
  let hadKeys = new Set();
  if (browsers) {
    for (const id of browsers) {
      if (!extraDirs.length && !placesOf(places, id).length) {
        throw new Error(`it is not known where ${id} looks for it on this system.${platform === "win32" ? "" : " Give the browser's own folder with --browser-dir"}`);
      }
    }
    const wrapper = join(home, wrapperName(platform));
    const old = places.filter((p) => p.browser === NAMED_FOLDERS ? p.there : ourManifest(p, wrapper, reg));
    hadKeys = new Set(old.map((p) => p.key));
    chosen = new Set([...old, ...browsers.flatMap((id) => placesOf(places, id))]);
    if (!chosen.size && !extraDirs.length) return { wrapper: null, extensionIds: [], registered: [] };
  }
  const kept = keptExtensionIds(targets.manifests, join(home, wrapperName(platform)));
  const ids = [...new Set([DEFAULT_EXTENSION_ID, ...kept, ...extensionIds])];
  const customDirs = [...new Set([...keptBrowserDirs(env, home), ...extraDirs])];
  // For single browsers it is all or nothing: one that fails must not change the others' helper.
  const undo = chosen ? remember([join(home, wrapperName(platform)), join(home, KEPT_DIRS), ...targets.manifests, ...[...chosen].map((p) => p.manifest)]) : null;
  try {
    return registerHelper();
  } catch (err) {
    undo?.();
    for (const key of added) {
      try {
        reg(["delete", key, "/f"]);
      } catch {
        // it names a file that is gone: the browser takes it for none
      }
    }
    throw err;
  }

  function registerHelper() {
    const wrapper = writeWrapper(home, serverDir, platform);
    if (extraDirs.length) writeFileAtomic(join(home, KEPT_DIRS), `${JSON.stringify(customDirs, null, 2)}\n`);
    const manifest = manifestJson(wrapper, { allowed_origins: ids.map((id) => `chrome-extension://${id}/`) });
    const firefoxManifest = manifestJson(wrapper, { allowed_extensions: [FIREFOX_EXTENSION_ID] });
    const registered = [];

    if (platform === "win32") {
      for (const { manifestPath, keys: all, firefox } of windowsRegistrations(home)) {
        const keys = chosen && !skipsRegistry(env) ? all.filter((key) => [...chosen].some((p) => p.key === key)) : all;
        if (!keys.length) continue;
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
            if (chosen && !hadKeys.has(key)) added.push(key);
          } catch (err) {
            if (chosen) throw new Error(`the registry key ${key} could not be written: ${err.message.split("\n")[0]}`);
          }
        }
      }
    } else {
      const register = (path, text) => {
        mkdirSync(dirname(path), { recursive: true });
        writeFileAtomic(path, text);
        registered.push(path);
      };
      if (chosen) {
        // In the order of the table, whichever was chosen or registered first.
        for (const p of places.filter((x) => chosen.has(x))) register(p.manifest, p.browser === "firefox" ? firefoxManifest : manifest);
        for (const dir of extraDirs) if (!registered.includes(manifestIn(dir))) register(manifestIn(dir), manifest);
        return { wrapper, extensionIds: ids, registered };
      }
      for (const browserDir of new Set([...browserDirs(env, place), ...customDirs])) {
        if (existsSync(browserDir)) register(manifestIn(browserDir), manifest);
      }
      const firefoxDir = firefoxHostsDir(env, place);
      if (firefoxDir) register(join(firefoxDir, `${HOST_NAME}.json`), firefoxManifest);
    }
    return { wrapper, extensionIds: ids, registered };
  }
}

// How these files are now; the function it gives puts them back, and takes away what was made since.
function remember(paths) {
  const before = [...new Set(paths)].map((path) => {
    let folder = dirname(path);
    while (!existsSync(folder)) folder = dirname(folder);
    return { path, folder, data: existsSync(path) ? readFileSync(path) : null, mode: existsSync(path) ? statSync(path).mode & 0o777 : undefined };
  });
  return () => {
    for (const { path, folder, data, mode } of before) {
      try {
        if (data) {
          if (!data.equals(readFileSync(path))) writeFileAtomic(path, data, mode);
          continue;
        }
        rmSync(path, { force: true });
        for (let dir = dirname(path); dir !== folder; dir = dirname(dir)) rmdirSync(dir);
      } catch {
        // not empty, or not writable: the rest still goes back
      }
    }
  };
}

// A test that redirects only the browser folders (AUTODOM_BROWSER_DIRS) but
// not the helper's home: its uninstall must not reach the real home folder or
// the registry, only the given browser folders.
function browserFoldersOnly(env) {
  return env.AUTODOM_BROWSER_DIRS !== undefined && !env.AUTODOM_NATIVE_HOST_HOME;
}

// Takes the helper from single browsers; the wrapper goes with the last one. Only manifests of ours.
function uninstallFrom(browsers, { env, place, reg, rm, dry }) {
  const helperDir = hostHome(env, place);
  const wrapper = join(helperDir, wrapperName(place.platform));
  const places = helperPlaces(env, place, helperDir);
  const ours = places.filter((p) => ourManifest(p, wrapper, reg));
  const gone = ours.filter((p) => browsers.some((id) => isFor(id)(p)));
  const removed = gone.map((p) => p.key ?? p.manifest);
  if (dry) return { removed };
  guardTest([helperDir, ...gone.map((p) => p.manifest)], env, place.platform === "win32" && !skipsRegistry(env) && reg === runReg);
  for (const p of gone) {
    if (p.key) reg(["delete", p.key, "/f"]);
    else rm(p.manifest, { force: true });
  }
  if (browsers.includes(NAMED_FOLDERS)) rm(join(helperDir, KEPT_DIRS), { force: true });
  if (gone.length && gone.length === ours.length && !browserFoldersOnly(env)) rm(helperDir, { recursive: true, force: true });
  return { removed };
}

// `rm` is injectable so tests can prove which paths would be removed. browsers: only from these ids;
// dry: only says what would go (with browsers).
export function uninstallNativeHost({
  browsers,
  dry = false,
  env = process.env,
  rm = rmSync,
  platform = process.platform,
  home = homedir(),
  reg = runReg,
} = {}) {
  const removed = [];
  const place = { platform, home };
  if (browsers) return uninstallFrom(browsers, { env, place, reg, rm, dry });
  const foldersOnly = browserFoldersOnly(env);
  const targets = nativeHostTargets({ env, ...place });
  guardTest([...(foldersOnly ? [] : [targets.helperDir]), ...(platform === "win32" ? [] : targets.manifests)], env,
    platform === "win32" && !foldersOnly && !skipsRegistry(env) && reg === runReg);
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
    for (const path of targets.manifests) {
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
export function readNativeHostRegistration({ env = process.env, platform = process.platform, home = homedir() } = {}) {
  try {
    const wrapper = join(hostHome(env, { platform, home }), wrapperName(platform));
    if (!existsSync(wrapper)) return null;
    const hostJs = parseWrapper(readFileSync(wrapper, "utf8"), platform);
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
// never take the helper away from another checkout that still exists. And only for browsers that had it
// ("none": there are none): which browsers get it is asked in setup. Never throws, except for
// a test let out of its folder: that is also printed, since callers go on without the helper.
export function repairNativeHostIfMissing({ serverDir, env = process.env }) {
  try {
    const current = readNativeHostRegistration({ env });
    if (current && current.hostJsExists) return "kept";
    return installNativeHost({ serverDir, env, browsers: [] }).registered.length > 0 ? "registered" : "none";
  } catch (err) {
    if (err?.code === TEST_GUARD) {
      process.stderr.write(`${err.message}\n`);
      throw err;
    }
    return "failed";
  }
}

// The add-on's ID changed with 10.0.1, and a manifest from before names the old one only. Called at
// each start of the server, so an update needs no setup. Only for a helper that runs this server's
// own folder, and only in a manifest that is there: registering stays with setup and npm. Never throws.
export function renewFirefoxManifest({ serverDir, env = process.env, platform = process.platform, home = homedir() }) {
  let renewed = false;
  try {
    const { helperDir, manifests } = nativeHostTargets({ env, platform, home });
    const wrapper = join(helperDir, wrapperName(platform));
    const runs = parseWrapper(readFileSync(wrapper, "utf8"), platform);
    if (!runs || leadsTo(runs) !== leadsTo(join(serverDir, "native-host.js"))) return false;
    for (const path of manifests) {
      let manifest;
      try {
        manifest = JSON.parse(readFileSync(path, "utf8"));
      } catch {
        continue; // not there, or damaged: the others still count
      }
      const { name, path: starts, allowed_extensions: ids } = manifest ?? {};
      if (name !== HOST_NAME || starts !== wrapper || !Array.isArray(ids) || ids.includes(FIREFOX_EXTENSION_ID)) continue;
      guardTest([path], env);
      writeFileAtomic(path, manifestJson(wrapper, { allowed_extensions: [FIREFOX_EXTENSION_ID] }));
      renewed = true;
    }
  } catch (err) {
    if (err?.code === TEST_GUARD) process.stderr.write(`${err.message}\n`);
  }
  return renewed;
}
