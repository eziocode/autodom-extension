// tests/app-home.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appDir, installKind, readInstallRecord, writeInstallRecord, ensureInstallMarker, MARKER_FILE, launcherTooOld } from "../server/app-home.js";

const tmp = () => mkdtempSync(join(tmpdir(), "autodom app-"));   // the space is deliberate

test("the folder is ~/AutoDOM unless AUTODOM_APP_DIR is set", () => {
  assert.equal(appDir({}, "/home/u"), join("/home/u", "AutoDOM"));
  assert.equal(appDir({ AUTODOM_APP_DIR: "/x/y" }, "/home/u"), "/x/y");
});
test("installKind tells owned, clone and bundle apart", () => {
  assert.equal(installKind("/h/AutoDOM/server", { appDir: "/h/AutoDOM", isGit: false }), "owned");
  assert.equal(installKind("/src/autodom/server", { appDir: "/h/AutoDOM", isGit: true }), "clone");
  assert.equal(installKind("/dl/autodom-8.4.0-share/server", { appDir: "/h/AutoDOM", isGit: false }), "bundle");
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
