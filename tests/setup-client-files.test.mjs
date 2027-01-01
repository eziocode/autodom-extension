// Safe changes to files of other programs (server/setup/client-files.js), and what setup remembers
// of them (server/setup/record.js). Everything is in a temporary folder.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, utimesSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changeFiles } from "../server/setup/client-files.js";
import { openRecord } from "../server/setup/record.js";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const posix = { skip: process.platform === "win32" };
const dir = () => mkdtempSync(join(tmpdir(), "files-"));
const to = (text) => () => text;

test("a change keeps the file's mode and makes a backup; no change writes nothing", posix, () => {
  const d = dir();
  const file = join(d, "a.json");
  writeFileSync(file, "old");
  chmodSync(file, 0o640);
  assert.deepEqual(changeFiles([{ file, edit: to("old") }]), [{ file, changed: false, created: false }]);
  assert.deepEqual(readdirSync(d), ["a.json"]);
  const [res] = changeFiles([{ file, edit: to("new") }]);
  assert.equal(readFileSync(file, "utf8"), "new");
  assert.equal(readFileSync(res.backup, "utf8"), "old");
  assert.match(res.backup, /a\.json\.autodom-backup-\d{8}-\d{6}$/);
  assert.equal(statSync(file).mode & 0o777, 0o640);
  assert.equal(statSync(res.backup).mode & 0o777, 0o640, "a backup is no more open than the file");
  assert.equal(readdirSync(d).length, 2);
});

test("a missing file is made with its folders, for the user alone, without a backup", posix, () => {
  const file = join(dir(), "x", "y", "a.json");
  assert.deepEqual(changeFiles([{ file, edit: (t) => (assert.equal(t, null), "new") }]), [{ file, changed: true, created: true, folder: join(file, "..", "..") }]);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(changeFiles([{ file, edit: to(null) }]), [{ file, changed: true, created: false, removed: true }]);
  assert.equal(existsSync(file), false);
});

test("when one of several files fails, all are as they were, and nothing is left behind", posix, () => {
  const d = dir();
  const [a, b, c] = ["a", "new/b", "c"].map((n) => join(d, n));
  writeFileSync(a, "A");
  writeFileSync(c, "C");
  let n = 0;
  const rename = (from, dest) => {
    if (dest.endsWith("/c") && n++ === 0) throw new Error("disk full");
    renameSync(from, dest);
  };
  assert.throws(() => changeFiles([a, b, c].map((file) => ({ file, edit: to("x") })), { rename }), /disk full/);
  assert.deepEqual([readFileSync(a, "utf8"), readFileSync(c, "utf8"), readdirSync(d).sort()], ["A", "C", ["a", "c"]]);
  // An edit that throws does so before anything is written.
  assert.throws(() => changeFiles([{ file: a, edit: to("x") }, { file: c, edit: () => { throw new Error("no"); } }]), /no/);
  assert.equal(readFileSync(a, "utf8"), "A");
});

test("a file that another program saves meanwhile, a read-only one and a link to nothing are left", posix, () => {
  const d = dir();
  const file = join(d, "a");
  writeFileSync(file, "A");
  const edit = () => (writeFileSync(file, "theirs"), "x");
  assert.throws(() => changeFiles([{ file, edit }]), /changed while it was being rewritten/);
  assert.deepEqual([readFileSync(file, "utf8"), readdirSync(d)], ["theirs", ["a"]]);
  chmodSync(file, 0o400);
  if (process.getuid() !== 0) assert.throws(() => changeFiles([{ file, edit: to("x") }]), /read-only/);
  const link = join(d, "link");
  symlinkSync(join(d, "nothing"), link);
  assert.throws(() => changeFiles([{ file: link, edit: to("x") }]), /link/);
  assert.equal(existsSync(join(d, "nothing")), false);
});

test("a link stays a link", posix, () => {
  const d = dir();
  const [real, link] = [join(d, "real"), join(d, "link")];
  writeFileSync(real, "A");
  symlinkSync(real, link);
  const [{ backup }] = changeFiles([{ file: link, edit: to("B") }]);
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(readFileSync(real, "utf8"), "B");
  assert.ok(backup.startsWith(link));
});

// "Outside" is a temporary folder too: were the guard broken, the test must not write to a real home.
test("under test nothing outside the test's folder is written, also through a link", posix, () => {
  const [allowed, outside] = [dir(), dir()];
  const env = { ...process.env, AUTODOM_TEST_ROOT: allowed };
  const link = join(allowed, "out");
  symlinkSync(outside, link);
  for (const file of [join(outside, "a"), join(link, "a")]) {
    assert.throws(() => changeFiles([{ file, edit: to("x") }], { env }), { code: "AUTODOM_TEST_GUARD" });
  }
  assert.deepEqual(readdirSync(outside), []);
});

test("the record keeps hashes, no contents, and only its owner can read it", posix, () => {
  const d = join(dir(), "data");
  const record = openRecord(d);
  assert.equal(record.find("client:cursor", "/f"), null);
  record.put("client:cursor", { target: "/f", entry: "autodom", written: "command: secret", created: true });
  record.put("client:cursor", { target: "/g", entry: "autodom", written: "b", created: false });
  const file = join(d, "setup.json");
  assert.ok(!readFileSync(file, "utf8").includes("secret"));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const again = openRecord(d);
  assert.equal(again.find("client:cursor", "/f").created, true);
  assert.equal(again.wrote("client:cursor", "/f", "autodom", "command: secret"), true);
  assert.equal(again.wrote("client:cursor", "/f", "autodom", "other"), false);
  // Written once more by a later setup: that setup made the file stays known.
  again.put("client:cursor", { target: "/f", entry: "autodom", written: "c", created: false });
  assert.equal(again.find("client:cursor", "/f").created, true);
  again.drop("client:cursor", "/f", "autodom");
  again.drop("client:cursor", "/g", "autodom");
  assert.deepEqual(openRecord(d).of("client:cursor"), []);
});

