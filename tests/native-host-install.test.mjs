// Native-helper registration module (server/native-host-install.js).
// Every test points AUTODOM_NATIVE_HOST_HOME and AUTODOM_BROWSER_DIRS, or `home`,
// at fresh temporary folders, so nothing here touches the real home folder, a real
// browser's NativeMessagingHosts folder or the Windows registry. The installer
// refuses anything outside helpers/isolate.cjs's folder.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  FIREFOX_EXTENSION_ID,
  HOST_NAME,
  browserDirs,
  hostHome,
  installNativeHost,
  nativeHostState,
  nativeHostTargets,
  parseWrapper,
  readNativeHostRegistration,
  renewFirefoxManifest,
  repairNativeHostIfMissing,
  stableNodePath,
  uninstallNativeHost,
  windowsWrapperText,
} from "../server/native-host-install.js";
import { FIREFOX_ID } from "../scripts/firefox-manifest.mjs";
import { freePort } from "./helpers/free-port.mjs";

const opts = { skip: process.platform === "win32" };
const DEFAULT_ID = "kpjdffgogiajnkajnjneiboaincnaokf";

function sandbox(t, { browsers = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "autodom-nhi-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dirs = browsers.map((b) => join(root, b));
  for (const d of dirs) mkdirSync(d, { recursive: true });
  const env = {
    ...process.env,
    AUTODOM_NATIVE_HOST_HOME: join(root, "host"),
    AUTODOM_BROWSER_DIRS: dirs.join(delimiter),
  };
  return { root, env };
}

function makeServerDir(root, ...parts) {
  const serverDir = join(root, ...parts);
  mkdirSync(serverDir, { recursive: true });
  writeFileSync(join(serverDir, "native-host.js"), "");
  return serverDir;
}

test("registers into the given browser folders only", opts, (t) => {
  const { root, env } = sandbox(t, { browsers: ["Chrome", "Ulaa"] });
  const serverDir = makeServerDir(root, "app dir", "server");
  const res = installNativeHost({ serverDir, env });
  const expected = ["Chrome", "Ulaa"].map((b) =>
    join(root, b, "NativeMessagingHosts", `${HOST_NAME}.json`),
  );
  assert.deepEqual(res.registered, expected);
  for (const p of expected) {
    const manifest = JSON.parse(readFileSync(p, "utf8"));
    assert.equal(manifest.path, res.wrapper);
    assert.ok(manifest.allowed_origins.includes(`chrome-extension://${DEFAULT_ID}/`));
  }
});

test("a browser folder that does not exist is skipped", opts, (t) => {
  const { root, env } = sandbox(t);
  env.AUTODOM_BROWSER_DIRS = join(root, "Missing");
  const serverDir = makeServerDir(root, "server");
  const res = installNativeHost({ serverDir, env });
  assert.equal(res.registered.length, 0);
});

test("the wrapper survives a path with a space and an apostrophe", opts, (t) => {
  const { root, env } = sandbox(t, { browsers: ["Chrome"] });
  const serverDir = join(root, "it's here", "server");
  mkdirSync(serverDir, { recursive: true });
  writeFileSync(join(serverDir, "native-host.js"), "process.stdout.write(process.argv[1]);");
  const { wrapper } = installNativeHost({ serverDir, env });
  const out = execFileSync("/bin/sh", [wrapper], { encoding: "utf8" });
  assert.equal(out, join(serverDir, "native-host.js"));
});

test("the registration can be read back", opts, (t) => {
  const { root, env } = sandbox(t, { browsers: ["Chrome"] });
  const serverDir = makeServerDir(root, "it's here", "server");
  const { wrapper } = installNativeHost({ serverDir, env });
  assert.deepEqual(readNativeHostRegistration({ env }), {
    wrapper,
    hostJs: join(serverDir, "native-host.js"),
    serverDir,
    hostJsExists: true,
  });
});

test("no wrapper means no registration", opts, (t) => {
  const { env } = sandbox(t);
  assert.equal(readNativeHostRegistration({ env }), null);
});

test("repair leaves a live registration alone", opts, (t) => {
  const { root, env } = sandbox(t, { browsers: ["Chrome"] });
  const a = makeServerDir(root, "A", "server");
  const b = makeServerDir(root, "B", "server");
  installNativeHost({ serverDir: a, env });
  assert.equal(repairNativeHostIfMissing({ serverDir: b, env }), "kept");
  assert.equal(readNativeHostRegistration({ env }).serverDir, a);
});

test("repair claims when the registered server is gone", opts, (t) => {
  const { root, env } = sandbox(t, { browsers: ["Chrome"] });
  const a = makeServerDir(root, "A", "server");
  const b = makeServerDir(root, "B", "server");
  installNativeHost({ serverDir: a, env });
  rmSync(join(a, "native-host.js"));
  assert.equal(repairNativeHostIfMissing({ serverDir: b, env }), "registered");
  const reg = readNativeHostRegistration({ env });
  assert.equal(reg.serverDir, b);
  assert.equal(reg.hostJsExists, true);
});

test("repair never throws", opts, (t) => {
  const { root, env } = sandbox(t, { browsers: ["Chrome"] });
  const empty = join(root, "empty", "server");
  mkdirSync(empty, { recursive: true });
  const gone = makeServerDir(root, "gone", "server");
  installNativeHost({ serverDir: gone, env });
  rmSync(gone, { recursive: true });
  assert.equal(repairNativeHostIfMissing({ serverDir: empty, env }), "failed");
});

test("an empty browser list means no browsers", opts, (t) => {
  const { root, env } = sandbox(t);
  env.AUTODOM_BROWSER_DIRS = "";
  const serverDir = makeServerDir(root, "server");
  assert.deepEqual(browserDirs(env), []);
  assert.equal(installNativeHost({ serverDir, env }).registered.length, 0);
});

test("a redirected host home never reaches real browsers", opts, (t) => {
  const { root, env } = sandbox(t);
  delete env.AUTODOM_BROWSER_DIRS;
  assert.ok(!("AUTODOM_BROWSER_DIRS" in env));
  assert.deepEqual(browserDirs(env), []);
  const serverDir = makeServerDir(root, "server");
  assert.equal(installNativeHost({ serverDir, env }).registered.length, 0);
});

test("the wrapper is replaced, not truncated", opts, (t) => {
  const { root, env } = sandbox(t, { browsers: ["Chrome"] });
  const write = (dir) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "native-host.js"), "process.stdout.write(process.argv[1]);");
    return dir;
  };
  const a = write(join(root, "A", "server"));
  const b = write(join(root, "B", "server"));
  const first = installNativeHost({ serverDir: a, env });
  const wrapperIno = statSync(first.wrapper).ino;
  const manifestPath = first.registered[0];
  const manifestIno = statSync(manifestPath).ino;
  const second = installNativeHost({ serverDir: b, env });
  assert.notEqual(statSync(second.wrapper).ino, wrapperIno);
  assert.notEqual(statSync(manifestPath).ino, manifestIno);
  assert.deepEqual(readdirSync(env.AUTODOM_NATIVE_HOST_HOME), ["native-host.sh"]);
  assert.deepEqual(readdirSync(join(root, "Chrome", "NativeMessagingHosts")), [
    `${HOST_NAME}.json`,
  ]);
  assert.equal(statSync(second.wrapper).mode & 0o777, 0o755);
  const out = execFileSync("/bin/sh", [second.wrapper], { encoding: "utf8" });
  assert.equal(out, join(b, "native-host.js"));
});

