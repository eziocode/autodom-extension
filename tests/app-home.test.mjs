// tests/app-home.test.mjs
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync, readdirSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appDir,
  installKind,
  readInstallRecord,
  writeInstallRecord,
  ensureInstallMarker,
  MARKER_FILE,
  launcherTooOld,
  renameWithRetry,
  renameWithRetrySync,
  RENAME_RETRY_DELAYS_MS,
  ownedInstall,
} from "../server/app-home.js";

const tmp = () => mkdtempSync(join(tmpdir(), "autodom app-"));   // the space is deliberate

// A rename that fails with the given codes, in order, then succeeds.
function flakyRename(codes) {
  const calls = [];
  const fail = (from, to) => {
    calls.push([from, to]);
    const code = codes[calls.length - 1];
    if (code) throw Object.assign(new Error(`${code}: rename`), { code });
  };
  return { calls, sync: fail, async: async (from, to) => fail(from, to) };
}

test("renameWithRetry retries EPERM, EACCES and EBUSY on Windows", async () => {
  const r = flakyRename(["EPERM", "EPERM"]);
  const slept = [];
  await renameWithRetry("a", "b", { rename: r.async, platform: "win32", sleep: async (ms) => slept.push(ms) });
  assert.equal(r.calls.length, 3);
  assert.deepEqual(slept, RENAME_RETRY_DELAYS_MS.slice(0, 2));

  const s = flakyRename(["EBUSY", "EACCES"]);
  renameWithRetrySync("a", "b", { rename: s.sync, platform: "win32", sleep: () => {} });
  assert.equal(s.calls.length, 3);
});
test("renameWithRetry rejects a non-retryable error at once, and renames once off Windows", async () => {
  const r = flakyRename(["ENOENT"]);
  await assert.rejects(
    renameWithRetry("a", "b", { rename: r.async, platform: "win32", sleep: async () => {} }),
    { code: "ENOENT" },
  );
  assert.equal(r.calls.length, 1);
  const p = flakyRename(["EPERM"]);
  await assert.rejects(renameWithRetry("a", "b", { rename: p.async, platform: "darwin", sleep: async () => {} }), { code: "EPERM" });
  assert.equal(p.calls.length, 1);
  const s = flakyRename(["ENOENT"]);
  assert.throws(() => renameWithRetrySync("a", "b", { rename: s.sync, platform: "win32", sleep: () => {} }), { code: "ENOENT" });
  assert.equal(s.calls.length, 1);
});
test("renameWithRetry gives up after about ten tries and five seconds", async () => {
  assert.equal(RENAME_RETRY_DELAYS_MS.length, 9);
  assert.equal(RENAME_RETRY_DELAYS_MS[0], 50);
  const total = RENAME_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0);
  assert.ok(total >= 4000 && total <= 6000, `total ${total} ms`);
  const r = flakyRename(Array(20).fill("EPERM"));
  await assert.rejects(renameWithRetry("a", "b", { rename: r.async, platform: "win32", sleep: async () => {} }), { code: "EPERM" });
  assert.equal(r.calls.length, 10);
});

