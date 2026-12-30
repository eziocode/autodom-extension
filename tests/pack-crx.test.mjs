// The CRX packer (scripts/pack-crx.mjs), which signs the extension with nothing but node:crypto.
// Checked by a reader of its own, written from the format, and where Chrome is installed against a
// CRX that Chrome packed.
import box from "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { extensionIdOf, packCrx } from "../scripts/pack-crx.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/pack-crx.mjs", import.meta.url));
const CHROME = process.env.CHROME_BIN || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" });

// [field number, bytes] of a protobuf message with length-delimited fields only.
function fields(buf) {
  const out = [];
  let at = 0;
  const varint = () => {
    let n = 0;
    for (let shift = 0; ; shift += 7) {
      const b = buf[at++];
      n += (b & 0x7f) * 2 ** shift;
      if (!(b & 0x80)) return n;
    }
  };
  while (at < buf.length) {
    const tag = varint();
    assert.equal(tag & 7, 2, "length-delimited");
    const len = varint();
    out.push([tag >>> 3, buf.subarray(at, (at += len))]);
  }
  return out;
}

// Reads a CRX3 and checks its signatures. Returns { id, zip }.
function readCrx(crx) {
  assert.equal(crx.subarray(0, 4).toString("latin1"), "Cr24");
  assert.equal(crx.readUInt32LE(4), 3);
  const headerSize = crx.readUInt32LE(8);
  const header = fields(crx.subarray(12, 12 + headerSize));
  const zip = crx.subarray(12 + headerSize);
  const signedData = header.find(([n]) => n === 10000)[1];
  const crxId = fields(signedData).find(([n]) => n === 1)[1];
  const size = Buffer.alloc(4);
  size.writeUInt32LE(signedData.length);
  const message = Buffer.concat([Buffer.from("CRX3 SignedData\0", "latin1"), size, signedData, zip]);
  const proofs = header.filter(([n]) => n === 2).map(([, p]) => Object.fromEntries(fields(p)));
  assert.ok(proofs.length >= 1, "signed with RSA");
  for (const p of proofs) assert.ok(verify("sha256", message, createPublicKey({ key: p[1], format: "der", type: "spki" }), p[2]), "the signature holds");
  assert.ok(proofs.some((p) => createHash("sha256").update(p[1]).digest().subarray(0, 16).equals(crxId)), "the ID belongs to a key that signed");
  return { id: [...crxId.toString("hex")].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join(""), zip };
}

function extensionZip() {
  const dir = join(box.tmp, "ext");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "t", version: "1.0.0" }));
  const zip = join(box.tmp, "ext.zip");
  if (!existsSync(zip)) execFileSync("zip", ["-qr", zip, "."], { cwd: dir });
  return { dir, zip };
}

test("a packed extension verifies and carries the ID of its key", { skip: process.platform === "win32" }, () => {
  const zip = readFileSync(extensionZip().zip);
  const read = readCrx(packCrx(zip, PEM));
  assert.equal(read.id, extensionIdOf(PEM));
  assert.match(read.id, /^[a-p]{32}$/);
  assert.ok(read.zip.equals(zip), "the archive is unchanged");
});

test("the reader notices a changed archive", { skip: process.platform === "win32" }, () => {
  const crx = packCrx(readFileSync(extensionZip().zip), PEM);
  crx[crx.length - 30] ^= 1;
  assert.throws(() => readCrx(crx), /signature holds/);
});

test("the same as Chrome packs it", { skip: !existsSync(CHROME) && "needs Chrome" }, () => {
  const { dir } = extensionZip();
  const key = join(box.tmp, "k.pem");
  writeFileSync(key, PEM, { mode: 0o600 });
  spawnSync(CHROME, [`--pack-extension=${dir}`, `--pack-extension-key=${key}`, "--no-message-box", `--user-data-dir=${join(box.tmp, "profile")}`, "--headless=new"], { timeout: 30000 });
  const theirs = readCrx(readFileSync(`${dir}.crx`));
  assert.equal(theirs.id, extensionIdOf(PEM));
});

test("the command takes the key from the environment and refuses a wrong one", { skip: process.platform === "win32" }, () => {
  const { zip } = extensionZip();
  const out = join(box.tmp, "out.crx");
  const run = (args, env) => spawnSync(process.execPath, [SCRIPT, "--zip", zip, "--out", out, ...args], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" });
  const ok = run(["--id", extensionIdOf(PEM)], { PEM });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(readCrx(readFileSync(out)).id, extensionIdOf(PEM));
  assert.ok(statSync(out).size > 500);
  const wrong = run(["--id", "a".repeat(32)], { PEM });
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /not the key of/);
  const none = run([], {});
  assert.equal(none.status, 1);
  const bad = run([], { PEM: "not a key SECRETSECRET" });
  assert.equal(bad.status, 1);
  assert.ok(!`${bad.stderr}${bad.stdout}`.includes("SECRETSECRET"), "the key is never printed");
});
