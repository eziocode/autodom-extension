// tests/launcher-bootstrap.test.mjs
import box from "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { resolveCommand, ensureAppInstalled, shouldRunPostinstall } from "../launcher/bootstrap.mjs";
import { installNativeHost } from "../server/native-host-install.js";

const roots = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "autodom launcher-")); // the space is deliberate
  roots.push(d);
  return d;
};

// A stand-in for the installed npm package: server/, extension/ and the package's node_modules.
function fakePackage() {
  const root = tmp();
  mkdirSync(join(root, "server"), { recursive: true });
  writeFileSync(join(root, "server", "index.js"), "// server\n");
  writeFileSync(join(root, "server", "package.json"), JSON.stringify({ version: "8.5.0" }));
  mkdirSync(join(root, "extension"), { recursive: true });
  writeFileSync(join(root, "extension", "manifest.json"), JSON.stringify({ manifest_version: 3 }));
  mkdirSync(join(root, "node_modules", "ws"), { recursive: true });
  writeFileSync(join(root, "node_modules", "ws", "package.json"), JSON.stringify({ name: "ws" }));
  return root;
}

const record = (app) => JSON.parse(readFileSync(join(app, "install.json"), "utf8"));
const staging = (app) => readdirSync(app).filter((n) => n.startsWith(".staging-"));

test("resolveCommand", () => {
  assert.deepEqual(resolveCommand([]), { kind: "server", args: [] });
  assert.deepEqual(resolveCommand(["--port", "9877"]), { kind: "server", args: ["--port", "9877"] });
  assert.deepEqual(resolveCommand(["setup", "--no-wait"]), { kind: "setup", args: ["--no-wait"] });
  assert.deepEqual(resolveCommand(["revoke", "--port", "9877"]), { kind: "setup", args: ["--revoke", "--port", "9877"] });
  assert.deepEqual(resolveCommand(["status"]), { kind: "setup", args: ["--status"] });
  assert.deepEqual(resolveCommand(["doctor", "--port", "9877"]), { kind: "setup", args: ["--status", "--port", "9877"] });
  assert.deepEqual(resolveCommand(["uninstall", "--all"]), { kind: "setup", args: ["--uninstall", "--all"] });
  assert.deepEqual(resolveCommand(["toString"]), { kind: "unknown", args: ["toString"] });
  assert.equal(resolveCommand(["stauts"]).kind, "unknown");
  assert.equal(resolveCommand(["--postinstall"]).kind, "postinstall");
  assert.equal(resolveCommand(["-v"]).kind, "version");
  assert.equal(resolveCommand(["--help"]).kind, "help");
});

test("a first run creates both halves", async () => {
  const packageRoot = fakePackage();
  const appDir = join(tmp(), "AutoDOM");
  const res = await ensureAppInstalled({ packageRoot, appDir, launcherVersion: "8.5.0" });
  assert.deepEqual(res, { server: "created", extension: "created" });
  assert.ok(existsSync(join(appDir, "server", "index.js")));
  assert.ok(existsSync(join(appDir, "server", "node_modules", "ws", "package.json")));
  assert.ok(existsSync(join(appDir, "extension", "manifest.json")));
  assert.equal(record(appDir).launcherVersion, "8.5.0");
  assert.equal(record(appDir).source, "npm");
  assert.deepEqual(staging(appDir), []);
});

test("a second run touches nothing", async () => {
  const packageRoot = fakePackage();
  const appDir = join(tmp(), "AutoDOM");
  await ensureAppInstalled({ packageRoot, appDir, launcherVersion: "8.5.0" });
  writeFileSync(join(appDir, "server", "index.js"), "// sentinel\n");
  const res = await ensureAppInstalled({ packageRoot, appDir, launcherVersion: "8.5.0" });
  assert.deepEqual(res, { server: "present", extension: "present" });
  assert.equal(readFileSync(join(appDir, "server", "index.js"), "utf8"), "// sentinel\n");
});

