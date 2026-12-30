// scripts/check-signed-firefox.mjs: what Mozilla gives back, or a person attaches, is the add-on that
// this tag builds, and nothing more than a signature was added.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../scripts/check-signed-firefox.mjs", import.meta.url));
const FILES = { "manifest.json": "{}", "background/a.js": "let a;", "icons/i.png": "\0png" };
const SIGNATURE = { "META-INF/mozilla.rsa": "sig", "META-INF/manifest.mf": "list", "META-INF/cose.sig": "sig" };

// change(dir): what differs in the signed one.
function check(change = () => {}) {
  const root = mkdtempSync(join(tmpdir(), "check-signed-"));
  const put = (dir, files) => {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
  };
  const [build, signed, xpi] = ["build", "signed", "a.xpi"].map((n) => join(root, n));
  put(build, FILES);
  cpSync(build, signed, { recursive: true });
  put(signed, SIGNATURE);
  change({ signed, put: (files) => put(signed, files), remove: (name) => rmSync(join(signed, name)) });
  execFileSync("zip", ["-qr", xpi, "."], { cwd: signed });
  const r = spawnSync(process.execPath, [SCRIPT, "--xpi", xpi, "--build", build], { encoding: "utf8" });
  return { code: r.status, text: r.stdout + r.stderr };
}

const skip = process.platform === "win32";

test("the add-on as built, with Mozilla's signature", { skip }, () => {
  const r = check();
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /3 files/);
});

test("another content, a file more, a file less or no signature is refused and named", { skip }, () => {
  for (const [change, text] of [
    [({ put }) => put({ "background/a.js": "let b;" }), /background\/a\.js differs/],
    [({ put }) => put({ "background/extra.js": "x" }), /background\/extra\.js is not in the build/],
    [({ put }) => put({ "extra/META-INF/x.js": "x" }), /extra\/META-INF\/x\.js is not in the build/],
    [({ remove }) => remove("icons/i.png"), /icons\/i\.png is missing/],
    [({ remove }) => remove("META-INF/mozilla.rsa"), /no Mozilla signature/],
  ]) {
    const r = check(change);
    assert.equal(r.code, 1);
    assert.match(r.text, text);
  }
});
