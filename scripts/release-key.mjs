#!/usr/bin/env node
// Makes the key that signs AutoDOM's updates. For the maintainer, once:
//
//   node scripts/release-key.mjs
//
// The private half goes to ~/.autodom-release/update-key.pem, encrypted with a passphrase. It never belongs
// on GitHub, in a secret, or in this folder. The public half is added to server/update-keys.json, which
// every install carries. Keep a copy of the private file somewhere safe: without it no update can be signed
// for the installs that know only this key.
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { askPassphrase } from "./release-prompt.mjs";

const root = resolve(process.env.AUTODOM_RELEASE_ROOT || join(dirname(fileURLToPath(import.meta.url)), ".."));
const file = join(process.env.AUTODOM_RELEASE_DIR || join(homedir(), ".autodom-release"), "update-key.pem");
const keysFile = join(root, "server", "update-keys.json");

try {
  if (existsSync(file)) throw new Error(`${file} exists already. To replace the key, move that file away first and read docs/RELEASE-SIGNING.md.`);
  const [passphrase, again] = await askPassphrase(["Passphrase for the new key: ", "Again: "]);
  if (passphrase.length < 10) throw new Error("Use at least 10 characters.");
  if (passphrase !== again) throw new Error("The two are not the same.");

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase }), { mode: 0o600, flag: "wx" });
  const list = JSON.parse(readFileSync(keysFile, "utf8"));
  list.keys.push(publicKey.export({ type: "spki", format: "der" }).toString("base64"));
  writeFileSync(keysFile, JSON.stringify(list, null, 2) + "\n");
  console.log(`Private key: ${file} (keep a copy somewhere safe)\nPublic key:  added to ${keysFile}. Commit that file.`);
} catch (err) {
  console.error(`✘ ${err.message}`);
  process.exit(1);
}