test("a newer launcher is recorded", async () => {
  const packageRoot = fakePackage();
  const appDir = join(tmp(), "AutoDOM");
  await ensureAppInstalled({ packageRoot, appDir, launcherVersion: "8.5.0" });
  const res = await ensureAppInstalled({ packageRoot, appDir, launcherVersion: "8.6.0" });
  assert.deepEqual(res, { server: "present", extension: "present" });
  assert.equal(record(appDir).launcherVersion, "8.6.0");
  assert.equal(record(appDir).source, "npm");
});

test("a missing half is created and the present half is left alone", async () => {
  const packageRoot = fakePackage();
  const appDir = join(tmp(), "AutoDOM");
  await ensureAppInstalled({ packageRoot, appDir, launcherVersion: "8.5.0" });
  rmSync(join(appDir, "extension"), { recursive: true, force: true });
  writeFileSync(join(appDir, "server", "index.js"), "// sentinel\n");
  let res = await ensureAppInstalled({ packageRoot, appDir, launcherVersion: "8.5.0" });
  assert.deepEqual(res, { server: "present", extension: "created" });
  assert.ok(existsSync(join(appDir, "extension", "manifest.json")));
  assert.equal(readFileSync(join(appDir, "server", "index.js"), "utf8"), "// sentinel\n");

  // A partial half (the folder is there, its manifest is not) is replaced too.
  rmSync(join(appDir, "extension", "manifest.json"));
  writeFileSync(join(appDir, "extension", "stray.txt"), "x");
  res = await ensureAppInstalled({ packageRoot, appDir, launcherVersion: "8.5.0", log: () => {} });
  assert.deepEqual(res, { server: "present", extension: "created" });
  assert.ok(existsSync(join(appDir, "extension", "manifest.json")));
  assert.equal(existsSync(join(appDir, "extension", "stray.txt")), false);
  assert.equal(readFileSync(join(appDir, "server", "index.js"), "utf8"), "// sentinel\n");
  assert.deepEqual(staging(appDir), []);
});

test("an incomplete half is moved aside, not deleted", async () => {
  const packageRoot = fakePackage();
  const appDir = join(tmp(), "AutoDOM");
  mkdirSync(join(appDir, "extension"), { recursive: true });
  writeFileSync(join(appDir, "extension", "note.txt"), "mine\n");
  const lines = [];
  const res = await ensureAppInstalled({ packageRoot, appDir, launcherVersion: "8.5.0", log: (l) => lines.push(l) });
  assert.equal(res.extension, "created");
  assert.ok(existsSync(join(appDir, "extension", "manifest.json")));
  const aside = readdirSync(appDir).filter((n) => /^extension\.partial-\d{8}-\d{6}(-\d+)?$/.test(n));
  assert.equal(aside.length, 1, readdirSync(appDir).join(", "));
  assert.equal(readFileSync(join(appDir, aside[0], "note.txt"), "utf8"), "mine\n");
  assert.deepEqual(lines, [`AutoDOM: moved an incomplete extension folder aside to ${join(appDir, aside[0])}`]);

  // A second incomplete half (in the same second it gets a counter) never replaces the first.
  rmSync(join(appDir, "extension", "manifest.json"));
  await ensureAppInstalled({ packageRoot, appDir, launcherVersion: "8.5.0", log: () => {} });
  assert.equal(readFileSync(join(appDir, aside[0], "note.txt"), "utf8"), "mine\n");
  assert.ok(readdirSync(appDir).filter((n) => n.startsWith("extension.partial-")).length >= 2);
  assert.deepEqual(staging(appDir), []);
});

test("a recreated extension half gets the record's marker", async () => {
  const packageRoot = fakePackage();
  const appDir = join(tmp(), "AutoDOM");
  await ensureAppInstalled({ packageRoot, appDir, launcherVersion: "8.5.0" });
  const marker = "0123456789abcdef0123456789abcdef";
  writeFileSync(join(appDir, "install.json"), JSON.stringify({ launcherVersion: "8.5.0", source: "npm", marker }));
  rmSync(join(appDir, "extension"), { recursive: true, force: true });
  const res = await ensureAppInstalled({ packageRoot, appDir, launcherVersion: "8.5.0" });
  assert.equal(res.extension, "created");
  const file = JSON.parse(readFileSync(join(appDir, "extension", "install-marker.json"), "utf8"));
  assert.equal(file.marker, marker);
  assert.equal(record(appDir).marker, marker);
});