// ─── Windows wrapper text (pure: runs on every platform) ─────

const WIN_NODE = "C:\\Program Files\\nodejs\\node.exe";
const WIN_HOST = "C:\\Users\\Zoë Ångström\\AutoDOM\\server\\native-host.js";

test("the Windows wrapper switches cmd to UTF-8 on its first line", () => {
  const text = windowsWrapperText(WIN_NODE, WIN_HOST);
  const lines = text.split("\r\n");
  assert.equal(lines[0], "@chcp 65001 >nul");
  assert.equal(lines[1], "@echo off");
  assert.equal(lines[2], `"${WIN_NODE}" "${WIN_HOST}" %*`);
  assert.equal(text, `@chcp 65001 >nul\r\n@echo off\r\n"${WIN_NODE}" "${WIN_HOST}" %*\r\n`);
  assert.notEqual(text.charCodeAt(0), 0xfeff, "no byte-order mark");
});

test("the Windows wrapper is read back, with or without the code-page line", () => {
  assert.equal(parseWrapper(windowsWrapperText(WIN_NODE, WIN_HOST), "win32"), WIN_HOST);
  // A wrapper an earlier version wrote.
  assert.equal(parseWrapper(`@echo off\r\n"${WIN_NODE}" "${WIN_HOST}" %*\r\n`, "win32"), WIN_HOST);
});

// ─── The node the wrapper names ──────────────────────────────

function nodeIn(root, ...parts) {
  const dir = join(root, ...parts);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "node");
  writeFileSync(file, "#!/bin/sh\n");
  chmodSync(file, 0o755);
  return { dir, file };
}

