// Tests never write to the machine they run on. Two parts: the helper that gives a
// test process its own home, temp and data folders and removes them, and the guard in
// the native-host installer that refuses any path outside them, before writing.
import box from "./helpers/isolate.cjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { freePort } from "./helpers/free-port.mjs";
import { installNativeHost, repairNativeHostIfMissing, uninstallNativeHost } from "../server/native-host-install.js";

const posix = { skip: process.platform === "win32" };
const HELPER = fileURLToPath(new URL("./helpers/isolate.cjs", import.meta.url));
const serverDir = join(box.root, "server");
mkdirSync(serverDir);
writeFileSync(join(serverDir, "native-host.js"), "");

// Everything below `dir`, so a test can show that nothing was written.
const tree = (dir) => (existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).sort() : null);

test("a test process gets its own home, temp and data folders", () => {
  assert.equal(homedir(), box.home);
  assert.ok(tmpdir().startsWith(box.root + sep), tmpdir());
  for (const name of ["HOME", "TMPDIR", "AUTODOM_HOME", "AUTODOM_NATIVE_HOST_HOME", "AUTODOM_BROWSER_DIRS", "AUTODOM_APP_DIR", "AUTODOM_TOOL_ERROR_LOG", "XDG_CONFIG_HOME", "APPDATA", "LOCALAPPDATA"]) {
    assert.ok(process.env[name].startsWith(box.root + sep), `${name}=${process.env[name]}`);
  }
});