test("two runs at once leave one complete folder", async () => {
  const packageRoot = fakePackage();
  const appDir = join(tmp(), "AutoDOM");
  const results = await Promise.all([
    ensureAppInstalled({ packageRoot, appDir, launcherVersion: "8.5.0" }),
    ensureAppInstalled({ packageRoot, appDir, launcherVersion: "8.5.0" }),
  ]);
  assert.equal(results.filter((r) => r.server === "created").length, 1);
  assert.equal(results.filter((r) => r.extension === "created").length, 1);
  assert.ok(existsSync(join(appDir, "server", "index.js")));
  assert.ok(existsSync(join(appDir, "server", "node_modules", "ws", "package.json")));
  assert.ok(existsSync(join(appDir, "extension", "manifest.json")));
  assert.deepEqual(staging(appDir), []);
});

test("dependencies found next to the package are copied", async () => {
  // npx / a local-folder install: the dependency is hoisted beside the package, not inside it.
  const base = tmp();
  const packageRoot = join(base, "node_modules", "autodom");
  mkdirSync(join(packageRoot, "server"), { recursive: true });
  writeFileSync(join(packageRoot, "server", "index.js"), "// server\n");
  writeFileSync(
    join(packageRoot, "server", "package.json"),
    JSON.stringify({ version: "8.5.0", dependencies: { ws: "^8.0.0" } }),
  );
  mkdirSync(join(packageRoot, "extension"), { recursive: true });
  writeFileSync(join(packageRoot, "extension", "manifest.json"), "{}");
  mkdirSync(join(base, "node_modules", "ws"), { recursive: true });
  writeFileSync(join(base, "node_modules", "ws", "package.json"), JSON.stringify({ name: "ws", version: "8.0.0", main: "index.js" }));
  writeFileSync(join(base, "node_modules", "ws", "index.js"), "module.exports = 1;\n");

  const appDir = join(tmp(), "AutoDOM");
  const res = await ensureAppInstalled({ packageRoot, appDir, launcherVersion: "8.5.0" });
  assert.equal(res.server, "created");
  const resolved = createRequire(join(appDir, "server", "package.json")).resolve("ws");
  assert.equal(resolved, join(realpathSync(appDir), "server", "node_modules", "ws", "index.js"));
  assert.equal(existsSync(join(appDir, "server", "node_modules", "autodom")), false); // not itself
  assert.deepEqual(staging(appDir), []);
});

test("a scoped package finds hoisted dependencies and does not copy itself", async () => {
  // The published name is @aswincodes/autodom: the package sits one folder deeper.
  const base = tmp();
  const packageRoot = join(base, "node_modules", "@aswincodes", "autodom");
  mkdirSync(join(packageRoot, "server"), { recursive: true });
  writeFileSync(join(packageRoot, "server", "index.js"), "// server\n");
  writeFileSync(
    join(packageRoot, "server", "package.json"),
    JSON.stringify({ version: "8.5.1", dependencies: { ws: "^8.0.0" } }),
  );
  mkdirSync(join(packageRoot, "extension"), { recursive: true });
  writeFileSync(join(packageRoot, "extension", "manifest.json"), "{}");
  mkdirSync(join(base, "node_modules", "ws"), { recursive: true });
  writeFileSync(join(base, "node_modules", "ws", "package.json"), JSON.stringify({ name: "ws", version: "8.0.0", main: "index.js" }));
  writeFileSync(join(base, "node_modules", "ws", "index.js"), "module.exports = 1;\n");

  const appDir = join(tmp(), "AutoDOM");
  const res = await ensureAppInstalled({ packageRoot, appDir, launcherVersion: "8.5.1" });
  assert.equal(res.server, "created");
  const resolved = createRequire(join(appDir, "server", "package.json")).resolve("ws");
  assert.equal(resolved, join(realpathSync(appDir), "server", "node_modules", "ws", "index.js"));
  assert.equal(existsSync(join(appDir, "server", "node_modules", "@aswincodes", "autodom")), false); // not itself
  assert.deepEqual(staging(appDir), []);
});