test("stableNodePath skips npm's script folders on PATH", opts, (t) => {
  const root = mkdtempSync(join(tmpdir(), "autodom-nhi-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const local = nodeIn(root, "proj", "node_modules", ".bin");
  const gyp = nodeIn(root, "npm", "node-gyp-bin");
  const stable = nodeIn(root, "usr", "bin");
  const PATH = [local.dir, gyp.dir, stable.dir].join(delimiter);
  assert.equal(stableNodePath({ env: { PATH }, execPath: "/exec/node" }), stable.file);
  // During an npm lifecycle script with nothing stable left: the running node.
  const npmOnly = [local.dir, gyp.dir].join(delimiter);
  assert.equal(
    stableNodePath({ env: { PATH: npmOnly, npm_lifecycle_event: "postinstall" }, execPath: "/exec/node" }),
    "/exec/node",
  );
  assert.equal(stableNodePath({ env: { PATH: "" }, execPath: "/exec/node" }), "/exec/node");
  // A Windows-style separator inside an entry is recognised too.
  assert.equal(
    stableNodePath({ env: { PATH: [join(root, "a\\node_modules\\.bin"), stable.dir].join(delimiter) }, execPath: "/exec/node" }),
    stable.file,
  );
});

// ─── A test-only uninstall ───────────────────────────────────

test("an uninstall aimed at test browser folders never removes the real helper home", opts, (t) => {
  const { root, env } = sandbox(t, { browsers: ["Chrome"] });
  const serverDir = makeServerDir(root, "server");
  installNativeHost({ serverDir, env });
  const manifest = join(root, "Chrome", "NativeMessagingHosts", `${HOST_NAME}.json`);
  assert.ok(existsSync(manifest));

  const testEnv = { ...env };
  delete testEnv.AUTODOM_NATIVE_HOST_HOME; // only the browser folders are redirected
  const realHome = hostHome(testEnv); // the default one, here in the temporary home
  const removed = [];
  // The spy removes only what lies inside this test's folder; anything else is recorded, never touched.
  const rm = (path, options) => {
    removed.push(path);
    if (path.startsWith(root)) rmSync(path, options);
  };
  const res = uninstallNativeHost({ env: testEnv, rm });
  assert.ok(!removed.includes(realHome), `the real helper home was passed to the remover: ${realHome}`);
  assert.ok(removed.every((p) => p.startsWith(root)), removed.join("\n"));
  assert.deepEqual(res.removed, [manifest]);
  assert.equal(existsSync(manifest), false);
});

test("an ordinary uninstall still removes the helper home", opts, (t) => {
  const { root, env } = sandbox(t, { browsers: ["Chrome"] });
  installNativeHost({ serverDir: makeServerDir(root, "server"), env });
  uninstallNativeHost({ env });
  assert.equal(existsSync(env.AUTODOM_NATIVE_HOST_HOME), false);
});

test("an invalid extension id is refused", opts, (t) => {
  const { root, env } = sandbox(t, { browsers: ["Chrome"] });
  const serverDir = makeServerDir(root, "server");
  assert.throws(
    () => installNativeHost({ serverDir, extensionIds: ["nope"], env }),
    /Invalid extension ID/,
  );
});

// ─── Firefox ─────────────────────────────────────────────────

// No override set: the paths a real setup uses, under a temporary home.
function homeWith(t, ...folders) {
  const home = mkdtempSync(join(tmpdir(), "autodom-nhi-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const f of folders) mkdirSync(join(home, f), { recursive: true });
  return { home, serverDir: makeServerDir(home, "server") };
}
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const FIREFOX_PLACES = {
  darwin: ["Library/Application Support/Firefox", "Library/Application Support/Mozilla/NativeMessagingHosts"],
  linux: [".mozilla/firefox", ".mozilla/native-messaging-hosts"],
};

test("the add-on ID is the one in the Firefox manifest", () => {
  assert.equal(FIREFOX_EXTENSION_ID, FIREFOX_ID);
});

for (const [platform, [profiles, hosts]] of Object.entries(FIREFOX_PLACES)) {
  test(`Firefox gets its own manifest in ${hosts} (${platform})`, opts, (t) => {
    const { home, serverDir } = homeWith(t, profiles);
    const place = { env: {}, home, platform };
    const { wrapper, registered } = installNativeHost({ serverDir, ...place });
    const path = join(home, hosts, `${HOST_NAME}.json`);
    assert.deepEqual(registered, [path]);
    const manifest = readJson(path);
    assert.deepEqual(manifest.allowed_extensions, [FIREFOX_ID]);
    assert.equal("allowed_origins" in manifest, false);
    assert.equal(manifest.name, HOST_NAME);
    assert.equal(manifest.type, "stdio");
    assert.equal(manifest.path, wrapper);
    assert.ok(wrapper.startsWith(home));

    assert.deepEqual(uninstallNativeHost(place).removed, [path]);
    assert.equal(existsSync(path), false);
  });
}

// What 10.0.0 wrote: its add-on had another ID.
const ID_OF_10_0_0 = "autodom@eziocode.github.io";

for (const [platform, [profiles, hosts]] of [...Object.entries(FIREFOX_PLACES), ["win32", [".", "AutoDOM/native-host"]]]) {
  test(`a manifest from 10.0.0 gets the new add-on ID when the server starts (${platform})`, opts, (t) => {
    const { home, serverDir } = homeWith(t, profiles, "Library/Application Support/Google/Chrome");
    const place = { env: platform === "win32" ? { LOCALAPPDATA: home } : {}, home, platform };
    installNativeHost({ serverDir, ...place, reg: () => {} });
    const path = join(home, hosts, platform === "win32" ? `${HOST_NAME}.firefox.json` : `${HOST_NAME}.json`);
    const now = readFileSync(path, "utf8");
    const old = now.replace(FIREFOX_ID, ID_OF_10_0_0);
    assert.notEqual(old, now);

    assert.equal(renewFirefoxManifest({ serverDir, ...place }), false, "a current one stays as it is");
    writeFileSync(path, old);
    const other = makeServerDir(home, "other", "server");
    assert.equal(renewFirefoxManifest({ serverDir: other, ...place }), false, "the helper is another checkout's");
    assert.equal(readFileSync(path, "utf8"), old);
    assert.equal(renewFirefoxManifest({ serverDir, ...place }), true);
    assert.equal(readFileSync(path, "utf8"), now, "only the ID has changed");

    // A damaged manifest of another browser, which comes first, does not keep Firefox's from it.
    const [first] = nativeHostTargets({ ...place }).manifests;
    assert.notEqual(first, path);
    for (const damaged of ["{ half", "null", ""]) {
      mkdirSync(dirname(first), { recursive: true });
      writeFileSync(first, damaged);
      writeFileSync(path, old);
      assert.equal(renewFirefoxManifest({ serverDir, ...place }), true, JSON.stringify(damaged));
      assert.equal(readFileSync(path, "utf8"), now);
      assert.equal(readFileSync(first, "utf8"), damaged, "and it is left as it is");
    }

    for (const text of [old.replace(HOST_NAME, "com.other"), old.replace("native-host.", "mine."), "not JSON"]) {
      writeFileSync(path, text);
      assert.equal(renewFirefoxManifest({ serverDir, ...place }), false);
      assert.equal(readFileSync(path, "utf8"), text, "somebody else's");
    }
    rmSync(path);
    assert.equal(renewFirefoxManifest({ serverDir, ...place }), false);
    assert.equal(existsSync(path), false, "registering anew is for setup");
  });
}

test("starting the server renews a manifest from 10.0.0", opts, async (t) => {
  const [profiles, hosts] = FIREFOX_PLACES[process.platform];
  const { home } = homeWith(t, profiles, "tmp");
  const { AUTODOM_NATIVE_HOST_HOME: _helper, AUTODOM_BROWSER_DIRS: _browsers, XDG_CONFIG_HOME: _config, ...rest } = process.env;
  const env = { ...rest, HOME: home, CFFIXED_USER_HOME: home, AUTODOM_HOME: join(home, ".autodom"), TMPDIR: join(home, "tmp"), AUTODOM_TEST_ROOT: home };
  const serverDir = fileURLToPath(new URL("../server", import.meta.url));
  installNativeHost({ serverDir, env, home });
  const path = join(home, hosts, `${HOST_NAME}.json`);
  const now = readFileSync(path, "utf8");
  writeFileSync(path, now.replace(FIREFOX_ID, ID_OF_10_0_0));
  const server = spawn(process.execPath, [join(serverDir, "index.js"), "--port", String(await freePort())], { env, stdio: ["pipe", "ignore", "ignore"] });
  t.after(() => server.kill("SIGKILL"));
  for (const end = Date.now() + 20000; readFileSync(path, "utf8") !== now && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
  assert.equal(readFileSync(path, "utf8"), now);
});

test("without Firefox nothing is made for it", opts, (t) => {
  for (const platform of ["darwin", "linux"]) {
    const { home, serverDir } = homeWith(t);
    assert.deepEqual(installNativeHost({ serverDir, env: {}, home, platform }).registered, []);
    assert.equal(existsSync(join(home, ".mozilla")), false);
    assert.equal(existsSync(join(home, "Library", "Application Support", "Mozilla")), false);
  }
});

test("a Firefox profile in the newer Linux folder counts too, and the manifest stays in ~/.mozilla", opts, (t) => {
  const { home, serverDir } = homeWith(t, ".config/mozilla/firefox");
  const { registered } = installNativeHost({ serverDir, env: {}, home, platform: "linux" });
  assert.deepEqual(registered, [join(home, ".mozilla", "native-messaging-hosts", `${HOST_NAME}.json`)]);
});

test("Chromium manifests are unchanged next to Firefox's", opts, (t) => {
  const { home, serverDir } = homeWith(t, "Library/Application Support/Google/Chrome", "Library/Application Support/Firefox");
  const { registered, wrapper } = installNativeHost({ serverDir, env: {}, home, platform: "darwin" });
  assert.equal(registered.length, 2);
  assert.deepEqual(readJson(registered[0]), {
    name: HOST_NAME,
    description: "AutoDOM bridge helper — inspect, flush and restart local AutoDOM servers",
    path: wrapper,
    type: "stdio",
    allowed_origins: [`chrome-extension://${DEFAULT_ID}/`],
  });
});

test("a test's redirected folders never reach the real Firefox folder", opts, (t) => {
  const { root, env } = sandbox(t, { browsers: ["Chrome"] });
  mkdirSync(join(root, FIREFOX_PLACES.darwin[0]), { recursive: true });
  const one = (over) => ({ ...env, ...over });
  const { AUTODOM_BROWSER_DIRS: _dirs, ...homeOnly } = env;
  for (const e of [one({}), homeOnly]) {
    const { registered } = installNativeHost({ serverDir: makeServerDir(root, "server"), env: e, home: root, platform: "darwin" });
    assert.ok(registered.every((p) => !p.includes("Mozilla")), registered.join("\n"));
  }
});

test("Windows registers Firefox under HKCU\\Software\\Mozilla, with a manifest of its own", opts, (t) => {
  const { home, serverDir } = homeWith(t);
  const calls = [];
  const place = { env: { LOCALAPPDATA: home }, home, platform: "win32", reg: (args) => calls.push(args) };
  const { registered, wrapper } = installNativeHost({ serverDir, ...place });
  const key = `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${HOST_NAME}`;
  assert.ok(registered.includes(key), registered.join("\n"));
  const valueOf = (k) => calls.find((a) => a[0] === "add" && a[1] === k)?.[6];
  assert.deepEqual(readJson(valueOf(key)).allowed_extensions, [FIREFOX_ID]);
  assert.equal("allowed_origins" in readJson(valueOf(key)), false);
  const chrome = readJson(valueOf(`HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`));
  assert.deepEqual(chrome.allowed_origins, [`chrome-extension://${DEFAULT_ID}/`]);
  assert.equal("allowed_extensions" in chrome, false);
  assert.match(readFileSync(wrapper, "utf8"), /native-host\.js" %\*\r\n$/, "the caller argument reaches the helper");

  calls.length = 0;
  assert.ok(uninstallNativeHost(place).removed.includes(key));
  assert.ok(calls.some((a) => a[0] === "delete" && a[1] === key));
  assert.equal(existsSync(join(home, "AutoDOM", "native-host")), false);
});

// ─── Kept from one registration to the next ──────────────────
// `autodom setup`, each npm install and a repair all register anew.

const FORK_ID = "abcdefghijklmnopabcdefghijklmnop";
const idsIn = (path) => JSON.parse(readFileSync(path, "utf8")).allowed_origins.map((o) => o.slice("chrome-extension://".length, -1));
const manifestAt = (dir) => join(dir, "NativeMessagingHosts", `${HOST_NAME}.json`);

test("an extension ID given once is still there after the next registration", opts, (t) => {
  const { root, env } = sandbox(t, { browsers: ["Chrome", "Edge"] });
  const serverDir = makeServerDir(root, "server");
  installNativeHost({ serverDir, env, extensionIds: [FORK_ID] });
  // Another server folder, as after a move; the helper's own folder is the same.
  const again = installNativeHost({ serverDir: makeServerDir(root, "app", "server"), env });
  assert.deepEqual(again.extensionIds, [DEFAULT_ID, FORK_ID]);
  for (const browser of ["Chrome", "Edge"]) assert.deepEqual(idsIn(manifestAt(join(root, browser))), [DEFAULT_ID, FORK_ID], browser);
  uninstallNativeHost({ env });
  assert.deepEqual(installNativeHost({ serverDir, env }).extensionIds, [DEFAULT_ID], "gone with an uninstall");
});

test("only valid IDs are kept, and only from a registration of our own", opts, (t) => {
  const { root, env } = sandbox(t, { browsers: ["Chrome"] });
  const serverDir = makeServerDir(root, "server");
  installNativeHost({ serverDir, env });
  const path = manifestAt(join(root, "Chrome"));
  const written = JSON.parse(readFileSync(path, "utf8"));
  const put = (over) => writeFileSync(path, typeof over === "string" ? over : JSON.stringify({ ...written, ...over }));
  const origins = [`chrome-extension://${FORK_ID}/`, "chrome-extension://*/", "https://evil.test/", `chrome-extension://${"z".repeat(32)}/`, 7];
  put({ allowed_origins: origins });
  assert.deepEqual(installNativeHost({ serverDir, env }).extensionIds, [DEFAULT_ID, FORK_ID]);
  for (const over of [{ path: "/elsewhere/native-host.sh", allowed_origins: origins }, { name: "com.other", allowed_origins: origins }, { allowed_origins: "x" }, "not JSON"]) {
    put(over);
    assert.deepEqual(installNativeHost({ serverDir, env }).extensionIds, [DEFAULT_ID], JSON.stringify(over).slice(0, 80));
  }
});

test("a browser folder given once is registered then and later, and cleaned up", opts, (t) => {
  const { root, env } = sandbox(t, { browsers: ["Chrome"] });
  const serverDir = makeServerDir(root, "server");
  const own = join(root, "my browser");
  mkdirSync(own);
  const first = installNativeHost({ serverDir, env, browserDirs: [own], extensionIds: [FORK_ID] });
  assert.deepEqual(first.registered, [manifestAt(join(root, "Chrome")), manifestAt(own)]);
  rmSync(manifestAt(own));
  assert.ok(installNativeHost({ serverDir, env }).registered.includes(manifestAt(own)), "without naming it again");
  assert.deepEqual(idsIn(manifestAt(own)), [DEFAULT_ID, FORK_ID]);
  assert.equal(installNativeHost({ serverDir, env, browserDirs: [own] }).registered.length, 2, "once, also when named twice");
  assert.ok(uninstallNativeHost({ env }).removed.includes(manifestAt(own)));
  assert.deepEqual(installNativeHost({ serverDir, env }).registered, [manifestAt(join(root, "Chrome"))], "forgotten with an uninstall");
});

test("a browser folder has to be there when it is named, and may be gone later", opts, (t) => {
  const { root, env } = sandbox(t);
  const serverDir = makeServerDir(root, "server");
  const file = join(root, "file");
  writeFileSync(file, "");
  for (const dir of [join(root, "nowhere"), file, "", "relative/dir"]) {
    assert.throws(() => installNativeHost({ serverDir, env, browserDirs: [dir] }), /browser folder/, dir);
    assert.equal(existsSync(join(root, "host")), false, "nothing was written");
  }
  const own = join(root, "own");
  mkdirSync(own);
  installNativeHost({ serverDir, env, browserDirs: [own] });
  rmSync(own, { recursive: true });
  assert.deepEqual(installNativeHost({ serverDir, env }).registered, []);
  assert.equal(existsSync(own), false, "and is not made again");
});

test("the test guard holds for a named browser folder too", opts, (t) => {
  const { root, env } = sandbox(t);
  const outside = "/usr/share";
  assert.throws(() => installNativeHost({ serverDir: makeServerDir(root, "server"), env, browserDirs: [outside] }), /outside the test folder/);
});

test("Windows finds the helper by the registry: a browser folder is refused with that reason", (t) => {
  const { root } = sandbox(t);
  const reg = () => {};
  const env = { ...process.env, AUTODOM_NATIVE_HOST_HOME: join(root, "host") };
  assert.throws(() => installNativeHost({ serverDir: makeServerDir(root, "server"), env, platform: "win32", reg, browserDirs: [root] }), /registry/);
});

// ─── Only the browsers that were chosen ──────────────────────

// A registry that remembers, as reg.exe answers. damaged: it prints other letters than ASCII wrong, as
// reg.exe does in the console's code page. refuse: keys that cannot be written.
function registry({ damaged = false, refuse = () => false } = {}) {
  const keys = new Map();
  const reg = ([verb, key, ...rest]) => {
    if (verb === "add" && refuse(key)) throw new Error("access denied");
    if (verb === "add") return void keys.set(key, rest[rest.indexOf("/d") + 1]);
    if (!keys.has(key)) throw new Error("not there");
    if (verb === "delete") return void keys.delete(key);
    return `\r\n${key}\r\n    (Default)    REG_SZ    ${damaged ? keys.get(key).replace(/[^\x20-\x7e]/g, "\ufffd") : keys.get(key)}\r\n\r\n`;
  };
  return { keys, reg };
}

test("chosen browsers are registered, the others are not, and those from before stay", opts, (t) => {
  const { home, serverDir } = homeWith(t);
  const mac = join(home, "Library", "Application Support");
  for (const d of ["Google/Chrome", "Google/Chrome Beta", "Microsoft Edge", "Vivaldi", "Firefox"]) mkdirSync(join(mac, d), { recursive: true });
  const place = { env: {}, home, platform: "darwin" };
  const at = (d) => join(mac, d, "NativeMessagingHosts", `${HOST_NAME}.json`);
  assert.deepEqual(installNativeHost({ serverDir, ...place, browsers: [] }), { wrapper: null, extensionIds: [], registered: [] });
  assert.equal(existsSync(hostHome({}, place)), false, "nothing to register: nothing is written");
  assert.deepEqual(installNativeHost({ serverDir, ...place, browsers: ["chrome"] }).registered, [at("Google/Chrome"), at("Google/Chrome Beta")], "one id is for its other channels too");
  assert.deepEqual(installNativeHost({ serverDir, ...place, browsers: ["firefox"] }).registered, [at("Google/Chrome"), at("Google/Chrome Beta"), at("Mozilla")]);
  const other = makeServerDir(home, "new", "server");
  assert.equal(installNativeHost({ serverDir: other, ...place, browsers: [] }).registered.length, 3, "an update renews them all");
  assert.equal(existsSync(at("Microsoft Edge")) || existsSync(at("Vivaldi")), false);

  const state = (browser, dir = other) => nativeHostState({ serverDir: dir, browser, ...place }).state;
  assert.deepEqual(["chrome", "edge", "firefox"].map((b) => state(b)), ["current", "none", "current"]);
  assert.equal(state("chrome", serverDir), "old", "it runs another folder's");
  rmSync(at("Google/Chrome Beta"));
  assert.equal(state("chrome"), "old", "one channel is missing");

  assert.deepEqual(uninstallNativeHost({ ...place, browsers: ["chrome"] }).removed, [at("Google/Chrome")]);
  assert.ok(existsSync(hostHome({}, place)), "Firefox still uses the wrapper");
  assert.deepEqual(uninstallNativeHost({ ...place, browsers: ["firefox"] }).removed, [at("Mozilla")]);
  assert.equal(existsSync(hostHome({}, place)), false, "the last one takes it along");
});

test("a chosen browser that was never started gets the folder it will look in", opts, (t) => {
  for (const [platform, chrome, firefox] of [
    ["darwin", "Library/Application Support/Google/Chrome/NativeMessagingHosts", "Library/Application Support/Mozilla/NativeMessagingHosts"],
    ["linux", ".config/google-chrome/NativeMessagingHosts", ".mozilla/native-messaging-hosts"],
  ]) {
    const { home, serverDir } = homeWith(t);
    const { registered } = installNativeHost({ serverDir, env: {}, home, platform, browsers: ["chrome", "firefox"] });
    assert.deepEqual(registered, [chrome, firefox].map((d) => join(home, d, `${HOST_NAME}.json`)));
  }
});

test("a browser whose folder is not known is refused, unless its folder is named", opts, (t) => {
  const { home, serverDir } = homeWith(t);
  const place = { env: {}, home, platform: "linux" };
  assert.throws(() => installNativeHost({ serverDir, ...place, browsers: ["ulaa"] }), /--browser-dir/);
  const own = join(home, "ulaa-data");
  mkdirSync(own);
  assert.deepEqual(installNativeHost({ serverDir, ...place, browsers: ["ulaa"], browserDirs: [own] }).registered, [manifestAt(own)]);
  assert.equal(nativeHostState({ serverDir, browser: "folder", ...place }).state, "current");
  assert.deepEqual(uninstallNativeHost({ ...place, browsers: ["folder"] }).removed, [manifestAt(own)]);
  assert.equal(existsSync(hostHome({}, place)), false);
});

test("somebody else's manifest is not taken for a registration of ours", opts, (t) => {
  const { home, serverDir } = homeWith(t);
  const place = { env: {}, home, platform: "linux" };
  const file = join(home, ".config", "vivaldi", "NativeMessagingHosts", `${HOST_NAME}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ name: HOST_NAME, path: "/elsewhere/native-host.sh" }));
  assert.deepEqual(installNativeHost({ serverDir, ...place, browsers: [] }).registered, []);
  assert.deepEqual(uninstallNativeHost({ ...place, browsers: ["vivaldi"] }).removed, []);
  assert.ok(existsSync(file));
});

test("Windows: one key for a chosen browser, and the wrapper goes with the last", opts, (t) => {
  const { home, serverDir } = homeWith(t);
  const { keys, reg } = registry();
  const place = { env: { LOCALAPPDATA: home }, home, platform: "win32", reg };
  const key = (b) => `HKCU\\Software\\${b}\\NativeMessagingHosts\\${HOST_NAME}`;
  installNativeHost({ serverDir, ...place, browsers: ["chrome"] });
  assert.deepEqual([...keys.keys()], [key("Google\\Chrome")]);
  installNativeHost({ serverDir, ...place, browsers: ["firefox"] });
  installNativeHost({ serverDir, ...place, browsers: [] });
  assert.deepEqual([...keys.keys()].sort(), [key("Google\\Chrome"), key("Mozilla")]);
  assert.deepEqual(["chrome", "edge", "firefox"].map((browser) => nativeHostState({ serverDir, browser, ...place }).state), ["current", "none", "current"]);
  assert.deepEqual(uninstallNativeHost({ ...place, browsers: ["chrome"] }).removed, [key("Google\\Chrome")]);
  assert.ok(existsSync(join(home, "AutoDOM", "native-host")));
  uninstallNativeHost({ ...place, browsers: ["firefox"] });
  assert.equal(keys.size, 0);
  assert.equal(existsSync(join(home, "AutoDOM", "native-host")), false);
  assert.throws(() => installNativeHost({ serverDir, ...place, browsers: ["arc"] }), /Arc|arc/);
});

test("a repair restores the browsers that had the helper and adds none", opts, (t) => {
  const { root, env } = sandbox(t, { browsers: ["Chrome", "Edge"] });
  const gone = makeServerDir(root, "gone", "server");
  const serverDir = makeServerDir(root, "server");
  assert.equal(repairNativeHostIfMissing({ serverDir, env }), "none");
  assert.deepEqual(readdirSync(root).sort(), ["Chrome", "Edge", "gone", "server"], "nothing is written");
  installNativeHost({ serverDir: gone, env });
  rmSync(manifestAt(join(root, "Edge")));
  rmSync(gone, { recursive: true });
  assert.equal(repairNativeHostIfMissing({ serverDir, env }), "registered");
  assert.equal(readNativeHostRegistration({ env }).serverDir, serverDir);
  assert.equal(existsSync(manifestAt(join(root, "Edge"))), false);
});

test("Windows: a helper is found also when reg.exe prints the name of the user wrong", opts, (t) => {
  const { home, serverDir } = homeWith(t, "Zoë");
  const local = join(home, "Zoë");
  const { keys, reg } = registry({ damaged: true });
  const place = { env: { LOCALAPPDATA: local }, home, platform: "win32", reg };
  installNativeHost({ serverDir, ...place, browsers: ["chrome"] });
  assert.equal(nativeHostState({ serverDir, browser: "chrome", ...place }).state, "current");
  installNativeHost({ serverDir, ...place, browsers: [] });
  assert.equal(keys.size, 1);
  // A key that names another program's file is not ours.
  const key = [...keys.keys()][0];
  keys.set(key, "C:\\other\\host.json");
  assert.equal(nativeHostState({ serverDir, browser: "chrome", ...place }).state, "none");
  keys.set(key, join(local, "AutoDOM", "native-host", `${HOST_NAME}.json`));
  assert.equal(uninstallNativeHost({ ...place, browsers: ["chrome"] }).removed.length, 1);
});

test("Windows: a key that cannot be written is an error of that browser, and nothing is left of it", opts, (t) => {
  const { home, serverDir } = homeWith(t);
  const { keys, reg } = registry({ refuse: (key) => key.includes("Edge") });
  const place = { env: { LOCALAPPDATA: home }, home, platform: "win32", reg };
  assert.throws(() => installNativeHost({ serverDir, ...place, browsers: ["edge"] }), /access denied/);
  assert.equal(existsSync(join(home, "AutoDOM")), false);
  installNativeHost({ serverDir, ...place, browsers: ["chrome"] });
  const other = makeServerDir(home, "new", "server");
  assert.throws(() => installNativeHost({ serverDir: other, ...place, browsers: ["edge"] }), /access denied/);
  assert.equal(nativeHostState({ serverDir, browser: "chrome", ...place }).state, "current", "Chrome still has the helper it had");
  assert.equal(keys.size, 1);
});

test("a folder that cannot be written: the helper is as it was before", opts, (t) => {
  if (process.getuid() === 0) return;
  const { home, serverDir } = homeWith(t, ".config/vivaldi");
  const place = { env: {}, home, platform: "linux" };
  installNativeHost({ serverDir, ...place, browsers: ["chrome"] });
  const closed = join(home, ".config/vivaldi");
  chmodSync(closed, 0o500);
  const other = makeServerDir(home, "new", "server");
  try {
    assert.throws(() => installNativeHost({ serverDir: other, ...place, browsers: ["vivaldi"] }));
  } finally {
    chmodSync(closed, 0o700);
  }
  assert.equal(nativeHostState({ serverDir, browser: "chrome", ...place }).state, "current");
});
