// tests/launcher-bootstrap.test.mjs
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCommand, ensureAppInstalled, shouldRunPostinstall } from "../launcher/bootstrap.mjs";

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
  res = await ensureAppInstalled({ packageRoot, appDir, launcherVersion: "8.5.0" });
  assert.deepEqual(res, { server: "present", extension: "created" });
  assert.ok(existsSync(join(appDir, "extension", "manifest.json")));
  assert.equal(existsSync(join(appDir, "extension", "stray.txt")), false);
  assert.equal(readFileSync(join(appDir, "server", "index.js"), "utf8"), "// sentinel\n");
  assert.deepEqual(staging(appDir), []);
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

test("postinstall is skipped under sudo, outside a global install, or when switched off", () => {
  assert.equal(shouldRunPostinstall({ uid: 0, env: { npm_config_global: "true" } }), false);
  assert.equal(shouldRunPostinstall({ uid: 501, env: {} }), false);
  assert.equal(
    shouldRunPostinstall({ uid: 501, env: { npm_config_global: "true", AUTODOM_SKIP_POSTINSTALL: "1" } }),
    false,
  );
  assert.equal(shouldRunPostinstall({ uid: 501, env: { npm_config_global: "true" } }), true);
});