test("a server half is never placed without its dependencies", async () => {
  const packageRoot = fakePackage();
  const missing = `autodom-missing-${process.pid}-${Date.now()}`;
  writeFileSync(
    join(packageRoot, "server", "package.json"),
    JSON.stringify({ version: "8.5.0", dependencies: { ws: "^8.0.0", [missing]: "1.0.0" } }),
  );
  const appDir = join(tmp(), "AutoDOM");
  await assert.rejects(ensureAppInstalled({ packageRoot, appDir, launcherVersion: "8.5.0" }), new RegExp(missing));
  assert.equal(existsSync(join(appDir, "server")), false);
  assert.deepEqual(staging(appDir), []);
});

test("a crashed staging folder is swept", async () => {
  let pid = 999999;
  while (pid > 1) {
    try {
      process.kill(pid, 0);
      pid--;
    } catch (err) {
      if (err.code === "ESRCH") break;
      pid--;
    }
  }
  const packageRoot = fakePackage();
  const appDir = join(tmp(), "AutoDOM");
  const crashed = join(appDir, `.staging-${pid}-abc`);
  mkdirSync(join(crashed, "server", "node_modules"), { recursive: true });
  writeFileSync(join(crashed, "server", "index.js"), "// half-copied\n");
  const mine = join(appDir, `.staging-${process.pid}-mine`); // this process: left alone
  mkdirSync(mine, { recursive: true });
  await ensureAppInstalled({ packageRoot, appDir, launcherVersion: "8.5.0" });
  assert.equal(existsSync(crashed), false);
  assert.equal(existsSync(mine), true);
});

test("the postinstall never fails, even without a home folder", () => {
  const launcher = join(dirname(fileURLToPath(import.meta.url)), "..", "launcher", "autodom.mjs");
  // os.homedir() throws (no HOME and no passwd entry) for everything the launcher loads.
  const noHome =
    "data:text/javascript," +
    encodeURIComponent(
      'import os from "node:os"; import { syncBuiltinESMExports } from "node:module";' +
        'os.homedir = () => { throw new Error("no home"); }; syncBuiltinESMExports();',
    );
  // The test's own HOME stays: were the stand-in to stop working, the app would go there.
  const base = {
    ...process.env,
    npm_config_global: "true",
    AUTODOM_TEST_ROOT: box.root,
    TMPDIR: tmpdir(),
    AUTODOM_NATIVE_HOST_HOME: join(tmp(), "native-host"),
    AUTODOM_BROWSER_DIRS: "",
  };
  delete base.AUTODOM_APP_DIR;
  const run = (args, env) => spawnSync(process.execPath, [...args, launcher, "--postinstall"], { env, encoding: "utf8" });

  const r1 = run(["--import", noHome], base);
  assert.deepEqual([r1.status, r1.stdout, r1.stderr], [0, "", ""]);

  const app = join(tmp(), "AutoDOM");
  const r2 = run([], { ...base, AUTODOM_APP_DIR: app });
  assert.deepEqual([r2.status, r2.stdout, r2.stderr], [0, "", ""]);
});

