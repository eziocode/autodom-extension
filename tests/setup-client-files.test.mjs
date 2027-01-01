// Safe changes to files of other programs (server/setup/client-files.js), and what setup remembers
// of them (server/setup/record.js). Everything is in a temporary folder.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changeFiles } from "../server/setup/client-files.js";
import { openRecord } from "../server/setup/record.js";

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
  assert.deepEqual(changeFiles([{ file, edit: (t) => (assert.equal(t, null), "new") }]), [{ file, changed: true, created: true }]);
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
