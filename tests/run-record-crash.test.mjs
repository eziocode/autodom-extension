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
  t.after(() => rmSync(bridge.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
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
  assert.match(String(r.error), /The server stopped while this script ran/, JSON.stringify(r));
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
  assert.match(String((await third.call("run_code", { resume: runId })).error), /The server stopped while this script ran/);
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
  assert.match(String((await next.call("run_code", { resume: runId })).error), /The server stopped while this script ran/);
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

// ── a kill at every step around an approved call ────────────────────────

// One that ends when it is told to: gates.click() lets the clicks end.
function gated(kind = false, first = false) {
  const gates = {};
  let answered = first;
  return {
    gates,
    answer: async ({ tool }) => {
      if (gates[tool] !== undefined || tool === "delete_cookie" || tool === "hover") await new Promise((r) => ((gates[tool] ??= []).push(r)));
      answered = true;
      return { success: true, ...(answered && { __private: kind }) };
    },
    open: (tool) => gates[tool]?.splice(0).forEach((r) => r()),
  };
}
const until = async (ok, what) => {
  for (let i = 0; i < 200; i++, await wait(20)) if (await ok()) return;
  assert.fail(what);
};
const onDisk = (home) => runs(home)[0];
const PARALLEL = `const [h, d] = await Promise.all([autodom.hover({ selector: "#a" }), autodom.delete_cookie({ name: "a" })]); await autodom.get_page_info({}); return "end";`;

async function resumesNothing(t, home, runId, what) {
  const next = await again(t, home);
  const got = await next.call("run_get", { runId });
  const r = await next.call("run_code", { resume: runId });
  assert.equal(sent(next, "delete_cookie"), 0, what);
  assert.ok(r.error, `${what}: ${JSON.stringify(r)}`);
  assert.doesNotMatch(JSON.stringify(got), /Resume with/, what);
  return r;
}

for (const known of [true, false]) {
  const whose = known ? "a normal session" : "a session of which nothing is known before";
  test(`${whose}: a call beside the approved one ends while that acts, then a crash`, async (t) => {
    const g = gated();
    const bridge = await startBridge(g.answer, HELD);
    t.after(() => rmSync(bridge.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    if (known) await bridge.call("get_page_info", {});
    const held = await bridge.call("run_code", { code: PARALLEL });
    assert.equal(held.confirmRequired, true, JSON.stringify(held));
    await until(() => sent(bridge, "hover") === 1, "no hover");
    await bridge.approve(held.confirmId);
    void bridge.call("confirm_action", { confirmId: held.confirmId }).catch(() => {});
    await until(() => sent(bridge, "delete_cookie") === 1, "not sent");
    g.open("hover"); // for the session of the second kind this is the browser's first answer
    await wait(400);
    const now = onDisk(bridge.home);
    assert.equal(now?.status, "running", JSON.stringify(now));
    await bridge.kill();
    const r = await resumesNothing(t, bridge.home, now.runId, "while it acted");
    assert.match(r.error, /The server stopped while this script ran\. Its last call may or may not have been done\./);
  });

  test(`${whose}: the approved call has ended, the script goes on, then a crash`, async (t) => {
    const g = gated();
    g.gates.get_page_info = known ? undefined : [];
    const bridge = await startBridge(g.answer, HELD);
    t.after(() => rmSync(bridge.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    if (known) await bridge.call("get_page_info", {});
    g.gates.get_page_info = [];
    const held = await bridge.call("run_code", { code: `await autodom.delete_cookie({ name: "a" }); await autodom.get_page_info({});` });
    await bridge.approve(held.confirmId);
    void bridge.call("confirm_action", { confirmId: held.confirmId }).catch(() => {});
    await until(() => sent(bridge, "delete_cookie") === 1, "not sent");
    g.open("delete_cookie");
    await until(() => bridge.frames.at(-1).tool === "get_page_info", "it did not go on");
    await wait(300);
    const now = onDisk(bridge.home);
    assert.equal(now?.status, "running", JSON.stringify(now));
    await bridge.kill();
    await resumesNothing(t, bridge.home, now.runId, "after it");
  });

  test(`${whose}: paused, nothing approved yet, then a crash: the resume asks, and acts once`, async (t) => {
    const g = gated();
    const bridge = await startBridge(g.answer, HELD);
    t.after(() => rmSync(bridge.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    if (known) await bridge.call("get_page_info", {});
    const held = await bridge.call("run_code", { code: `await autodom.delete_cookie({ name: "a" }); return "end";` });
    assert.equal(held.confirmRequired, true);
    if (!known) await bridge.call("get_page_info", {}); // now it is, and the record is written
    await wait(300);
    const { runId, status, resumable } = onDisk(bridge.home);
    assert.deepEqual([status, resumable], ["paused", true]);
    await bridge.kill();
    const next = await again(t, bridge.home);
    assert.match((await next.call("run_get", { runId })).note, /Resume with/);
    const asked = await next.call("run_code", { resume: runId });
    assert.equal(asked.confirmRequired, true, JSON.stringify(asked));
    assert.equal(sent(next, "delete_cookie"), 0);
    await next.approve(asked.confirmId);
    assert.equal((await next.call("confirm_action", { confirmId: asked.confirmId })).result, "end");
    assert.equal(sent(next, "delete_cookie"), 1);
  });
}

test("two held calls: the first has acted, the second waits, then a crash: only the second is asked for", async (t) => {
  const bridge = await startBridge(() => ({ success: true, __private: false }), HELD);
  t.after(() => rmSync(bridge.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  await bridge.call("get_page_info", {});
  const held = await bridge.call("run_code", { code: `await Promise.all([autodom.delete_cookie({ name: "a" }), autodom.delete_cookie({ name: "b" })]); return "end";` });
  await bridge.approve(held.confirmId);
  const second = await bridge.call("confirm_action", { confirmId: held.confirmId });
  assert.equal(second.confirmRequired, true, JSON.stringify(second));
  await wait(300);
  const { runId } = onDisk(bridge.home);
  await bridge.kill();
  const next = await again(t, bridge.home);
  const asked = await next.call("run_code", { resume: runId });
  assert.equal(asked.params?.name, "b", JSON.stringify(asked));
  await next.approve(asked.confirmId);
  assert.equal((await next.call("confirm_action", { confirmId: asked.confirmId })).result, "end");
  assert.deepEqual(next.frames.filter((f) => f.tool === "delete_cookie").map((f) => f.params.name), ["b"]);
});

test("the replay data is gone: run_get does not offer a resume", async (t) => {
  const { bridge, runId } = await paused(t);
  await bridge.kill();
  rmSync(join(bridge.home, "runs", `${runId}.replay.json`));
  const next = await again(t, bridge.home);
  assert.doesNotMatch(JSON.stringify(await next.call("run_get", { runId })), /Resume with/);
  assert.ok((await next.call("run_code", { resume: runId })).error);
});

// ── calls that need no yes ──────────────────────────────────────────────

test("5w: while one branch waits for approval another starts a call, then a crash: the resume does not make it again", async (t) => {
  const code = `await Promise.all([autodom.delete_cookie({ name: "a" }), (async () => { await sleep(700); await autodom.hover({ selector: "#a" }); })()]); return "end";`;
  const { bridge, held, runId } = await paused(t, code, gated().answer);
  assert.equal(held.confirmRequired, true);
  assert.equal(sent(bridge, "hover"), 0);
  // Looked at in the moment the browser gets it, so there is no gap before the write either.
  let then;
  bridge.ws.on("message", (data) => { const m = JSON.parse(String(data)); if (m.tool === "hover") then ??= onDisk(bridge.home); });
  await until(() => sent(bridge, "hover") === 1, "the other branch did not go on");
  assert.equal(then.resumable, false, JSON.stringify(then));
  await bridge.kill();
  const next = await again(t, bridge.home);
  const r = await next.call("run_code", { resume: runId });
  assert.ok(r.error, JSON.stringify(r));
  assert.doesNotMatch(JSON.stringify(await next.call("run_get", { runId })), /Resume with/);
  assert.equal(next.frames.length, 0);
});

test("5w: its call has ended by then: the resume knows its result and asks only for the other", async (t) => {
  const code = `const [, h] = await Promise.all([autodom.delete_cookie({ name: "a" }), (async () => { await sleep(500); return autodom.hover({ selector: "#a" }); })()]); return h.success;`;
  const { bridge, runId } = await paused(t, code);
  await until(() => sent(bridge, "hover") === 1, "the other branch did not go on");
  await until(() => onDisk(bridge.home).resumable === true, "not resumable again");
  await bridge.kill();
  const next = await again(t, bridge.home);
  const asked = await next.call("run_code", { resume: runId });
  await next.approve(asked.confirmId);
  assert.equal((await next.call("confirm_action", { confirmId: asked.confirmId })).result, true);
  assert.deepEqual(next.frames.filter((f) => /hover|delete_cookie/.test(f.tool)).map((f) => f.tool), ["delete_cookie"]);
});

test("5w: the record cannot be written: the call of the other branch is not made", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async (t) => {
  const code = `await Promise.all([autodom.delete_cookie({ name: "a" }), (async () => { await sleep(900); await autodom.hover({ selector: "#a" }); })()]);`;
  const { bridge } = await paused(t, code);
  const dir = join(bridge.home, "runs");
  chmodSync(dir, 0o500);
  t.after(() => existsSync(dir) && chmodSync(dir, 0o700));
  await wait(1500);
  chmodSync(dir, 0o700);
  assert.equal(sent(bridge, "hover"), 0);
  await bridge.kill();
});

// The browser asks the first time, and remembers the yes until the session ends: then a resume would
// not ask again.
const remembers = () => {
  let yes = false;
  return ({ tool, confirmed }) => {
    if (tool !== "get_cookies") return { success: true, __private: false };
    if (!yes && !confirmed) return { approvalRequired: true, standalone: true, tool, tier: "write", domain: "page.test", message: "It reads cookies.", __private: false };
    yes = true;
    return new Promise(() => {});
  };
};
for (const [how, code] of [
  ["simple", `await autodom.get_page_info({}); await autodom.get_cookies({ values: true }); return "end";`],
  ["parallel", `await Promise.all([autodom.get_cookies({ values: true }), autodom.hover({ selector: "#a" })]); return "end";`],
]) test(`a yes that the browser remembers (${how}): the approved call acts, then a crash: it is not made again without asking`, async (t) => {
  const bridge = await startBridge(remembers(), { AUTODOM_AUDIT: "0" });
  t.after(() => rmSync(bridge.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const held = await bridge.call("run_code", { code });
  assert.equal(held.confirmRequired, true, JSON.stringify(held));
  await bridge.approve(held.confirmId);
  const before = sent(bridge, "get_cookies");
  void bridge.call("confirm_action", { confirmId: held.confirmId }).catch(() => {});
  await until(() => sent(bridge, "get_cookies") > before, "not sent");
  await wait(300);
  const { runId, status } = onDisk(bridge.home);
  assert.equal(status, "running");
  await bridge.kill();
  const next = await startBridge(() => ({ success: true, __private: false }), { AUTODOM_AUDIT: "0", AUTODOM_HOME: bridge.home }); // it would say yes by itself
  t.after(() => next.stop());
  assert.match((await next.call("run_code", { resume: runId })).error, /The server stopped while this script ran/);
  assert.equal(next.frames.length, 0);
});
