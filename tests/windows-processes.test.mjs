// Which processes a test left running on Windows (tests/helpers/windows-processes.cjs). The rows
// are what PowerShell gives; asking PowerShell itself is the one part that needs Windows.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import windows from "./helpers/windows-processes.cjs";

const START = 1_000_000;
const row = (pid, parent, command = "node index.js --port 19876", created = START + 500) => ({ pid, parent, created, command });
const BROKER = "node C:\\autodom\\server\\index.js --bridge-only --port 19876";
const pick = (rows, more) => windows.leftovers(rows, { self: 1, since: START, children: [], locks: [], ...more }).sort((a, b) => a - b);

test("a server the test started, and what that server started, are the test's", () => {
  assert.deepEqual(pick([row(10, 1), row(11, 10), row(12, 11)], { children: [10] }), [10, 11, 12]);
});

test("a broker is found when the server that started it has gone", () => {
  assert.deepEqual(pick([row(11, 10, BROKER)], { children: [10] }), [11]);
});

test("a broker further down is found by the lock file in the test's folder", () => {
  assert.deepEqual(pick([row(12, 11, BROKER)], { locks: [12] }), [12]);
});

test("nothing else is touched", () => {
  const rows = [
    row(1, 0, "node --test"), // the test itself
    row(20, 5), // somebody's own server
    row(21, 20, BROKER), // and its broker
    row(30, 10, BROKER, START - 60_000), // Windows used the number 10 before: older than the test
    row(31, 6, "node other-tool.js"), // a lock file names it, but it is no bridge
    row(32, 6, BROKER, START - 1), // a bridge from before the test
  ];
  assert.deepEqual(pick(rows, { children: [10], locks: [31, 32, 1] }), []);
});

test("a parent loop ends", () => {
  assert.deepEqual(pick([row(10, 11), row(11, 10)], { children: [10] }), [10, 11]);
});

test("PowerShell's answer is read: many rows, one row, none, or no answer", () => {
  const one = { ProcessId: 10, ParentProcessId: 1, Created: START, CommandLine: "node a.js" };
  const read = { pid: 10, parent: 1, created: START, command: "node a.js" };
  assert.deepEqual(windows.parse(JSON.stringify([one, { ...one, ProcessId: 11, CommandLine: null }])), [read, { ...read, pid: 11, command: "" }]);
  assert.deepEqual(windows.parse(JSON.stringify(one)), [read], "a single row comes without a list");
  for (const nothing of ["", "\r\n", "null", "not json", undefined]) assert.deepEqual(windows.parse(nothing), []);
});

test("every process this one starts is remembered", async () => {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore", windowsHide: true });
  await new Promise((done) => child.once("exit", done));
  assert.ok(windows.started().includes(child.pid));
});

test("on Windows the real query lists this process", { skip: process.platform !== "win32" }, () => {
  const mine = windows.list().find((r) => r.pid === process.pid);
  assert.ok(mine, "found");
  assert.ok(Math.abs(mine.created - (Date.now() - process.uptime() * 1000)) < 5000, String(mine.created));
});