test("the folder is ~/AutoDOM unless AUTODOM_APP_DIR is set", () => {
  assert.equal(appDir({}, "/home/u"), join("/home/u", "AutoDOM"));
  assert.equal(appDir({ AUTODOM_APP_DIR: "/x/y" }, "/home/u"), "/x/y");
});
test("installKind tells owned, clone and bundle apart", () => {
  assert.equal(installKind("/h/AutoDOM/server", { appDir: "/h/AutoDOM", isGit: false }), "owned");
  assert.equal(installKind("/src/autodom/server", { appDir: "/h/AutoDOM", isGit: true }), "clone");
  assert.equal(installKind("/dl/autodom-8.4.0-share/server", { appDir: "/h/AutoDOM", isGit: false }), "bundle");
});
test("ownedInstall: the app's own server folder, reached through a symlink", () => {
  const t = realpathSync(tmp());
  mkdirSync(join(t, "home", "AutoDOM", "server"), { recursive: true });
  symlinkSync(join(t, "home"), join(t, "link"));
  const realServer = join(t, "home", "AutoDOM", "server");
  const linkedServer = join(t, "link", "AutoDOM", "server");
  // The server is reached through the link; the home folder is the real one.
  assert.deepEqual(ownedInstall(linkedServer, { env: {}, home: join(t, "home") }), {
    kind: "owned",
    root: join(t, "home", "AutoDOM"),
  });
  // The server is the real path; AUTODOM_APP_DIR names the link. root is reported as configured.
  assert.deepEqual(ownedInstall(realServer, { env: { AUTODOM_APP_DIR: join(t, "link", "AutoDOM") }, home: "/nowhere" }), {
    kind: "owned",
    root: join(t, "link", "AutoDOM"),
  });
});
test("ownedInstall: a clone and a bundle", () => {
  const t = realpathSync(tmp());
  mkdirSync(join(t, "src", "autodom", ".git"), { recursive: true });
  mkdirSync(join(t, "src", "autodom", "server"), { recursive: true });
  mkdirSync(join(t, "dl", "share", "server"), { recursive: true });
  const env = { AUTODOM_APP_DIR: join(t, "AutoDOM") };
  assert.deepEqual(ownedInstall(join(t, "src", "autodom", "server"), { env }), { kind: "clone", root: join(t, "src", "autodom") });
  assert.deepEqual(ownedInstall(join(t, "dl", "share", "server"), { env }), { kind: "bundle", root: join(t, "dl", "share") });
});
test("the install record merges and survives a bad file", () => {
  const d = tmp();
  assert.deepEqual(readInstallRecord(d), { launcherVersion: null, source: null, marker: null });
  writeInstallRecord(d, { launcherVersion: "8.5.0", source: "npm" });
  writeInstallRecord(d, { marker: "ab" });
  assert.deepEqual(readInstallRecord(d), { launcherVersion: "8.5.0", source: "npm", marker: "ab" });
  writeFileSync(join(d, "install.json"), "{oops");
  assert.deepEqual(readInstallRecord(d), { launcherVersion: null, source: null, marker: null });
});
test("the marker is created once and rewritten after the extension folder is replaced", () => {
  const d = tmp();
  assert.equal(ensureInstallMarker(d), null);                       // no extension yet
  mkdirSync(join(d, "extension")); writeFileSync(join(d, "extension", "manifest.json"), "{}");
  const m = ensureInstallMarker(d);
  assert.match(m, /^[a-f0-9]{32}$/);
  assert.deepEqual(JSON.parse(readFileSync(join(d, "extension", MARKER_FILE), "utf8")), { marker: m });
  writeFileSync(join(d, "extension", MARKER_FILE), "{}");            // an update swapped the folder
  assert.equal(ensureInstallMarker(d), m);                           // same value, file restored
  assert.deepEqual(JSON.parse(readFileSync(join(d, "extension", MARKER_FILE), "utf8")), { marker: m });
});
test("launcherTooOld", () => {
  assert.equal(launcherTooOld("8.5.0", "8.6.0"), true);
  assert.equal(launcherTooOld("8.10.0", "8.9.0"), false);        // numeric, not string, comparison
  assert.equal(launcherTooOld("8.6.0", "8.6.0"), false);
  assert.equal(launcherTooOld("8.6.0", undefined), false);
  assert.equal(launcherTooOld(null, "8.6.0"), false);
});
test("the install record is replaced, not truncated", () => {
  const d = tmp();
  writeInstallRecord(d, { launcherVersion: "8.5.0", source: "npm" });
  const first = statSync(join(d, "install.json")).ino;
  writeInstallRecord(d, { launcherVersion: "8.6.0" });
  assert.notEqual(statSync(join(d, "install.json")).ino, first);     // a new file renamed over the old one
  assert.deepEqual(readdirSync(d), ["install.json"]);                 // no temporary file left behind
  assert.deepEqual(readInstallRecord(d), { launcherVersion: "8.6.0", source: "npm", marker: null });
});
test("writeInstallRecord never throws", () => {
  const d = tmp(); const f = join(d, "a-file"); writeFileSync(f, "x");
  assert.doesNotThrow(() => writeInstallRecord(join(f, "sub"), { source: "npm" }));   // parent is a file
  assert.deepEqual(readInstallRecord(join(f, "sub")), { launcherVersion: null, source: null, marker: null });
  assert.equal(existsSync(join(f, "sub")), false);
});