test("a damaged record counts as none and is kept beside the new one", posix, () => {
  const d = dir();
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "setup.json"), "{ damaged");
  const record = openRecord(d);
  assert.deepEqual(record.of("x"), []);
  assert.equal(readdirSync(d).length, 1, "reading changes nothing");
  record.put("x", { target: "/f", entry: "e", written: "w", created: false });
  assert.equal(readdirSync(d).filter((f) => f.startsWith("setup.json.damaged-")).length, 1);
  assert.equal(openRecord(d).of("x").length, 1);
});

test("text that is not UTF-8 is refused, with its line", posix, () => {
  const file = join(dir(), "a");
  writeFileSync(file, Buffer.from([0x61, 0x0a, 0xff, 0xfe]));
  assert.throws(() => changeFiles([{ file, edit: to("x") }]), (err) => err.line === 2);
  assert.deepEqual([...readFileSync(file)], [0x61, 0x0a, 0xff, 0xfe]);
});

test("when a file cannot be put back its backup stays and is named", posix, () => {
  const d = dir();
  const [a, b] = [join(d, "a"), join(d, "b")];
  writeFileSync(a, "A");
  writeFileSync(b, "B");
  // While the second fails, the client saves the first: putting it back would lose that.
  const rename = (from, dest) => {
    if (dest !== b) return renameSync(from, dest);
    writeFileSync(a, "theirs");
    throw new Error("disk full");
  };
  const err = (() => { try { changeFiles([a, b].map((file) => ({ file, edit: to("x") })), { rename }); } catch (e) { return e; } return null; })();
  assert.match(err.message, /disk full/);
  assert.equal(readFileSync(a, "utf8"), "theirs");
  assert.equal(err.kept.length, 1);
  assert.equal(err.kept[0].file, a);
  assert.equal(readFileSync(err.kept[0].backup, "utf8"), "A");
  assert.ok(err.message.includes(err.kept[0].backup), err.message);
  assert.equal(readdirSync(d).length, 3, "the backup of b, which did not change, is gone");
});

test("what is done after the writes counts: when it fails the files are put back", posix, () => {
  const d = dir();
  const file = join(d, "a");
  writeFileSync(file, "A");
  assert.throws(() => changeFiles([{ file, edit: to("B") }], { commit: () => { throw new Error("no record"); } }), /no record/);
  assert.deepEqual([readFileSync(file, "utf8"), readdirSync(d)], ["A", ["a"]]);
});

test("two setups at once keep each other's notes, and a lock that was left behind does not block", posix, async () => {
  const d = join(dir(), "data");
  const mine = openRecord(d);
  const theirs = openRecord(d);
  const item = (target) => ({ target, entry: "e", written: "w", created: false });
  mine.put("x", item("/1"));
  theirs.put("x", item("/2"));
  theirs.put("y", item("/3"));
  mine.drop("x", "/1", "e");
  assert.deepEqual([openRecord(d).of("x").map((i) => i.target), openRecord(d).of("y").length], [["/2"], 1]);

  const module = fileURLToPath(new URL("../server/setup/record.js", import.meta.url));
  const code = `import(process.argv[1]).then(({ openRecord }) => { const r = openRecord(process.argv[2]); for (let i = 0; i < 20; i++) r.put("z", { target: process.argv[3] + i, entry: "e", written: "w", created: false }); });`;
  const codes = await Promise.all(["a", "b", "c"].map((n) => new Promise((done) => spawn(process.execPath, ["-e", code, module, d, n], { stdio: "inherit" }).once("exit", done))));
  assert.deepEqual(codes, [0, 0, 0]);
  assert.equal(openRecord(d).of("z").length, 60);

  const lock = join(d, "setup.json.lock");
  writeFileSync(lock, "");
  const long = new Date(Date.now() - 60000);
  utimesSync(lock, long, long);
  mine.put("x", item("/4"));
  assert.equal(existsSync(lock), false);
  writeFileSync(lock, "");
  assert.throws(() => openRecord(d, process.env, { waitMs: 50 }).put("x", item("/5")), /another setup/);
});

test("the record's lock: a time in the future is stale, the file is named, and only one's own is released", posix, () => {
  const d = dir();
  const lock = join(d, "setup.json.lock");
  const item = { target: "/f", entry: "e", written: "w", created: false };
  writeFileSync(lock, "x");
  const ahead = new Date(Date.now() + 3600000);
  utimesSync(lock, ahead, ahead);
  openRecord(d).put("x", item);
  assert.deepEqual(readdirSync(d), ["setup.json"]);
  writeFileSync(lock, "somebody");
  assert.throws(() => openRecord(d, process.env, { waitMs: 50 }).put("x", item), (err) => err.message.includes(lock));
  assert.equal(readFileSync(lock, "utf8"), "somebody");
  // Taken over while the work went on: the new owner's lock stays.
  writeFileSync(join(d, "setup.json"), JSON.stringify({ areas: {} }));
  const old = new Date(Date.now() - 60000);
  utimesSync(lock, old, old);
  openRecord(d, process.env, { locked: () => writeFileSync(lock, "the next one") }).put("x", item);
  assert.equal(readFileSync(lock, "utf8"), "the next one");
});
