// An install takes an update only when the maintainer signed it (server/update-utils.js).
import box from "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitUpdateToTag, loadUpdate, readUpdateKeys, signUpdate, verifyUpdate } from "../server/update-utils.js";

const pair = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateKey, key: publicKey.export({ type: "spki", format: "der" }).toString("base64") };
};
const A = pair();
const B = pair();
const COMMIT = "c".repeat(40);
const update = (version) => ({ schemaVersion: 1, extensionId: "kpjdffgogiajnkajnjneiboaincnaokf", version, commit: COMMIT, artifacts: { zip: { url: "u", sha256: "a".repeat(64) } } });

test("signed and unchanged: the update as it was signed", () => {
  const doc = JSON.parse(JSON.stringify(signUpdate(update("9.0.0"), A.privateKey)));
  assert.deepEqual(verifyUpdate(doc, [A.key]), update("9.0.0"));
  assert.deepEqual(verifyUpdate(doc, [B.key, A.key]), update("9.0.0"), "any key of the list will do");
});

test("anything else is refused", () => {
  const doc = signUpdate(update("9.0.0"), A.privateKey);
  const other = signUpdate(update("9.0.1"), A.privateKey);
  for (const [why, bad, keys = [A.key]] of [
    ["another key", doc, [B.key]],
    ["no key", doc, []],
    ["a changed byte", { ...doc, payload: doc.payload.replace("9.0.0", "9.0.2") }],
    ["another update's signature", { ...doc, signatures: other.signatures }],
    ["no signature", { ...doc, signatures: [] }],
    ["signatures is no list", { ...doc, signatures: "x" }],
    ["a signature that is no text", { ...doc, signatures: [{ key: doc.signatures[0].key, sig: 5 }] }],
    ["the plain manifest", update("9.0.0")],
    ["nothing", null],
    ["a key that is none", doc, ["bm9rZXk="]],
  ]) {
    assert.throws(() => verifyUpdate(bad, keys), /not signed/, why);
  }
  // Two signatures while a key is being replaced: one that this install knows is enough.
  const both = { ...doc, signatures: [...signUpdate(update("9.0.0"), B.privateKey).signatures, ...doc.signatures] };
  assert.equal(verifyUpdate(both, [A.key]).version, "9.0.0");
});

test("the keys an install ships with", async () => {
  assert.deepEqual(await readUpdateKeys(box.tmp), [], "none yet");
  writeFileSync(join(box.tmp, "update-keys.json"), JSON.stringify({ keys: [A.key] }));
  assert.deepEqual(await readUpdateKeys(box.tmp), [A.key]);
  for (const broken of ["{", '{"keys":"x"}', '{"keys":[5]}', "[]"]) {
    writeFileSync(join(box.tmp, "update-keys.json"), broken);
    await assert.rejects(readUpdateKeys(box.tmp), /update-keys\.json/, `${broken}: refuse, not fall back`);
  }
  const shipped = JSON.parse(readFileSync(new URL("../server/update-keys.json", import.meta.url), "utf8"));
  assert.ok(Array.isArray(shipped.keys));
});

test("where the update is read from", async () => {
  const site = {};
  const load = (keys) => loadUpdate({ metadataUrl: "https://x.test/updates.json", keys, fetchJson: async (url) => site[url.split("/").at(-1)] ?? null });
  site["updates.json"] = update("9.1.0");
  assert.deepEqual(await load([]), { metadata: update("9.1.0"), waiting: null }, "without a key: by checksum");
  await assert.rejects(load([A.key]), /9\.1\.0 is published, but not signed yet/);
  site["updates-signed.json"] = signUpdate(update("9.0.0"), A.privateKey);
  assert.deepEqual(await load([A.key]), { metadata: update("9.0.0"), waiting: "9.1.0" });
  site["updates-signed.json"] = signUpdate(update("9.1.0"), A.privateKey);
  assert.deepEqual(await load([A.key]), { metadata: update("9.1.0"), waiting: null });
  site["updates-signed.json"] = signUpdate(update("9.2.0"), B.privateKey);
  await assert.rejects(load([A.key]), /not signed/);
  delete site["updates.json"];
  site["updates-signed.json"] = signUpdate(update("9.1.0"), A.privateKey);
  assert.equal((await load([A.key])).metadata.version, "9.1.0", "the unsigned file is not needed");
});

test("a clone moves to the signed commit only", async () => {
  const calls = [];
  const git = async (args) => (calls.push(args.join(" ")), args[0] === "rev-parse" ? `${"d".repeat(40)}\n` : "");
  await assert.rejects(gitUpdateToTag("/r", "9.0.0", git, { commit: COMMIT }), /not the signed one/);
  assert.ok(!calls.some((c) => c.includes("checkout")), "nothing was checked out");
  const good = async (args) => (calls.push(args.join(" ")), args[0] === "rev-parse" ? `${COMMIT}\n` : "");
  assert.deepEqual(await gitUpdateToTag("/r", "9.0.0", good, { commit: COMMIT }), { tag: "v9.0.0", commit: COMMIT });
  assert.match(calls.at(-1), new RegExp(`checkout ${COMMIT}$`), "by commit, since a tag can move in between");
});
