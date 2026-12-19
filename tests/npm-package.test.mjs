// tests/npm-package.test.mjs — runs scripts/build-npm-package.mjs into a temporary folder.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join, dirname, relative, sep } from "node:path";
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

// A throwaway git repository holding copies of server/ (no node_modules, no test), extension/
// and launcher/, inside <base>/repo so that <base> is an ancestor this test owns. Tests that add
// files or aim --out at source folders use it, never the real checkout.
function throwawayRepo(t) {
  const base = mkdtempSync(join(tmpdir(), "autodom repo-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  const serverSrc = join(REPO, "server");
  cpSync(serverSrc, join(repo, "server"), {
    recursive: true,
    filter: (src) => !["node_modules", "test"].includes(relative(serverSrc, src).split(sep)[0]),
  });
  cpSync(join(REPO, "extension"), join(repo, "extension"), { recursive: true });
  cpSync(join(REPO, "launcher"), join(repo, "launcher"), { recursive: true });
  // No global or system git config: no signing, hooks or templates from the developer's setup.
  const env = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args) => execFileSync("git", args, { cwd: repo, env, stdio: "pipe" });
  git("init", "-q");
  git("config", "user.name", "AutoDOM test");
  git("config", "user.email", "test@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("add", "-A");
  git("commit", "-q", "-m", "fixture");
  return { base, repo };
}

const runBuilder = (...args) => spawnSync(process.execPath, [BUILDER, ...args], { cwd: REPO, encoding: "utf8" });

test("untracked files are never packed", (t) => {
  const { base, repo } = throwawayRepo(t);
  writeFileSync(join(repo, "server", ".env-test"), "SECRET=1\n");
  const out = join(base, "pkg");
  const r = runBuilder("--root", repo, "--out", out);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(existsSync(join(out, "server", ".env-test")), false);
  assert.ok(existsSync(join(out, "server", "index.js")));
});

test("it refuses to clear a source folder", (t) => {
  const { base, repo } = throwawayRepo(t);
  for (const dir of ["server", "extension", "launcher", "."]) {
    const r = runBuilder("--root", repo, "--out", join(repo, dir));
    assert.notEqual(r.status, 0, `--out ${dir} was accepted`);
  }
  assert.notEqual(runBuilder("--root", repo, "--out", base).status, 0); // an ancestor of the repository
  assert.ok(existsSync(join(repo, "server", "index.js")));
  assert.ok(existsSync(join(repo, "extension", "manifest.json")));
  assert.ok(existsSync(join(repo, "launcher", "autodom.mjs")));
});

test("it refuses a non-empty folder that is not a previous build", () => {
  const root = mkdtempSync(join(tmpdir(), "autodom npm-"));
  roots.push(root);
  writeFileSync(join(root, "keep.txt"), "mine\n");
  const r = runBuilder("--out", root);
  assert.notEqual(r.status, 0);
  assert.equal(readFileSync(join(root, "keep.txt"), "utf8"), "mine\n");
});

test("it rebuilds over its own previous output", () => {
  const root = mkdtempSync(join(tmpdir(), "autodom npm-"));
  roots.push(root);
  const out = join(root, "pkg");
  assert.equal(runBuilder("--out", out).status, 0);
  assert.equal(runBuilder("--out", out).status, 0);
  assert.equal(JSON.parse(readFileSync(join(out, "package.json"), "utf8")).name, "autodom");
});

test("--name changes only the name", () => {
  const { pkg } = build("--name", "@scope/autodom");
  assert.equal(pkg.name, "@scope/autodom");
  assert.deepEqual(pkg.bin, built.pkg.bin);
  assert.equal(pkg.version, built.pkg.version);
});
