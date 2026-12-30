// The guard that keeps tests out of the real NativeMessagingHosts folders, and the temporary
// folder every helper test gets (tests/helpers/isolate.cjs). "Real" here is always a stand-in
// home folder inside the test's own folder.
import box from "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { HOST_NAME, hostHome, installNativeHost, nativeHostTargets, uninstallNativeHost } from "../server/native-host-install.js";

const testRoot = box.root;
const opts = { skip: process.platform === "win32" };
const MAC = "Library/Application Support";
const ISOLATE = fileURLToPath(new URL("./helpers/isolate.cjs", import.meta.url));

// outside: a stand-in for the user's real home, with Chrome and Firefox. inside: this test's folder.
function places() {
  const base = mkdtempSync(join(testRoot, "guard-"));
  const outside = join(base, "outside");
  const inside = join(base, "inside");
  const serverDir = join(inside, "server");
  for (const dir of [join(outside, MAC, "Google/Chrome"), join(outside, MAC, "Firefox"), serverDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(serverDir, "native-host.js"), "");
  return { outside, inside, serverDir, before: tree(outside) };
}
const tree = (dir) => readdirSync(dir, { recursive: true }).sort();
const REFUSED = /outside the test's own folder/;

test("under test, a registration in a home outside the test's folder is refused before anything is written", opts, () => {
  const { outside, inside, serverDir, before } = places();
  const place = { env: { AUTODOM_TEST_ROOT: inside }, home: outside, platform: "darwin" };
  assert.throws(() => installNativeHost({ serverDir, ...place }), REFUSED);
  assert.throws(() => uninstallNativeHost({ ...place, rm: () => assert.fail("nothing may be removed") }), REFUSED);
  assert.deepEqual(tree(outside), before);
});

test("one folder outside is enough: nothing is written to the others either", opts, () => {
  const { outside, inside, serverDir, before } = places();
  const env = { AUTODOM_TEST_ROOT: inside, AUTODOM_NATIVE_HOST_HOME: join(inside, "host"), AUTODOM_BROWSER_DIRS: join(outside, MAC, "Google/Chrome") };
  assert.throws(() => installNativeHost({ serverDir, env }), REFUSED);
  assert.equal(existsSync(join(inside, "host")), false);
  assert.deepEqual(tree(outside), before);
});

test("an env handed in cannot widen the limit of the process", opts, () => {
  const { serverDir } = places();
  const never = join(testRoot, "..", "autodom-never-made");
  const env = { ...process.env, AUTODOM_TEST_ROOT: "/", AUTODOM_NATIVE_HOST_HOME: never, AUTODOM_BROWSER_DIRS: "" };
  assert.throws(() => installNativeHost({ serverDir, env }), REFUSED);
  assert.equal(existsSync(never), false);
});

test("the guard follows links and ~", opts, () => {
  const { outside, inside, serverDir, before } = places();
  symlinkSync(outside, join(inside, "linked"));
  mkdirSync(join(inside, "browser"));
  symlinkSync(join(outside, MAC), join(inside, "browser", "NativeMessagingHosts"));
  symlinkSync(join(outside, "not there yet"), join(inside, "dangling"));
  const root = { AUTODOM_TEST_ROOT: inside };
  const host = { AUTODOM_NATIVE_HOST_HOME: join(inside, "host") };
  for (const env of [
    { AUTODOM_NATIVE_HOST_HOME: join(inside, "linked", "host") },
    { AUTODOM_NATIVE_HOST_HOME: join(inside, "dangling") },
    { AUTODOM_NATIVE_HOST_HOME: `${inside}/linked/../host` },
    { AUTODOM_NATIVE_HOST_HOME: "~/host" },
    { AUTODOM_NATIVE_HOST_HOME: `${inside}-other` },
    { ...host, AUTODOM_BROWSER_DIRS: join(inside, "browser") },
    { ...host, AUTODOM_BROWSER_DIRS: `~/${MAC}/Google/Chrome` },
  ]) {
    const run = () => installNativeHost({ serverDir, env: { ...root, ...env }, home: outside });
    if (env.AUTODOM_NATIVE_HOST_HOME.includes("..")) run(); // means <inside>/host, and is written there
    else assert.throws(run, REFUSED, JSON.stringify(env));
  }
  assert.deepEqual(tree(outside), before);
  assert.equal(existsSync(join(inside, "..", "host")), false);
});

test("a test without a folder of its own cannot register at all", opts, () => {
  const { outside, serverDir, before } = places();
  const { AUTODOM_TEST_ROOT: _root, ...env } = process.env;
  const code = `import { installNativeHost } from ${JSON.stringify(new URL("../server/native-host-install.js", import.meta.url).href)};
    installNativeHost({ serverDir: ${JSON.stringify(serverDir)}, home: ${JSON.stringify(outside)} });`;
  const run = (more) => spawnSync(process.execPath, ["--input-type=module", "-e", code], { env: { ...env, ...more }, encoding: "utf8" });
  const refused = run({ NODE_TEST_CONTEXT: "child-v8" });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /AUTODOM_TEST_ROOT/);
  assert.deepEqual(tree(outside), before);
});

