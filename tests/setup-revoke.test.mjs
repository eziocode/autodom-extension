// `autodom revoke`: a new token for every running server, in plain words.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { linkFilePath, runningPorts, writeLinkFile } from "../server/link-auth.js";
import { runRevoke } from "../server/setup/revoke.js";

async function revoke({ ports = [], port = null, answers = {} } = {}) {
  const lines = [];
  const asked = [];
  const code = await runRevoke({
    port,
    ports: async () => ports,
    revoke: async (p) => (asked.push(p), answers[p]),
    log: (l) => lines.push(l),
  });
  return { code, asked, text: lines.join("\n") };
}

test("every running server gets a new token", async () => {
  const r = await revoke({ ports: [9876, 9877], answers: { 9876: { ok: true, browsers: 1, programs: 2 }, 9877: { ok: true, browsers: 0, programs: 0 } } });
  assert.equal(r.code, 0);
  assert.deepEqual(r.asked, [9876, 9877]);
  assert.match(r.text, /port 9876.*1 browser and 2 programs/);
  assert.match(r.text, /port 9877/);
  assert.match(r.text, /link again by themselves/);
});

test("--port names one of them", async () => {
  const r = await revoke({ port: 9877, ports: [9876, 9877], answers: { 9877: { ok: true, browsers: 0, programs: 1 } } });
  assert.deepEqual(r.asked, [9877]);
});

test("nothing running: nothing to revoke", async () => {
  const r = await revoke();
  assert.equal(r.code, 0);
  assert.match(r.text, /No AutoDOM server is running/);
});

test("a server that could not do it is named, and the command fails", async () => {
  const r = await revoke({ ports: [9876, 9877], answers: { 9876: { ok: false, error: "no answer" }, 9877: { ok: true, browsers: 0, programs: 0 } } });
  assert.equal(r.code, 1);
  assert.match(r.text, /9876.*no answer/);
  assert.deepEqual(r.asked, [9876, 9877], "the others are still done");
});

test("which servers are running", async () => {
  assert.deepEqual(await runningPorts(), []);
  await writeLinkFile(9901, { pid: process.pid, token: "t" });
  await writeLinkFile(9900, { pid: process.pid, token: "t" });
  await writeLinkFile(9902, { pid: 2 ** 22 + 11, token: "t" });
  writeFileSync(linkFilePath("x"), "{}");
  assert.deepEqual(await runningPorts(), [9900, 9901]);
});
