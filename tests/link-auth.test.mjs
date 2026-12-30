// The secret between AutoDOM's parts: proofs made from it, how long it lives, and the
// files it is read from (server/link-auth.js).
import box from "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, closeSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createToken, linkFilePath, linkProof, openOwnLog, readBridgeSecret, readOwnFile, removeLinkFile, writeLinkFile } from "../server/link-auth.js";
import { bridgeLockPath } from "../server/bridge-client.js";

const posix = { skip: process.platform === "win32" };
const C = "a".repeat(64);
const D = "b".repeat(64);
const ORIGIN = "chrome-extension://kpjdffgogiajnkajnjneiboaincnaokf";
const facts = { port: 9876, origin: ORIGIN, challenge: C };

test("a proof is good for one role, port, origin and challenge", () => {
  const proof = linkProof("token", "browser", facts);
  assert.match(proof, /^[0-9a-f]{64}$/);
  assert.equal(linkProof("token", "browser", { ...facts }), proof);
  const others = [
    linkProof("other", "browser", facts),
    linkProof("token", "server", facts),
    linkProof("token", "browser", { ...facts, port: 9877 }),
    linkProof("token", "browser", { ...facts, origin: ORIGIN.replace("k", "l") }),
    linkProof("token", "browser", { ...facts, challenge: D }),
  ];
  for (const other of others) assert.notEqual(other, proof);
  assert.equal(new Set(others).size, others.length);
});

test("nothing is proven for a malformed request", () => {
  for (const [why, args] of [
    ["short challenge", ["token", "browser", { ...facts, challenge: "ab" }]],
    ["challenge is not text", ["token", "browser", { ...facts, challenge: [C] }]],
    ["web page", ["token", "browser", { ...facts, origin: "https://a.test" }]],
    ["no origin", ["token", "browser", { ...facts, origin: undefined }]],
    ["unknown role", ["token", "admin", facts]],
    ["no port", ["token", "browser", { ...facts, port: 0 }]],
    ["no token", ["", "browser", facts]],
  ]) {
    assert.equal(linkProof(...args), null, why);
  }
});

test("a token ends: after a change the old one works for the grace time only", () => {
  let now = 1000;
  const t = createToken({ now: () => now, graceMs: 60 });
  const first = t.current();
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.ok(t.matches(first));
  assert.ok(t.proves("browser", facts, linkProof(first, "browser", facts)));
  assert.ok(t.rotate());
  const second = t.current();
  assert.notEqual(second, first);
  now += 59;
  assert.ok(t.matches(first) && t.matches(second), "both, for somebody who has just read the old one");
  assert.ok(t.proves("browser", facts, linkProof(first, "browser", facts)));
  now += 1;
  assert.equal(t.matches(first), false);
  assert.equal(t.proves("browser", facts, linkProof(first, "browser", facts)), false);
  assert.ok(t.matches(second));
});

test("a revoked token is dead at once; one set by the user never changes", () => {
  const t = createToken({ now: () => 1000, graceMs: 60 });
  const first = t.current();
  t.rotate({ grace: false });
  assert.equal(t.matches(first), false);
  const fixed = createToken({ fixed: "mine" });
  assert.equal(fixed.rotate(), false);
  assert.equal(fixed.current(), "mine");
  for (const no of [null, undefined, "", 5, {}, "min", "mine2"]) assert.equal(fixed.matches(no), false, String(no));
  for (const no of [null, undefined, "", 5, {}]) assert.equal(fixed.proves("browser", facts, no), false, String(no));
});

test("the server's token lies in the home folder, for its user only", posix, async () => {
  await writeLinkFile(9876, { pid: process.pid, port: 9876, token: "t1" });
  const path = linkFilePath(9876);
  assert.ok(path.startsWith(box.home), path);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(join(path, "..")).mode & 0o777, 0o700);
  assert.deepEqual(await readBridgeSecret(9876), { pid: process.pid, port: 9876, token: "t1" });
  await writeLinkFile(9876, { pid: process.pid, port: 9876, token: "t2" });
  assert.equal((await readBridgeSecret(9876)).token, "t2");
  removeLinkFile(9876, 1);
  assert.ok(existsSync(path), "another server's file stays");
  removeLinkFile(9876, process.pid);
  assert.equal(existsSync(path), false);
});

test("the browser and the IDE may have different temp folders; an older server has the lock file only", async () => {
  const lock = bridgeLockPath(9880);
  writeFileSync(lock, JSON.stringify({ pid: process.pid, port: 9880, token: "from-lock" }), { mode: 0o600 });
  assert.equal((await readBridgeSecret(9880)).token, "from-lock");
  await writeLinkFile(9880, { pid: process.pid, port: 9880, token: "from-home" });
  assert.equal((await readBridgeSecret(9880)).token, "from-home");
  // What a server that has died left behind does not hide a living one.
  await writeLinkFile(9880, { pid: 2 ** 22 + 11, port: 9880, token: "dead" });
  assert.equal((await readBridgeSecret(9880)).token, "from-lock");
  removeLinkFile(9880);
  assert.equal(await readBridgeSecret(9881), null);
});

test("a file somebody else could have written is not used", posix, () => {
  const mine = join(tmpdir(), "mine.json");
  writeFileSync(mine, "{}", { mode: 0o600 });
  assert.equal(readOwnFile(mine), "{}");
  symlinkSync(mine, join(tmpdir(), "link.json"));
  assert.equal(readOwnFile(join(tmpdir(), "link.json")), null, "a link");
  chmodSync(mine, 0o622);
  assert.equal(readOwnFile(mine), null, "others may write it");
  chmodSync(mine, 0o644);
  assert.equal(readOwnFile(mine), "{}");
  assert.equal(readOwnFile(mine, { uid: process.getuid() + 1 }), null, "another user's");
  mkdirSync(join(tmpdir(), "dir.json"));
  assert.equal(readOwnFile(join(tmpdir(), "dir.json")), null, "a folder");
  assert.equal(readOwnFile(join(tmpdir(), "none.json")), null);
});

test("a file in the way is not written into", posix, async () => {
  mkdirSync(join(linkFilePath(1), ".."), { recursive: true });
  const theirs = join(tmpdir(), "theirs");
  writeFileSync(theirs, "before");
  symlinkSync(theirs, `${linkFilePath(9882)}.${process.pid}.tmp`);
  await writeLinkFile(9882, { pid: process.pid, port: 9882, token: "t" });
  assert.equal(readFileSync(theirs, "utf8"), "before");
  assert.equal((await readBridgeSecret(9882)).token, "t");
});

test("a log in the shared temp folder is for its user only, also one from before", posix, () => {
  const path = join(tmpdir(), "own.log");
  const write = (text) => {
    const fd = openOwnLog(path);
    writeSync(fd, text);
    closeSync(fd);
  };
  write("one\n");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  chmodSync(path, 0o644);
  write("two\n");
  assert.equal(statSync(path).mode & 0o777, 0o600, "narrowed");
  assert.equal(readFileSync(path, "utf8"), "one\ntwo\n");
  const theirs = join(tmpdir(), "victim");
  writeFileSync(theirs, "before");
  symlinkSync(theirs, join(tmpdir(), "led.log"));
  assert.equal(openOwnLog(join(tmpdir(), "led.log")), null, "never through a link");
  assert.equal(readFileSync(theirs, "utf8"), "before");
  assert.equal(openOwnLog(join(tmpdir(), "no", "such", "folder.log")), null);
});
