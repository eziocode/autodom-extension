// tests/npm-package.test.mjs — runs scripts/build-npm-package.mjs into a temporary folder.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join, dirname, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const BUILDER = join(REPO, "scripts", "build-npm-package.mjs");
const serverPkg = JSON.parse(readFileSync(join(REPO, "server", "package.json"), "utf8"));

const roots = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 5 });
});

// Builds from this checkout pass --allow-dirty: they test the builder, and a developer running
// the suite has uncommitted edits. The dirty-tree guard is tested on a throwaway repository.
function build(...args) {
  const root = mkdtempSync(join(tmpdir(), "autodom npm-")); // the space is deliberate
  roots.push(root);
  const out = join(root, "pkg");
  execFileSync(process.execPath, [BUILDER, "--allow-dirty", "--out", out, ...args], { cwd: REPO, stdio: "pipe" });
  return { out, pkg: JSON.parse(readFileSync(join(out, "package.json"), "utf8")) };
}

const built = build();

test("the package is named autodom and exposes the autodom command", () => {
  const { pkg } = built;
  assert.equal(pkg.name, "@aswincodes/autodom");
  assert.deepEqual(pkg.bin, { autodom: "bin/autodom.mjs" });
  assert.equal(pkg.version, serverPkg.version);
  assert.deepEqual(pkg.dependencies, serverPkg.dependencies);
  assert.equal(pkg.scripts.postinstall, "node bin/autodom.mjs --postinstall");
  assert.deepEqual(pkg.files, ["bin/", "server/", "extension/", "npm-shrinkwrap.json"]);
});

test("the package pins the tested dependency tree", () => {
  const { out } = built;
  const lockfile = JSON.parse(readFileSync(join(REPO, "server", "package-lock.json"), "utf8"));
  assert.ok(existsSync(join(out, "npm-shrinkwrap.json")), "npm-shrinkwrap.json is in the package");
  const shrinkwrap = JSON.parse(readFileSync(join(out, "npm-shrinkwrap.json"), "utf8"));
  assert.equal(shrinkwrap.packages["node_modules/ws"].version, lockfile.packages["node_modules/ws"].version);
  assert.equal(shrinkwrap.name, "@aswincodes/autodom");
  assert.equal(shrinkwrap.version, serverPkg.version);
  assert.equal(shrinkwrap.packages[""].name, "@aswincodes/autodom");
  assert.equal(shrinkwrap.packages[""].version, serverPkg.version);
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
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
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
  // Else a commit may start a repack in the background, which races with the cleanup above.
  git("config", "maintenance.auto", "false");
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

test("a tracked link named node_modules is not packed", { skip: process.platform === "win32" }, (t) => {
  const { base, repo } = throwawayRepo(t);
  symlinkSync(join(base, "elsewhere"), join(repo, "server", "node_modules"));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" };
  for (const args of [["add", "-f", "server/node_modules"], ["commit", "-q", "-m", "link"]]) execFileSync("git", args, { cwd: repo, env, stdio: "pipe" });
  const out = join(base, "pkg");
  const r = runBuilder("--root", repo, "--out", out);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lstatSync(join(out, "server", "node_modules"), { throwIfNoEntry: false }), undefined);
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
  const r = runBuilder("--allow-dirty", "--out", root);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /not empty and not a previous build/);
  assert.equal(readFileSync(join(root, "keep.txt"), "utf8"), "mine\n");
});

test("it rebuilds over its own previous output", () => {
  const root = mkdtempSync(join(tmpdir(), "autodom npm-"));
  roots.push(root);
  const out = join(root, "pkg");
  assert.equal(runBuilder("--allow-dirty", "--out", out).status, 0);
  assert.equal(runBuilder("--allow-dirty", "--out", out).status, 0);
  assert.equal(JSON.parse(readFileSync(join(out, "package.json"), "utf8")).name, "@aswincodes/autodom");
});

const DIRTY_REFUSAL =
  "Refusing to build: uncommitted changes under server/, extension/ or launcher/. Commit them, or pass --allow-dirty.";

test("it refuses a dirty tree", (t) => {
  const { base, repo } = throwawayRepo(t);
  writeFileSync(join(repo, "server", "index.js"), "// an uncommitted edit\n", { flag: "a" });
  const out = join(base, "pkg");
  const r = runBuilder("--root", repo, "--out", out);
  assert.notEqual(r.status, 0);
  assert.ok(r.stderr.includes(DIRTY_REFUSAL), r.stderr);
  assert.equal(existsSync(out), false, "no output was written");
});

test("--allow-dirty builds a dirty tree", (t) => {
  const { base, repo } = throwawayRepo(t);
  writeFileSync(join(repo, "launcher", "autodom.mjs"), "// an uncommitted edit\n", { flag: "a" });
  const out = join(base, "pkg");
  const r = runBuilder("--root", repo, "--out", out, "--allow-dirty");
  assert.equal(r.status, 0, r.stderr);
  assert.match(readFileSync(join(out, "bin", "autodom.mjs"), "utf8"), /an uncommitted edit/);
});

test("--name changes only the name", () => {
  const { pkg } = build("--name", "@scope/autodom");
  assert.equal(pkg.name, "@scope/autodom");
  assert.deepEqual(pkg.bin, built.pkg.bin);
  assert.equal(pkg.version, built.pkg.version);
});