test("under test, the real registry is refused", () => {
  const { inside, serverDir } = places();
  const place = { env: { AUTODOM_TEST_ROOT: inside, LOCALAPPDATA: inside }, home: inside, platform: "win32" };
  assert.throws(() => installNativeHost({ serverDir, ...place }), /registry/);
  assert.throws(() => uninstallNativeHost(place), /registry/);
  assert.equal(existsSync(join(inside, "AutoDOM")), false);
});

// Paths only: nothing is installed.
test("a normal install still goes to the real places", opts, () => {
  const { outside } = places();
  const at = (platform, home = outside) => nativeHostTargets({ env: {}, platform, home });
  const mac = at("darwin");
  assert.equal(mac.helperDir, join(outside, MAC, "AutoDOM/native-host"));
  assert.ok(mac.manifests.includes(join(outside, MAC, "Google/Chrome/NativeMessagingHosts", `${HOST_NAME}.json`)));
  assert.ok(mac.manifests.includes(join(outside, MAC, "Zoho/Ulaa/NativeMessagingHosts", `${HOST_NAME}.json`)));
  assert.equal(mac.manifests.at(-1), join(outside, MAC, "Mozilla/NativeMessagingHosts", `${HOST_NAME}.json`));
  const linux = at("linux");
  assert.equal(linux.helperDir, join(outside, ".config/autodom/native-host"));
  assert.ok(linux.manifests.includes(join(outside, ".config/google-chrome/NativeMessagingHosts", `${HOST_NAME}.json`)));
  assert.equal(hostHome({}, { platform: "darwin" }), join(homedir(), MAC, "AutoDOM/native-host"), "the default is the user's home");
});

// ─── The folder itself ───────────────────────────────────────

test("home, data and temporary files are all in the test's folder", () => {
  for (const path of [homedir(), tmpdir(), process.env.AUTODOM_HOME, process.env.AUTODOM_NATIVE_HOST_HOME]) {
    assert.ok(path.startsWith(testRoot), path);
  }
});

const CHILD = (last) => `import box from ${JSON.stringify(ISOLATE)};
  import { test } from "node:test"; import { writeFileSync } from "node:fs"; import { join } from "node:path";
  writeFileSync(join(box.root, "left behind"), "x"); console.log("ROOT=" + box.root);
  ${last}`;
function childFile(last) {
  const file = join(mkdtempSync(join(testRoot, "child-")), "child.mjs");
  writeFileSync(file, CHILD(last));
  return file;
}
const rootOf = (out) => /ROOT=(.+)/.exec(out)[1];

test("the folder is removed after a failed test and after a crash", () => {
  for (const last of ['test("fails", () => { throw new Error("on purpose"); });', 'throw new Error("on purpose");']) {
    const r = spawnSync(process.execPath, [childFile(last)], { encoding: "utf8" });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.equal(existsSync(rootOf(r.stdout)), false);
    assert.equal(existsSync(testRoot), true, "only its own folder goes");
  }
});

test("the folder is removed when the test is stopped", opts, async () => {
  for (const signal of ["SIGINT", "SIGTERM"]) {
    const child = spawn(process.execPath, [childFile("setInterval(() => {}, 1000);")], { stdio: ["ignore", "pipe", "inherit"] });
    const root = await new Promise((done) => child.stdout.on("data", (d) => done(rootOf(String(d)))));
    assert.equal(existsSync(root), true);
    child.kill(signal);
    await new Promise((done) => child.once("exit", done));
    assert.equal(existsSync(root), false, signal);
  }
});

test("a server the test left running is stopped, and nothing else", async () => {
  // Detached, as the bridge starts its broker. The second one does not belong to the test.
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }, stdio: "ignore", windowsHide: true });
  try {
    for (const named of [true, false]) {
      const body = `const { spawn } = await import("node:child_process");
        const p = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", windowsHide: true });
        p.unref();
        if (${named}) writeFileSync(join(box.tmp, "autodom-bridge-1.json"), JSON.stringify({ pid: ${other.pid} }));
        console.log("PID=" + p.pid);`;
      const r = spawnSync(process.execPath, [childFile(body)], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
      const left = Number(/PID=(\d+)/.exec(r.stdout)[1]);
      for (let i = 0; i < 40 && alive(left); i++) await new Promise((done) => setTimeout(done, 50));
      assert.equal(alive(left), false, "the server it started");
      assert.equal(alive(other.pid), true, "a process that only a lock file names");
      assert.equal(existsSync(rootOf(r.stdout)), false);
    }
  } finally {
    other.kill();
  }
});