test("the postinstall says so when a test lets it out of its folder", () => {
  const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
  const root = tmp();
  const allowed = join(root, "allowed");
  mkdirSync(allowed);
  // An app that is already there, so that only the helper is left to register.
  const app = join(root, "AutoDOM");
  for (const dir of ["server", "extension"]) mkdirSync(join(app, dir), { recursive: true });
  for (const f of ["index.js", "package.json", "app-home.js", "native-host.js", "native-host-install.js"]) {
    copyFileSync(join(repo, "server", f), join(app, "server", f));
  }
  writeFileSync(join(app, "extension", "manifest.json"), "{}");
  const run = (host, browsers = "") =>
    spawnSync(process.execPath, [join(repo, "launcher", "autodom.mjs"), "--postinstall"], {
      env: { ...process.env, npm_config_global: "true", AUTODOM_APP_DIR: app, AUTODOM_TEST_ROOT: allowed, AUTODOM_NATIVE_HOST_HOME: host, AUTODOM_BROWSER_DIRS: browsers },
      encoding: "utf8",
    });

  const refused = run(join(root, "host"));
  assert.deepEqual([refused.status, refused.stdout], [0, ""]);
  assert.match(refused.stderr, /outside the test folder/);
  assert.equal(existsSync(join(root, "host")), false);

  // A first install registers the helper nowhere: setup asks for which browsers. One that has it
  // gets it from the installed app.
  const host = join(allowed, "host");
  const browser = join(allowed, "browser");
  mkdirSync(browser);
  const wrapper = join(host, process.platform === "win32" ? "native-host.bat" : "native-host.sh");
  const fine = () => {
    const r = run(host, browser);
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, "", ""]);
  };
  fine();
  assert.deepEqual([existsSync(host), readdirSync(browser)], [false, []]);
  installNativeHost({ serverDir: join(repo, "server"), env: { ...process.env, AUTODOM_NATIVE_HOST_HOME: host, AUTODOM_BROWSER_DIRS: browser } });
  assert.ok(!readFileSync(wrapper, "utf8").includes(app));
  fine();
  assert.ok(readFileSync(wrapper, "utf8").includes(app));
});

test("postinstall is skipped under sudo, outside a global install, or when switched off", () => {
  assert.equal(shouldRunPostinstall({ uid: 0, env: { npm_config_global: "true" } }), false);
  assert.equal(shouldRunPostinstall({ uid: 501, env: {} }), false);
  assert.equal(
    shouldRunPostinstall({ uid: 501, env: { npm_config_global: "true", AUTODOM_SKIP_POSTINSTALL: "1" } }),
    false,
  );
  assert.equal(shouldRunPostinstall({ uid: 501, env: { npm_config_global: "true" } }), true);
});

test("postinstall also runs when npm reports a global location", () => {
  // npm 10+ sets npm_config_location=global for `npm install -g`, and may leave npm_config_global unset.
  assert.equal(shouldRunPostinstall({ uid: 501, env: { npm_config_location: "global" } }), true);
  assert.equal(shouldRunPostinstall({ uid: 0, env: { npm_config_location: "global" } }), false);
  assert.equal(
    shouldRunPostinstall({ uid: 501, env: { npm_config_location: "global", AUTODOM_SKIP_POSTINSTALL: "1" } }),
    false,
  );
  assert.equal(shouldRunPostinstall({ uid: 501, env: { npm_config_location: "project" } }), false);
});

test("a word that is no command prints the help on stderr and starts no server", () => {
  const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
  const home = tmp();
  const env = { ...process.env, HOME: home, USERPROFILE: home, AUTODOM_APP_DIR: join(home, "AutoDOM") };
  const r = spawnSync(process.execPath, [join(repo, "launcher", "autodom.mjs"), "stauts"], { env, encoding: "utf8" });
  assert.equal(r.status, 3);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /no command "stauts"[\s\S]*autodom status/);
  assert.equal(existsSync(join(home, "AutoDOM")), false);
});

test("commands that only look do not make the AutoDOM folder", () => {
  const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
  const home = tmp();
  const env = { ...process.env, HOME: home, USERPROFILE: home, AUTODOM_APP_DIR: join(home, "AutoDOM") };
  for (const args of [["status"], ["uninstall", "--all", "--yes"], ["setup", "--dry-run", "--browsers", "none", "--yes"], ["setup", "--help"]]) {
    const r = spawnSync(process.execPath, [join(repo, "launcher", "autodom.mjs"), ...args], { env, encoding: "utf8" });
    assert.match(r.stdout, /AutoDOM/, `${args.join(" ")}: ${r.stderr}`);
    assert.equal(existsSync(join(home, "AutoDOM")), false, args.join(" "));
  }
});
