#!/usr/bin/env node
// Signs the built extension as a CRX3, with nothing but node:crypto: this runs where the signing key
// is, and other people's code should not.
//
//   PEM="$(cat key.pem)" node scripts/pack-crx.mjs --zip dist/autodom-chrome-1.2.3.zip --out dist/autodom-1.2.3.crx --id <extension id>
//
// The format (chromium/components/crx_file/crx3.proto): "Cr24", version 3, header length, header, zip.
// The header is a protobuf with the public key and the RSA signature (field 2) and the signed data (field
// 10000), which holds the ID. Signed is "CRX3 SignedData\0", the length of that data, the data, the zip.
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

function varint(n) {
  const out = [];
  for (; n > 127; n = Math.floor(n / 128)) out.push((n % 128) | 128);
  return Buffer.from([...out, n]);
}
// A length-delimited protobuf field.
const field = (number, bytes) => Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
const uint32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const publicKeyOf = (pem) => createPublicKey(createPrivateKey(pem)).export({ type: "spki", format: "der" });
const rawId = (publicKey) => createHash("sha256").update(publicKey).digest().subarray(0, 16);

/** The extension ID that belongs to a private key: 32 letters from a to p. */
export function extensionIdOf(pem) {
  return [...rawId(publicKeyOf(pem)).toString("hex")].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
}

export function packCrx(zip, pem) {
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== "rsa") throw new Error("the signing key has to be an RSA key");
  const publicKey = publicKeyOf(pem);
  const signedData = field(1, rawId(publicKey));
  const signature = sign("sha256", Buffer.concat([Buffer.from("CRX3 SignedData\0", "latin1"), uint32(signedData.length), signedData, zip]), key);
  const header = Buffer.concat([field(2, Buffer.concat([field(1, publicKey), field(2, signature)])), field(10000, signedData)]);
  return Buffer.concat([Buffer.from("Cr24", "latin1"), uint32(3), uint32(header.length), header, zip]);
}

function main(argv, env) {
  const arg = (name) => argv[argv.indexOf(name) + 1];
  const [zip, out, id] = ["--zip", "--out", "--id"].map((n) => (argv.includes(n) ? arg(n) : null));
  if (!zip || !out || !env.PEM) throw new Error("needs --zip, --out and the key in PEM");
  let own;
  try {
    own = extensionIdOf(env.PEM);
  } catch {
    throw new Error("PEM is not a readable private key"); // without the parser's text
  }
  if (id && id !== own) throw new Error(`this is not the key of ${id}, it belongs to ${own}`);
  writeFileSync(out, packCrx(readFileSync(zip), env.PEM));
  console.log(`${out}: signed for ${own}`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2), process.env);
  } catch (err) {
    console.error(`✘ ${err.message}`);
    process.exit(1);
  }
}
