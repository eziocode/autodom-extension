// scripts/check-signed-firefox.mjs and firefox-signature.mjs: what Mozilla gives back, or a person attaches,
// is the add-on that this tag builds, with a good signature and nothing more. The signatures here are of a
// test's own root certificate (test-ca.mjs), which only the function takes, never the command.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkSignedFirefox } from "../scripts/check-signed-firefox.mjs";
import { FIREFOX_ID } from "../scripts/firefox-manifest.mjs";
import { mozillaRoot, verifySignature } from "../scripts/firefox-signature.mjs";
import { testCa } from "./helpers/test-ca.mjs";
import { zip } from "./helpers/zip.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/check-signed-firefox.mjs", import.meta.url));
const LONG = `${"a-long-folder-name/".repeat(6)}a.js`; // its line in the list is folded twice
const FILES = { "manifest.json": "{}", "background/a.js": "let a;", "icons/i.png": "\0png", [LONG]: "x", "META-INF/cose.manifest": "list", "META-INF/cose.sig": "sig" };
const BUILT = Object.fromEntries(Object.entries(FILES).filter(([n]) => !n.startsWith("META-INF/")));
const skip = spawnSync("openssl", ["version"]).status !== 0 && "needs openssl";
const ca = skip ? null : testCa({ id: FIREFOX_ID });

function put(files, built = BUILT) {
  const dir = mkdtempSync(join(tmpdir(), "check-signed-"));
  const [xpi, build] = [join(dir, "a.xpi"), join(dir, "build")];
  writeFileSync(xpi, zip(files));
  for (const [name, text] of Object.entries(built)) {
    mkdirSync(dirname(join(build, name)), { recursive: true });
    writeFileSync(join(build, name), text);
  }
  return { xpi, build };
}

test("the add-on as built, with a good signature", { skip }, () => {
  assert.equal(checkSignedFirefox({ ...put({ ...FILES, ...ca.seal(FILES) }), root: ca.root }), 4);
});

test("one byte changed in any file, one file more or less: refused and named", { skip }, () => {
  const good = { ...FILES, ...ca.seal(FILES) };
  const check = (files) => () => checkSignedFirefox({ ...put(files), root: ca.root });
  for (const [name, data] of Object.entries(good)) {
    const other = Buffer.from(data);
    other[other.length >> 1] ^= 1;
    assert.throws(check({ ...good, [name]: other }), name.endsWith(".rsa") || name.endsWith(".sf") ? /not good|not one|not Mozilla's/ : name.endsWith(".mf") ? /manifest\.mf/ : new RegExp(`${name} is not as it was signed`), name);
    const { [name]: _, ...less } = good;
    assert.throws(check(less), /was signed, but is missing|carries no signature/, name);
    assert.throws(check({ ...good, [name]: "" }), undefined, name);
  }
  assert.throws(check({ ...good, "background/extra.js": "x" }), /extra\.js is not covered by the signature/);
  for (const name of ["META-INF/extra", "meta-inf/x.js", "META-INF/MOZILLA.RSA"]) assert.throws(check({ ...good, [name]: "x" }), /does not belong to a signature/, name);
  assert.throws(check({ ...FILES, "META-INF/mozilla.rsa": "a name is no signature", "META-INF/mozilla.sf": "x", "META-INF/manifest.mf": "x" }), /not good/);
});

test("signed well, but not what this tag builds", { skip }, () => {
  const check = (files, built) => () => checkSignedFirefox({ ...put({ ...files, ...ca.seal(files) }, built), root: ca.root });
  assert.throws(check({ ...FILES, "background/a.js": "let b;" }), /background\/a\.js differs/);
  assert.throws(check({ ...FILES, "b.js": "x" }), /b\.js is not in the build/);
  assert.throws(check(FILES, { ...BUILT, "c.js": "x" }), /c\.js is missing/);
});

test("a good signature of somebody else's, for another add-on, or with a certificate for something else", { skip }, () => {
  const check = (by, options) => () => verifySignature(new Map(Object.entries({ ...FILES, ...by.seal(FILES) }).map(([n, d]) => [n, Buffer.from(d)])), { id: FIREFOX_ID, root: ca.root, ...options });
  assert.doesNotThrow(check(ca));
  assert.throws(check(testCa({ id: FIREFOX_ID })), /does not go back to Mozilla's root/, "the same names, another root");
  assert.throws(check(ca, { root: mozillaRoot() }), /does not go back to Mozilla's root/);
  assert.throws(check(ca, { id: "other@x.test" }), /for another add-on/);
  const mail = testCa({ id: FIREFOX_ID, eku: "emailProtection" });
  assert.throws(check(mail, { root: mail.root }), /not one for signing add-ons/);
  assert.throws(check(ca, { now: Date.now() + 40 * 86400e3 }), /out of date/);
  assert.throws(check(ca, { openssl: "/none/openssl" }), /command openssl is missing/);
});

test("the command goes by Mozilla's root, and has no option for another", { skip }, () => {
  const { xpi, build } = put({ ...FILES, ...ca.seal(FILES) });
  for (const more of [[], ["--root", "x"], ["--ca", "x"]]) {
    const r = spawnSync(process.execPath, [SCRIPT, "--xpi", xpi, "--build", build, ...more], { encoding: "utf8" });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /does not go back to Mozilla's root/);
  }
  const r = spawnSync(process.execPath, [SCRIPT, "--xpi", xpi, "--build", build], { encoding: "utf8", env: { ...process.env, PATH: "/none" } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /openssl is missing/);
});