test("every test that starts a server has its own folders first", () => {
  const here = fileURLToPath(new URL(".", import.meta.url));
  for (const file of readdirSync(here).filter((f) => f.endsWith(".test.mjs"))) {
    const text = readFileSync(join(here, file), "utf8");
    if (!/^import .*(fake-bridge\.mjs|link\.cjs|e2e\/mcp-client\.mjs)"/m.test(text)) continue;
    // Before the others: a module may read the home or temp folder as it loads.
    const first = /^import (?:[^"]* from )?"([^"]+)"/m.exec(text)[1];
    assert.equal(first, "./helpers/isolate.cjs", file);
  }
  assert.match(readFileSync(join(here, "helpers", "fake-bridge.mjs"), "utf8"), /^import "\.\/isolate\.cjs"/m, "and the helper has them in any case");
});

test("the folder goes when the process ends: passed, failed, crashed or stopped", posix, () => {
  const run = (body) => {
    const r = spawnSync(process.execPath, ["-e", `const b = require(${JSON.stringify(HELPER)}); require("fs").writeFileSync(b.home + "/x", "1"); console.log(b.root); ${body}`], { encoding: "utf8" });
    return { root: r.stdout.trim().split("\n")[0], status: r.status };
  };
  for (const [how, body, ok] of [
    ["passed", "", true],
    ["failed", "process.exit(1)", false],
    ["crashed", "throw new Error('boom')", false],
    ["rejected", "Promise.reject(new Error('boom'))", false],
    ["stopped", "process.kill(process.pid, 'SIGTERM'); setTimeout(() => {}, 5000)", false],
  ]) {
    const { root, status } = run(body);
    assert.match(root, /autodom-test-/, how);
    assert.equal(status === 0, ok, how);
    assert.equal(existsSync(root), false, `${how}: ${root} is still there`);
  }
});

test("the folder goes after the test's own clean-up", () => {
  const r = spawnSync(process.execPath, ["-e", `const b = require(${JSON.stringify(HELPER)}); const fs = require("fs"); fs.writeFileSync(b.tmp + "/lock", "pid");
    process.on("exit", () => console.log(fs.readFileSync(b.tmp + "/lock", "utf8"), b.root)); setTimeout(() => {}, 5);`], { encoding: "utf8" });
  const [lock, root] = r.stdout.trim().split(" ");
  assert.equal(lock, "pid", r.stderr);
  assert.equal(existsSync(root), false);
});

test("a server the test left running is stopped, and nothing else", posix, async () => {
  const idle = "setInterval(() => {}, 1000)";
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  // Not started by the test below; only a file in its folder names it.
  const other = spawn(process.execPath, ["-e", idle], { env: { PATH: process.env.PATH }, stdio: "ignore" });
  try {
    // Detached, as the bridge starts its broker.
    const r = spawnSync(process.execPath, ["-e", `const b = require(${JSON.stringify(HELPER)});
      const p = require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(idle)}], { detached: true, stdio: "ignore" }); p.unref();
      require("fs").writeFileSync(b.tmp + "/autodom-bridge-1.json", JSON.stringify({ pid: ${other.pid} })); console.log(p.pid);`], { encoding: "utf8" });
    const left = Number(r.stdout);
    assert.ok(left > 0, r.stderr);
    for (let i = 0; i < 60 && alive(left); i++) await new Promise((done) => setTimeout(done, 50));
    assert.equal(alive(left), false, "the server it started");
    assert.equal(alive(other.pid), true, "a process that is not its own");
  } finally {
    other.kill();
  }
});

test("cleaning up removes its own folder only", () => {
  const other = join(box.root, "someone-elses");
  mkdirSync(other);
  const r = spawnSync(process.execPath, ["-e", `const b = require(${JSON.stringify(HELPER)}); b.root = ${JSON.stringify(other)}; process.env.AUTODOM_TEST_ROOT = ${JSON.stringify(other)};`], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(other), "a changed variable does not redirect the removal");
});

test("the guard refuses a real path before anything is written", posix, () => {
  // Stands for the real home: outside the AUTODOM_TEST_ROOT given below, inside this test's folder.
  const machine = join(box.root, "machine");
  const inner = join(box.root, "allowed");
  mkdirSync(join(machine, "Library", "Application Support", "Google", "Chrome"), { recursive: true });
  mkdirSync(join(machine, ".config", "google-chrome"), { recursive: true });
  mkdirSync(join(inner, "Chrome"), { recursive: true });
  const chrome = join(machine, "Library", "Application Support", "Google", "Chrome");
  const before = tree(machine);
  const refused = (env, why) => {
    const full = { ...process.env, AUTODOM_TEST_ROOT: inner, ...env };
    assert.throws(() => installNativeHost({ serverDir, env: full }), /outside the test folder/, `install: ${why}`);
    assert.throws(() => uninstallNativeHost({ env: full }), /outside the test folder/, `uninstall: ${why}`);
    assert.deepEqual(tree(machine), before, `${why}: the machine is untouched`);
  };
  refused({ AUTODOM_NATIVE_HOST_HOME: join(machine, "Library", "Application Support", "AutoDOM", "native-host"), AUTODOM_BROWSER_DIRS: join(inner, "Chrome") }, "the helper's folder");
  assert.deepEqual(tree(inner), ["Chrome"], "not even the allowed half was written");
  refused({ AUTODOM_NATIVE_HOST_HOME: join(inner, "host"), AUTODOM_BROWSER_DIRS: [join(inner, "Chrome"), chrome].join(delimiter) }, "one browser folder of two");
  assert.deepEqual(tree(inner), ["Chrome"], "checked all before writing one");

  symlinkSync(chrome, join(inner, "linked"));
  refused({ AUTODOM_NATIVE_HOST_HOME: join(inner, "host"), AUTODOM_BROWSER_DIRS: join(inner, "linked") }, "a link that leads out");
  symlinkSync(join(machine, "Library"), join(inner, "lib"));
  refused({ AUTODOM_NATIVE_HOST_HOME: join(inner, "lib", "new", "native-host"), AUTODOM_BROWSER_DIRS: "" }, "a folder that does not exist yet, below a link");
  symlinkSync(join(machine, "not-there"), join(inner, "dangling"));
  refused({ AUTODOM_NATIVE_HOST_HOME: join(inner, "dangling"), AUTODOM_BROWSER_DIRS: "" }, "a link to nothing");
  refused({ AUTODOM_NATIVE_HOST_HOME: `${inner}/../machine/native-host`, AUTODOM_BROWSER_DIRS: "" }, "dot-dot");
  refused({ AUTODOM_NATIVE_HOST_HOME: "~/native-host", AUTODOM_BROWSER_DIRS: "" }, "~ is the home folder");
  assert.equal(existsSync(join(process.cwd(), "~")), false, "and not a folder named ~");
});

test("an env handed in cannot widen the limit of the process", posix, () => {
  const env = { ...process.env, AUTODOM_TEST_ROOT: "/", AUTODOM_NATIVE_HOST_HOME: join(box.root, "..", "autodom-never-made"), AUTODOM_BROWSER_DIRS: "" };
  assert.throws(() => installNativeHost({ serverDir, env }), /outside the test folder/);
  assert.equal(existsSync(env.AUTODOM_NATIVE_HOST_HOME), false);
});

test("a test folder that opens up the real home is refused", posix, () => {
  // The account's home is a stand-in, and so is everything in it. Every path asked for lies
  // inside these roots, so only the check of the root itself can refuse.
  const account = join(box.root, "account");
  const mac = process.platform === "darwin";
  const base = join(account, mac ? "Library/Application Support" : ".config");
  const hosts = join(base, mac ? "Google/Chrome" : "google-chrome", "NativeMessagingHosts");
  mkdirSync(join(hosts, "deeper"), { recursive: true });
  const before = tree(account);
  const run = (root, userInfo = `() => ({ homedir: ${JSON.stringify(account)} })`) => {
    const script = `import os from "node:os"; import { syncBuiltinESMExports } from "node:module"; os.userInfo = ${userInfo}; syncBuiltinESMExports();
      const m = await import(${JSON.stringify(new URL("../server/native-host-install.js", import.meta.url).href)});
      try { m.uninstallNativeHost({ rm() {} }); console.log("ALLOWED"); } catch (e) { console.log(e.message); }`;
    const env = { ...process.env, AUTODOM_TEST_ROOT: root, AUTODOM_NATIVE_HOST_HOME: join(root, "host"), AUTODOM_BROWSER_DIRS: "" };
    return spawnSync(process.execPath, ["--input-type=module", "-e", script], { env, encoding: "utf8" }).stdout;
  };
  const roots = [box.root, account, base, hosts, join(hosts, "deeper"), "/"];
  if (existsSync(account.toUpperCase())) roots.push(account.toUpperCase()); // letter case is no way in
  for (const root of roots) assert.match(run(root), /must be a folder of the test's own/, root);
  const own = join(box.root, "own");
  mkdirSync(own);
  assert.match(run(own), /^ALLOWED/);
  assert.match(run(own, `() => { throw new Error("no entry"); }`), /^ALLOWED/, "an account without an entry");
  assert.deepEqual(tree(account), before);
});

test("Firefox's folder and registry key are guarded too", posix, () => {
  const machine = join(box.root, "machine3");
  const inner = join(box.root, "allowed3");
  for (const home of [machine, inner]) {
    mkdirSync(join(home, "Library", "Application Support", "Firefox"), { recursive: true });
    mkdirSync(join(home, ".mozilla"));
  }
  const env = { AUTODOM_TEST_ROOT: inner };
  const refused = (place, message) => {
    const before = [tree(machine), tree(inner)];
    assert.throws(() => installNativeHost({ serverDir, env, ...place }), message);
    assert.throws(() => uninstallNativeHost({ env, rm: () => assert.fail("removed"), ...place }), message);
    assert.deepEqual([tree(machine), tree(inner)], before);
  };
  for (const platform of ["darwin", "linux"]) refused({ platform, home: machine }, /outside the test folder/);
  // Only Firefox's own folder leads out.
  symlinkSync(join(machine, "Library"), join(inner, "Library", "Application Support", "Mozilla"));
  symlinkSync(machine, join(inner, ".mozilla", "native-messaging-hosts"));
  refused({ platform: "darwin", home: inner }, /Mozilla.* is outside the test folder/);
  refused({ platform: "linux", home: inner }, /\.mozilla.* is outside the test folder/);
  refused({ platform: "win32", home: inner }, /must not touch the registry/);
  // A stand-in for the registry is fine: Firefox's key and manifest go through it.
  const calls = [];
  const win = { env, platform: "win32", home: inner, reg: (args) => calls.push(args.slice(0, 2).join(" ")) };
  installNativeHost({ serverDir, ...win });
  uninstallNativeHost(win);
  for (const verb of ["add", "delete"]) {
    assert.ok(calls.includes(`${verb} HKCU\\Software\\Mozilla\\NativeMessagingHosts\\com.autodom.bridge`), calls.join("\n"));
  }
});

test("a start does not swallow the guard's refusal", posix, (t) => {
  const said = [];
  t.mock.method(process.stderr, "write", (text) => said.push(String(text)));
  const env = { ...process.env, AUTODOM_NATIVE_HOST_HOME: join(box.root, "..", "autodom-never-made"), AUTODOM_BROWSER_DIRS: "" };
  assert.throws(() => repairNativeHostIfMissing({ serverDir, env }), /outside the test folder/);
  assert.match(said.join(""), /outside the test folder/, "said even where the caller goes on");
  assert.equal(existsSync(env.AUTODOM_NATIVE_HOST_HOME), false);
});

test("without any redirect a test cannot reach the default paths", posix, () => {
  const machine = join(box.root, "machine2");
  mkdirSync(join(machine, "Library", "Application Support", "Google", "Chrome"), { recursive: true });
  mkdirSync(join(machine, ".config", "google-chrome"), { recursive: true });
  const before = tree(machine);
  const script = `import { installNativeHost, uninstallNativeHost } from ${JSON.stringify(new URL("../server/native-host-install.js", import.meta.url).href)};
    for (const f of [() => installNativeHost({ serverDir: ${JSON.stringify(serverDir)} }), () => uninstallNativeHost()]) { try { f(); console.log("WROTE"); } catch (e) { console.log(e.message); } }`;
  const env = { PATH: process.env.PATH, HOME: machine, NODE_TEST_CONTEXT: "child-v8" };
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { env, encoding: "utf8" });
  assert.doesNotMatch(r.stdout, /WROTE/, r.stdout + r.stderr);
  assert.equal(r.stdout.match(/AUTODOM_TEST_ROOT/g)?.length, 2, r.stdout + r.stderr);
  assert.deepEqual(tree(machine), before);
});

test("a normal install still goes to the usual places", posix, () => {
  // No override and no test marker, as for a user; only the home folder is a stand-in.
  const home = join(box.root, "user");
  const mac = process.platform === "darwin";
  const base = mac ? join(home, "Library", "Application Support") : join(home, ".config");
  const chrome = join(base, mac ? "Google/Chrome" : "google-chrome");
  mkdirSync(chrome, { recursive: true });
  const script = `import { installNativeHost, uninstallNativeHost } from ${JSON.stringify(new URL("../server/native-host-install.js", import.meta.url).href)};
    const { wrapper, registered } = installNativeHost({ serverDir: ${JSON.stringify(serverDir)} });
    console.log(JSON.stringify({ wrapper, registered, removed: uninstallNativeHost().removed }));`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const { wrapper, registered } = JSON.parse(r.stdout);
  assert.equal(wrapper, join(base, mac ? "AutoDOM" : "autodom", "native-host", "native-host.sh"));
  assert.deepEqual(registered, [join(chrome, "NativeMessagingHosts", "com.autodom.bridge.json")]);
});

// ~/.autodom/run holds the servers' tokens, whatever AUTODOM_HOME says.
const LINK_AUTH = JSON.stringify(new URL("../server/link-auth.js", import.meta.url).href);
const asTest = (home, env, body) =>
  spawnSync(process.execPath, ["--input-type=module", "-e", `import { linkFilePath, removeLinkFile, writeLinkFile } from ${LINK_AUTH}; ${body}`], {
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, AUTODOM_HOME: join(box.root, "data-only"), ...env },
    encoding: "utf8",
  });

test("under test no token is written into, or removed from, a home outside the test folder", posix, () => {
  const machine = join(box.root, "machine-tokens"); // stands for the real home
  const inner = join(box.root, "allowed-tokens");
  mkdirSync(join(machine, ".autodom"), { recursive: true });
  mkdirSync(inner);
  const write = `await writeLinkFile(19999, { pid: process.pid, token: "x" });`;
  for (const [env, why] of [[{ AUTODOM_TEST_ROOT: inner }, /outside the test folder/], [{ NODE_TEST_CONTEXT: "child-v8" }, /isolate\.cjs/]]) {
    const r = asTest(machine, env, write);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, why);
    assert.deepEqual(tree(machine), [".autodom"], "not even the folder");
  }
  symlinkSync(machine, join(inner, "link"));
  assert.notEqual(asTest(join(inner, "link"), { AUTODOM_TEST_ROOT: inner }, write).status, 0, "a link that leads out");
  assert.deepEqual(tree(machine), [".autodom"]);

  // As it is for a user: written, and gone again. Then a test must not remove it.
  assert.equal(asTest(machine, {}, write).status, 0);
  assert.deepEqual(tree(machine).at(-1), join(".autodom", "run", "bridge-19999.json"));
  assert.notEqual(asTest(machine, { AUTODOM_TEST_ROOT: inner }, "removeLinkFile(19999);").status, 0);
  assert.equal(existsSync(join(machine, ".autodom", "run", "bridge-19999.json")), true);
  assert.equal(asTest(join(inner), { AUTODOM_TEST_ROOT: inner }, write).status, 0, "a home of the test's own");
});

test("a server under test with a real home runs, and leaves that home as it was", posix, async (t) => {
  const machine = join(box.root, "machine-server");
  const inner = join(box.root, "allowed-server");
  mkdirSync(join(machine, ".autodom"), { recursive: true });
  mkdirSync(join(inner, "tmp"), { recursive: true });
  const server = spawn(process.execPath, [fileURLToPath(new URL("../server/index.js", import.meta.url)), "--port", String(await freePort())], {
    env: { PATH: process.env.PATH, HOME: machine, TMPDIR: join(inner, "tmp"), AUTODOM_HOME: inner, AUTODOM_TEST_ROOT: inner, AUTODOM_BROKER: "0" },
    stdio: ["pipe", "ignore", "pipe"],
  });
  t.after(() => server.kill("SIGKILL"));
  let said = "";
  server.stderr.on("data", (d) => (said += d));
  for (let i = 0; i < 100 && !/role: primary/.test(said); i++) await new Promise((r) => setTimeout(r, 100));
  assert.match(said, /outside the test folder/);
  assert.deepEqual(tree(machine), [".autodom"]);
  const gone = new Promise((r) => server.once("exit", r));
  server.stdin.end();
  await gone;
  assert.deepEqual(tree(machine), [".autodom"]);
});

test("the shared test bridge has a home of its own, also in a test that forgot to isolate itself", posix, () => {
  const machine = join(box.root, "machine-forgot"); // stands for the real home
  mkdirSync(join(machine, "tmp"), { recursive: true });
  const bridge = JSON.stringify(new URL("./helpers/fake-bridge.mjs", import.meta.url).href);
  const body = `import { startBridge } from ${bridge}; const b = await startBridge(() => ({ success: true })); console.log(JSON.stringify(await b.call("list_tabs", {}))); await b.stop();`;
  const env = { PATH: process.env.PATH, HOME: machine, USERPROFILE: machine, TMPDIR: join(machine, "tmp"), NODE_TEST_CONTEXT: "child-v8" };
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", body], { env, encoding: "utf8", timeout: 30000 });
  assert.match(r.stdout, /"success":true/, r.stdout + r.stderr);
  assert.deepEqual(tree(machine).filter((name) => !name.startsWith("tmp")), []);
});

test("every script and browser run that starts a server gives it a home of its own", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  // The installers' health check: it has to see the server as the user's tools will.
  const forTheUser = new Set(["scripts/mcp-selftest.mjs"]);
  const missing = [];
  for (const dir of ["scripts", "scripts/codemode-bench", "tests/e2e"]) {
    for (const file of readdirSync(join(root, dir))) {
      const name = `${dir}/${file}`;
      if (!/\.mjs$/.test(file) || forTheUser.has(name)) continue;
      const src = readFileSync(join(root, name), "utf8");
      if (!/\bspawn\(/.test(src) || !/server["/, ]+index\.js/.test(src)) continue;
      if (!/^import "[./]+tests\/helpers\/isolate\.cjs"/m.test(src) && !/\bHOME: home\b/.test(src)) missing.push(name);
    }
  }
  assert.deepEqual(missing, []);
});

test("every test that starts a process or makes a temp folder isolates itself first", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const missing = [];
  for (const dir of ["tests", "server/test"]) {
    for (const file of readdirSync(join(root, dir))) {
      if (!/\.(mjs|cjs)$/.test(file)) continue;
      const src = readFileSync(join(root, dir, file), "utf8");
      if (!/child_process|tmpdir\(|mkdtemp|native-host-install|setup\/cli/.test(src)) continue;
      const first = src.split("\n").find((line) => /^import\b|^(const|let|var)\b.*require\(|^require\(/.test(line));
      if (!first?.includes("helpers/isolate.cjs")) missing.push(`${dir}/${file}`);
    }
  }
  assert.deepEqual(missing, []);
});
