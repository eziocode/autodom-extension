// tests/npm-package.test.mjs — runs scripts/build-npm-package.mjs into a temporary folder.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const BUILDER = join(REPO, "scripts", "build-npm-package.mjs");
const serverPkg = JSON.parse(readFileSync(join(REPO, "server", "package.json"), "utf8"));

const roots = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function build(...args) {
  const root = mkdtempSync(join(tmpdir(), "autodom npm-")); // the space is deliberate
  roots.push(root);
  const out = join(root, "pkg");
  execFileSync(process.execPath, [BUILDER, "--out", out, ...args], { cwd: REPO, stdio: "pipe" });
  return { out, pkg: JSON.parse(readFileSync(join(out, "package.json"), "utf8")) };
}

const built = build();

test("the package is named autodom and exposes the autodom command", () => {
  const { pkg } = built;
  assert.equal(pkg.name, "autodom");
  assert.deepEqual(pkg.bin, { autodom: "bin/autodom.mjs" });
  assert.equal(pkg.version, serverPkg.version);
  assert.deepEqual(pkg.dependencies, serverPkg.dependencies);
  assert.equal(pkg.scripts.postinstall, "node bin/autodom.mjs --postinstall");
  assert.deepEqual(pkg.files, ["bin/", "server/", "extension/"]);
});

test("it carries the server and the extension and nothing heavy", () => {
  const { out } = built;
  for (const f of [
    "bin/autodom.mjs",
    "bin/bootstrap.mjs",
    "server/index.js",
    "server/app-home.js",
    "server/native-host-install.js",
    "extension/manifest.json",
  ]) {
    assert.ok(existsSync(join(out, f)), `${f} is in the package`);
  }
  assert.equal(existsSync(join(out, "server", "node_modules")), false);
  assert.equal(existsSync(join(out, "server", "test")), false);
});

test("--name changes only the name", () => {
  const { pkg } = build("--name", "@scope/autodom");
  assert.equal(pkg.name, "@scope/autodom");
  assert.deepEqual(pkg.bin, built.pkg.bin);
  assert.equal(pkg.version, built.pkg.version);
});
