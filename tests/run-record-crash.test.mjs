// What is on disk of a run_code run when the server ends in the middle of it, and what a resume
// does then. A session known to be in normal windows: as in 10.0.0, but for the last moment before
// an approved call.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { startBridge } from "./helpers/fake-bridge.mjs";

const HELD = { AUTODOM_CONFIRM_MODE: "true", AUTODOM_AUDIT: "0" };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const runs = (home) => (existsSync(join(home, "runs")) ? readdirSync(join(home, "runs")).filter((f) => /^code_\w+\.json$/.test(f)).map((f) => JSON.parse(readFileSync(join(home, "runs", f), "utf8"))) : []);
const sent = (bridge, tool) => bridge.frames.filter((f) => f.tool === tool).length;
// The approved call never ends, so the server can be killed while it runs.
const page = () => ({ tool }) => (tool === "delete_cookie" ? new Promise(() => {}) : { success: true, __private: false });
const CODE = `await autodom.get_page_info({}); await autodom.delete_cookie({ name: "a" }); await autodom.delete_cookie({ name: "b" }); return "end";`;

async function paused(t, code = CODE, answers) {
  const bridge = await startBridge(answers ?? page(), HELD);
  t.after(() => rmSync(bridge.home, { recursive: true, force: true }));
  const held = await bridge.call("run_code", { code });
  assert.equal(held.confirmRequired, true, JSON.stringify(held));
  await wait(200);
  return { bridge, held, runId: runs(bridge.home)[0].runId };
}
async function again(t, home) {
  const next = await startBridge(() => ({ success: true, __private: false }), { ...HELD, AUTODOM_HOME: home });
  t.after(() => next.stop());
  return next;
}

test("approved, acted, crashed: resume does not act again", async (t) => {
  const { bridge, held, runId } = await paused(t);
  assert.equal(runs(bridge.home)[0].resumable, true);
  await bridge.approve(held.confirmId);
  void bridge.call("confirm_action", { confirmId: held.confirmId }).catch(() => {});
  for (let i = 0; i < 100 && sent(bridge, "delete_cookie") < 1; i++) await wait(20);
  await bridge.kill(); // the moment the approved call is with the browser
  const next = await again(t, bridge.home);
  const r = await next.call("run_code", { resume: runId });
  assert.match(String(r.error), /is running/, JSON.stringify(r));
  assert.equal(next.frames.length, 0, "nothing was sent again");
  assert.equal((await next.call("run_get", { runId })).status, "interrupted");
});

test("resumed from disk and crashed: a second resume does not run its calls twice", async (t) => {
  const code = `await autodom.delete_cookie({ name: "a" }); for (;;) await autodom.get_page_info({});`;
  const { bridge, runId } = await paused(t, code);
  await bridge.kill();
  const second = await startBridge(({ tool }) => (tool === "get_page_info" ? new Promise(() => {}) : { success: true, __private: false }), { AUTODOM_AUDIT: "0", AUTODOM_HOME: bridge.home });
  void second.call("run_code", { resume: runId }).catch(() => {});
  for (let i = 0; i < 100 && sent(second, "get_page_info") < 1; i++) await wait(20);
  assert.equal(sent(second, "delete_cookie"), 1);
  await second.kill();
  const third = await again(t, bridge.home);
  assert.match(String((await third.call("run_code", { resume: runId })).error), /is running/);
  assert.equal(third.frames.length, 0);
});

test("the record cannot be written: the approved call is not made", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async (t) => {
  const { bridge, held } = await paused(t);
  const dir = join(bridge.home, "runs");
  chmodSync(dir, 0o500);
  t.after(() => existsSync(dir) && chmodSync(dir, 0o700));
  await bridge.approve(held.confirmId);
  const r = await bridge.call("confirm_action", { confirmId: held.confirmId });
  chmodSync(dir, 0o700);
  await bridge.kill();
  assert.match(String(r.error), /Nothing was done/, JSON.stringify(r));
  assert.equal(sent(bridge, "delete_cookie"), 0);
});

test("declined, and the script goes on: a crash after that resumes nothing", async (t) => {
  const code = `try { await autodom.delete_cookie({ name: "a" }); } catch (e) {} for (;;) await autodom.get_page_info({});`;
  const { bridge, held, runId } = await paused(t, code, ({ tool }) => (tool === "get_page_info" ? new Promise(() => {}) : { success: true, __private: false }));
  void bridge.call("cancel_action", { confirmId: held.confirmId }).catch(() => {});
  for (let i = 0; i < 100 && sent(bridge, "get_page_info") < 1; i++) await wait(20);
  await bridge.kill();
  const next = await again(t, bridge.home);
  assert.match(String((await next.call("run_code", { resume: runId })).error), /is running/);
});

test("run_cancel after a server restart keeps the record and says cancelled", async (t) => {
  const { bridge, runId } = await paused(t);
  await bridge.kill();
  const next = await again(t, bridge.home);
  assert.equal((await next.call("run_cancel", { runId })).ok, true);
  assert.deepEqual(runs(bridge.home).map((r) => [r.runId, r.status]), [[runId, "cancelled"]]);
});

test("a resumed run that ends before any answer of the browser keeps its record", async (t) => {
  const { bridge, runId } = await paused(t, `await autodom.delete_cookie({ name: "a" }); return "end";`);
  await bridge.kill();
  const next = await again(t, bridge.home);
  assert.equal((await next.call("run_code", { resume: runId })).confirmRequired, true); // held again: nothing was asked of the browser
  await wait(200);
  assert.deepEqual(runs(bridge.home).map((r) => [r.runId, r.status, r.resumable]), [[runId, "paused", true]]);
});

test("a normal session: the record is there while the script runs", async (t) => {
  let answer;
  const bridge = await startBridge(({ tool }) => (tool === "click" ? new Promise((r) => (answer = r)) : { success: true, __private: false }), { AUTODOM_AUDIT: "0" });
  t.after(() => bridge.stop());
  await bridge.call("get_page_info", {});
  const running = bridge.call("run_code", { code: `await autodom.click({ selector: "#a" }); return 1;` });
  while (!answer) await wait(20);
  await wait(200);
  assert.deepEqual(runs(bridge.home).map((r) => r.status), ["running"]);
  answer({ success: true, __private: false });
  await running;
  await wait(200);
  assert.deepEqual(runs(bridge.home).map((r) => r.status), ["completed"]);
});

test("a run before it is known where the session works is written once it is known", async (t) => {
  let kind;
  for (const [is, expected] of [[false, 1], [true, 0]]) {
    kind = is;
    const bridge = await startBridge(() => ({ success: true, __private: kind }), { AUTODOM_AUDIT: "0" });
    t.after(() => bridge.stop());
    await bridge.call("run_code", { code: `return "no browser";` });
    await wait(200);
    assert.equal(runs(bridge.home).length, 0);
    await bridge.call("get_page_info", {});
    await wait(200);
    assert.equal(runs(bridge.home).length, expected);
  }
});
