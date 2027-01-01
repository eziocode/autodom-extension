// What is on disk of a run_code run when the server ends in the middle of it, and what a resume
// does then: no action is done a second time without the user being asked.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { startBridge } from "./helpers/fake-bridge.mjs";

const HELD = { AUTODOM_CONFIRM_MODE: "true", AUTODOM_AUDIT: "0" };
const STOPPED = /The server stopped while this script ran\. Its last call may or may not have been done\./;
const noChmod = process.platform === "win32" || process.getuid?.() === 0;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (ok, what) => {
  for (let i = 0; i < 200; i++, await wait(20)) if (await ok()) return;
  assert.fail(what);
};
const runs = (home) => (existsSync(join(home, "runs")) ? readdirSync(join(home, "runs")).filter((f) => /^code_\w+\.json$/.test(f)).map((f) => JSON.parse(readFileSync(join(home, "runs", f), "utf8"))) : []);
const onDisk = (home) => runs(home)[0];
const sent = (bridge, tool) => bridge.frames.filter((f) => f.tool === tool).length;

// The fake page: a call of one of these tools ends only when open(tool) is called.
function gated(...tools) {
  const gates = Object.fromEntries(tools.map((tool) => [tool, []]));
  return {
    answer: async ({ tool }) => {
      if (gates[tool]) await new Promise((r) => gates[tool].push(r));
      return { success: true, __private: false };
    },
    open: (tool) => gates[tool].splice(0).forEach((r) => r()),
  };
}
// Clean-up runs last first, all of it: a folder goes only when no server writes into it any more,
// and a step that fails leaves no server behind, which would keep this file running for ever.
const steps = new WeakMap(); // test -> its steps
function atEnd(t, step) {
  if (!steps.has(t)) {
    steps.set(t, []);
    t.after(async () => {
      const failed = [];
      for (const step of steps.get(t).reverse()) await Promise.resolve().then(step).catch((err) => failed.push(err));
      if (failed.length) throw failed[0];
    });
  }
  steps.get(t).push(step);
}
async function first(t, answer, env = HELD, opts) {
  const bridge = await startBridge(answer, env, opts);
  atEnd(t, async () => {
    await bridge.kill();
    rmSync(bridge.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return bridge;
}
async function paused(t, code, answer, env) {
  const bridge = await first(t, answer, env);
  const held = await bridge.call("run_code", { code });
  assert.equal(held.confirmRequired, true, JSON.stringify(held));
  await wait(200);
  return { bridge, held, runId: onDisk(bridge.home).runId };
}
const UNDECIDED = { undecided: true };
// The next server on the same folder, by default with the same settings.
async function again(t, home, env = HELD, answer = () => ({ success: true })) {
  const next = await startBridge(answer, { ...env, AUTODOM_HOME: home });
  atEnd(t, () => next.kill());
  return next;
}
// The user says yes; the reply of confirm_action is not waited for.
async function yes(bridge, held) {
  await bridge.approve(held.confirmId);
  void bridge.call("confirm_action", { confirmId: held.confirmId }).catch(() => {});
}
async function resumesNothing(next, runId, args = {}) {
  const r = await next.call("run_code", { resume: runId, ...args });
  if (!r.error) await wait(1000); // it goes on: what does it send?
  assert.deepEqual(next.frames.filter((f) => !f.tool.startsWith("__")).map((f) => f.tool), [], "nothing was sent again");
  assert.match(String(r.error), STOPPED, JSON.stringify(r));
  const got = await next.call("run_get", { runId, ...args });
  assert.equal(got.status, "interrupted");
  assert.doesNotMatch(JSON.stringify(got), /Resume with/);
}

const TWO = `await autodom.get_page_info({}); await autodom.delete_cookie({ name: "a" }); await autodom.delete_cookie({ name: "b" }); return "end";`;
const ONE = `await autodom.delete_cookie({ name: "a" }); return "end";`;
const BESIDE = `await Promise.all([autodom.hover({ selector: "#a" }), autodom.delete_cookie({ name: "a" })]); return "end";`;
// The click is a call of its own branch, and needs no approval.
const BRANCH = `await Promise.all([autodom.hover({ selector: "#a" }).then(() => autodom.click({ selector: "#buy" })), autodom.delete_cookie({ name: "a" })]); return "end";`;

// ── a crash while or after the approved call acts ───────────────────────

test("approved, acted, crashed: a resume does not act again", async (t) => {
  const { bridge, held, runId } = await paused(t, TWO, gated("delete_cookie").answer);
  assert.equal(onDisk(bridge.home).resumable, true);
  await yes(bridge, held);
  await until(() => sent(bridge, "delete_cookie") === 1, "not sent");
  await bridge.kill(); // the moment the approved call is with the browser
  await resumesNothing(await again(t, bridge.home), runId);
});

test("confirm mode is switched off before the resume: still not again", async (t) => {
  const { bridge, held, runId } = await paused(t, ONE, gated("delete_cookie").answer);
  await yes(bridge, held);
  await until(() => sent(bridge, "delete_cookie") === 1, "not sent");
  await bridge.kill();
  await resumesNothing(await again(t, bridge.home, { AUTODOM_AUDIT: "0" }), runId);
});

test("a call beside the approved one ends while that acts, then a crash", async (t) => {
  const g = gated("hover", "delete_cookie");
  const { bridge, held, runId } = await paused(t, BESIDE, g.answer);
  await yes(bridge, held);
  await until(() => sent(bridge, "delete_cookie") === 1, "not sent");
  g.open("hover");
  await wait(300);
  const now = onDisk(bridge.home);
  await bridge.kill();
  await resumesNothing(await again(t, bridge.home), runId);
  assert.equal(now.status, "running");
});

test("the approved call has ended, the script goes on, then a crash", async (t) => {
  const { bridge, held, runId } = await paused(t, `await autodom.delete_cookie({ name: "a" }); await autodom.hover({ selector: "#a" });`, gated("hover").answer);
  await yes(bridge, held);
  await until(() => sent(bridge, "hover") === 1, "it did not go on");
  await wait(200);
  assert.equal(onDisk(bridge.home).status, "running");
  await bridge.kill();
  await resumesNothing(await again(t, bridge.home), runId);
});

test("declined, and the script goes on: a crash after that resumes nothing", async (t) => {
  const { bridge, held, runId } = await paused(t, `try { await autodom.delete_cookie({ name: "a" }); } catch (e) {} await autodom.hover({ selector: "#a" });`, gated("hover").answer);
  void bridge.call("cancel_action", { confirmId: held.confirmId }).catch(() => {});
  await until(() => sent(bridge, "hover") === 1, "it did not go on");
  await bridge.kill();
  await resumesNothing(await again(t, bridge.home), runId);
});

test("resumed from disk, approved and crashed: a second resume does not run its calls twice", async (t) => {
  const { bridge, runId } = await paused(t, `await autodom.delete_cookie({ name: "a" }); await autodom.hover({ selector: "#a" });`, gated().answer);
  await bridge.kill();
  const second = await again(t, bridge.home, HELD, gated("hover").answer);
  const held = await second.call("run_code", { resume: runId });
  assert.equal(held.confirmRequired, true, JSON.stringify(held));
  await yes(second, held);
  await until(() => sent(second, "hover") === 1, "it did not go on");
  assert.equal(sent(second, "delete_cookie"), 1);
  await second.kill();
  await resumesNothing(await again(t, bridge.home), runId);
});

// ── a yes that the extension remembers for the session ──────────────────

// As action-gate.js for another site's cookies: asked once in a session, and the extension
// outlives the server.
function asksOnce(gate) {
  const may = new Set();
  return async (m) => {
    if (m.tool === "__session_live") return { live: true };
    if (m.tool === "set_cookie") {
      if (!m.confirmed && !may.has(m.params.url)) return { approvalRequired: true, domain: "other.test", tier: "write", message: "It uses your login on other.test." };
      may.add(m.params.url);
    }
    return gate.answer(m);
  };
}
const COOKIE = `autodom.set_cookie({ name: "a", value: "1", url: "https://other.test/" })`;
test("a yes remembered for a session with an id, and a call beside it ends: the next server does not act on it again", async (t) => {
  const code = `await Promise.all([autodom.hover({ selector: "#a" }), ${COOKIE}]); return "end";`;
  const env = { AUTODOM_SESSIONS: "strict", AUTODOM_AUDIT: "0" };
  const g = gated("hover", "set_cookie");
  const extension = asksOnce(g);
  const bridge = await first(t, extension, env);
  const started = await bridge.callRaw("click", { selector: "#a", task: "x" });
  const session = /session: (ses_[0-9a-f]{16})/.exec(started.content.at(-1).text)[1];
  const held = await bridge.call("run_code", { code, session });
  assert.equal(held.confirmRequired, true, JSON.stringify(held));
  const before = sent(bridge, "set_cookie");
  await wait(200);
  const { runId } = onDisk(bridge.home);
  await bridge.approve(held.confirmId);
  void bridge.call("confirm_action", { confirmId: held.confirmId, session }).catch(() => {});
  await until(() => sent(bridge, "set_cookie") === before + 1, "not sent");
  g.open("hover");
  await wait(300);
  await bridge.kill();
  g.answer = async () => ({ success: true });
  await resumesNothing(await again(t, bridge.home, env, extension), runId, { session });
});

// ── a call that needs no approval, in a parallel branch ─────────────────

test("a parallel branch clicks while the approved call acts, then a crash: no second click", async (t) => {
  const g = gated("hover", "click", "delete_cookie");
  const { bridge, held, runId } = await paused(t, BRANCH, g.answer);
  await yes(bridge, held);
  await until(() => sent(bridge, "delete_cookie") === 1, "not sent");
  g.open("hover");
  await until(() => sent(bridge, "click") === 1, "no click");
  await bridge.kill();
  await resumesNothing(await again(t, bridge.home), runId);
});

test("a second call is held beside the first, then a crash: both are asked for again", async (t) => {
  const g = gated("hover");
  const { bridge, runId } = await paused(t, BRANCH.replace(`autodom.click({ selector: "#buy" })`, `autodom.delete_cookie({ name: "b" })`), g.answer);
  g.open("hover");
  await until(() => onDisk(bridge.home).calls.filter((c) => c.state === "pending").length === 2, "not held");
  assert.equal(onDisk(bridge.home).resumable, true);
  await bridge.kill();
  const next = await again(t, bridge.home);
  let asked = await next.call("run_code", { resume: runId });
  for (let i = 0; i < 2; i++) {
    assert.equal(asked.confirmRequired, true, JSON.stringify(asked));
    await next.approve(asked.confirmId);
    asked = await next.call("confirm_action", { confirmId: asked.confirmId });
  }
  assert.equal(asked.result, "end");
  assert.equal(sent(next, "delete_cookie"), 2);
});

// ── the record cannot be written ────────────────────────────────────────

test("the record cannot be written: the approved call is not made", { skip: noChmod }, async (t) => {
  const { bridge, held } = await paused(t, TWO, gated().answer);
  const dir = join(bridge.home, "runs");
  chmodSync(dir, 0o500);
  atEnd(t, () => existsSync(dir) && chmodSync(dir, 0o700));
  await bridge.approve(held.confirmId);
  const r = await bridge.call("confirm_action", { confirmId: held.confirmId });
  chmodSync(dir, 0o700);
  assert.match(String(r.error), /Nothing was done/, JSON.stringify(r));
  assert.equal(sent(bridge, "delete_cookie"), 0);
});

// ── what still resumes, and what is kept ────────────────────────────────

test("paused, nothing approved yet, then a crash: the resume asks, and acts once", async (t) => {
  const { bridge, runId } = await paused(t, ONE, gated().answer);
  await bridge.kill();
  const next = await again(t, bridge.home);
  assert.match((await next.call("run_get", { runId })).note, /Resume with/);
  const asked = await next.call("run_code", { resume: runId });
  assert.equal(asked.confirmRequired, true, JSON.stringify(asked));
  assert.equal(sent(next, "delete_cookie"), 0);
  await wait(200);
  assert.deepEqual(runs(bridge.home).map((r) => [r.runId, r.status, r.resumable]), [[runId, "paused", true]]);
  await next.approve(asked.confirmId);
  assert.equal((await next.call("confirm_action", { confirmId: asked.confirmId })).result, "end");
  assert.equal(sent(next, "delete_cookie"), 1);
});

test("two resumes at once: the script is started once", async (t) => {
  const { bridge, runId } = await paused(t, ONE, gated().answer);
  await bridge.kill();
  const next = await again(t, bridge.home, { AUTODOM_AUDIT: "0" }); // nothing is held, so each would act
  const both = await Promise.all([next.call("run_code", { resume: runId }), next.call("run_code", { resume: runId })]);
  assert.equal(both.filter((r) => r.result === "end").length, 1, JSON.stringify(both));
  assert.equal(sent(next, "delete_cookie"), 1);
});

test("two held calls: the first has acted, the second waits, then a crash: only the second is asked for", async (t) => {
  const { bridge, held, runId } = await paused(t, `await Promise.all([autodom.delete_cookie({ name: "a" }), autodom.delete_cookie({ name: "b" })]); return "end";`, gated().answer);
  await bridge.approve(held.confirmId);
  const second = await bridge.call("confirm_action", { confirmId: held.confirmId });
  assert.equal(second.confirmRequired, true, JSON.stringify(second));
  await wait(300);
  await bridge.kill();
  const next = await again(t, bridge.home);
  const asked = await next.call("run_code", { resume: runId });
  assert.equal(asked.params?.name, "b", JSON.stringify(asked));
  await next.approve(asked.confirmId);
  assert.equal((await next.call("confirm_action", { confirmId: asked.confirmId })).result, "end");
  assert.deepEqual(next.frames.filter((f) => f.tool === "delete_cookie").map((f) => f.params.name), ["b"]);
});

test("the replay data is gone: run_get does not offer a resume", async (t) => {
  const { bridge, runId } = await paused(t, ONE, gated().answer);
  await bridge.kill();
  rmSync(join(bridge.home, "runs", `${runId}.replay.json`));
  const next = await again(t, bridge.home);
  const got = await next.call("run_get", { runId });
  assert.equal(got.status, "interrupted");
  assert.doesNotMatch(JSON.stringify(got), /Resume with/);
  assert.ok((await next.call("run_code", { resume: runId })).error);
});

test("run_cancel after a server restart keeps the record and says cancelled", async (t) => {
  const { bridge, runId } = await paused(t, ONE, gated().answer);
  await bridge.kill();
  const next = await again(t, bridge.home);
  assert.equal((await next.call("run_cancel", { runId })).ok, true);
  assert.deepEqual(runs(bridge.home).map((r) => [r.runId, r.status]), [[runId, "cancelled"]]);
});

test("the record is there while the script runs", async (t) => {
  const g = gated("click");
  const bridge = await first(t, g.answer, { AUTODOM_AUDIT: "0" });
  await bridge.call("get_page_info", {}); // the browser says that this is a normal window
  const running = bridge.call("run_code", { code: `await autodom.click({ selector: "#a" }); return 1;` });
  await until(() => sent(bridge, "click") === 1, "no click");
  await wait(200);
  assert.deepEqual(runs(bridge.home).map((r) => r.status), ["running"]);
  g.open("click");
  await running;
  await wait(200);
  assert.deepEqual(runs(bridge.home).map((r) => r.status), ["completed"]);
});

// ── calls that need no yes ──────────────────────────────────────────────

test("5w: while one branch waits for approval another starts a call, then a crash: the resume does not make it again", async (t) => {
  const code = `await Promise.all([autodom.delete_cookie({ name: "a" }), (async () => { await sleep(700); await autodom.hover({ selector: "#a" }); })()]); return "end";`;
  const { bridge, held, runId } = await paused(t, code, gated("hover").answer);
  assert.equal(held.confirmRequired, true);
  assert.equal(sent(bridge, "hover"), 0);
  // Looked at in the moment the browser gets it, so there is no gap before the write either.
  let then;
  bridge.ws.on("message", (data) => { const m = JSON.parse(String(data)); if (m.tool === "hover") then ??= onDisk(bridge.home); });
  await until(() => sent(bridge, "hover") === 1, "the other branch did not go on");
  await bridge.kill();
  const next = await again(t, bridge.home);
  await resumesNothing(next, runId);
  assert.equal(then.resumable, false, JSON.stringify(then));
});

test("5w: its call has ended by then: the resume knows its result and asks only for the other", async (t) => {
  const code = `const [, h] = await Promise.all([autodom.delete_cookie({ name: "a" }), (async () => { await sleep(500); return autodom.hover({ selector: "#a" }); })()]); return h.success;`;
  const { bridge, runId } = await paused(t, code, gated().answer);
  await until(() => sent(bridge, "hover") === 1, "the other branch did not go on");
  await until(() => onDisk(bridge.home).resumable === true, "not resumable again");
  await bridge.kill();
  const next = await again(t, bridge.home);
  const asked = await next.call("run_code", { resume: runId });
  await next.approve(asked.confirmId);
  assert.equal((await next.call("confirm_action", { confirmId: asked.confirmId })).result, true);
  assert.deepEqual(next.frames.filter((f) => /hover|delete_cookie/.test(f.tool)).map((f) => f.tool), ["delete_cookie"]);
});

test("5w: the record cannot be written: the call of the other branch is not made", { skip: noChmod }, async (t) => {
  const code = `await Promise.all([autodom.delete_cookie({ name: "a" }), (async () => { await sleep(900); await autodom.hover({ selector: "#a" }); })()]);`;
  const { bridge } = await paused(t, code, gated().answer);
  const dir = join(bridge.home, "runs");
  chmodSync(dir, 0o500);
  atEnd(t, () => existsSync(dir) && chmodSync(dir, 0o700));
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
    if (tool !== "get_cookies") return { success: true };
    if (!yes && !confirmed) return { approvalRequired: true, standalone: true, tool, tier: "write", domain: "page.test", message: "It reads cookies." };
    yes = true;
    return new Promise(() => {});
  };
};
for (const [how, code] of [
  ["simple", `await autodom.get_page_info({}); await autodom.get_cookies({ values: true }); return "end";`],
  ["parallel", `await Promise.all([autodom.get_cookies({ values: true }), autodom.hover({ selector: "#a" })]); return "end";`],
]) test(`a yes that the browser remembers (${how}): the approved call acts, then a crash: it is not made again without asking`, async (t) => {
  const bridge = await first(t, remembers(), { AUTODOM_AUDIT: "0" });
  const held = await bridge.call("run_code", { code });
  assert.equal(held.confirmRequired, true, JSON.stringify(held));
  await bridge.approve(held.confirmId);
  const before = sent(bridge, "get_cookies");
  void bridge.call("confirm_action", { confirmId: held.confirmId }).catch(() => {});
  await until(() => sent(bridge, "get_cookies") > before, "not sent");
  await wait(300);
  const { runId, status } = onDisk(bridge.home);
  await bridge.kill();
  const next = await again(t, bridge.home, { AUTODOM_AUDIT: "0" }); // it would say yes by itself
  await resumesNothing(next, runId);
  assert.equal(status, "running");
});

// ── it is not known yet in which kind of window the session works ───────
// The browser has answered nothing, so the record waits in memory (server/incognito.js). With the
// first answer it is written, at whatever moment that is.

test("not known yet: a call beside the approved one ends while that acts, then a crash", async (t) => {
  const g = gated("hover", "delete_cookie");
  const bridge = await first(t, g.answer, HELD, UNDECIDED);
  const held = await bridge.call("run_code", { code: BESIDE });
  assert.equal(held.confirmRequired, true, JSON.stringify(held));
  await wait(200);
  assert.equal(runs(bridge.home).length, 0);
  await yes(bridge, held);
  await until(() => sent(bridge, "delete_cookie") === 1, "not sent");
  g.open("hover"); // the browser's first answer
  await until(() => onDisk(bridge.home), "not written");
  await wait(200);
  const { runId, status } = onDisk(bridge.home);
  await bridge.kill();
  await resumesNothing(await again(t, bridge.home), runId);
  assert.equal(status, "running");
});

test("not known yet: the approved call has ended, the script goes on, then a crash", async (t) => {
  const bridge = await first(t, gated("hover").answer, HELD, UNDECIDED);
  const held = await bridge.call("run_code", { code: `await autodom.delete_cookie({ name: "a" }); await autodom.hover({ selector: "#a" });` });
  await yes(bridge, held);
  await until(() => sent(bridge, "hover") === 1, "it did not go on");
  await until(() => onDisk(bridge.home), "not written");
  const { runId } = onDisk(bridge.home);
  await bridge.kill();
  await resumesNothing(await again(t, bridge.home), runId);
});

test("not known yet: paused, then it becomes known, then a crash: the resume asks, and acts once", async (t) => {
  const bridge = await first(t, gated().answer, HELD, UNDECIDED);
  const held = await bridge.call("run_code", { code: ONE });
  assert.equal(held.confirmRequired, true);
  await wait(200);
  assert.equal(runs(bridge.home).length, 0);
  await bridge.call("get_page_info", {});
  await until(() => onDisk(bridge.home)?.resumable, "not written");
  const { runId } = onDisk(bridge.home);
  await bridge.kill();
  const next = await again(t, bridge.home);
  const asked = await next.call("run_code", { resume: runId });
  assert.equal(asked.confirmRequired, true, JSON.stringify(asked));
  await next.approve(asked.confirmId);
  assert.equal((await next.call("confirm_action", { confirmId: asked.confirmId })).result, "end");
  assert.equal(sent(next, "delete_cookie"), 1);
});

test("not known yet: a call starts beside the pause, its answer makes the session known: the record has that call", async (t) => {
  const code = `await Promise.all([autodom.delete_cookie({ name: "a" }), (async () => { await sleep(400); await autodom.hover({ selector: "#a" }); await autodom.click({ selector: "#buy" }); })()]); return "end";`;
  const bridge = await first(t, gated("click").answer, HELD, UNDECIDED);
  await bridge.call("run_code", { code });
  await until(() => sent(bridge, "click") === 1, "the other branch did not go on");
  await until(() => onDisk(bridge.home), "not written");
  await wait(200);
  const { runId } = onDisk(bridge.home);
  await bridge.kill();
  await resumesNothing(await again(t, bridge.home), runId);
});

test("a run that ended before it was known is written once the session is normal, and never for one in incognito", async (t) => {
  for (const [isPrivate, expected] of [[false, 1], [true, 0]]) {
    const bridge = await first(t, () => ({ success: true, __private: isPrivate }), { AUTODOM_AUDIT: "0" });
    await bridge.call("run_code", { code: `return "no browser";` });
    await wait(200);
    assert.equal(runs(bridge.home).length, 0);
    await bridge.call("get_page_info", {});
    await wait(200);
    assert.equal(runs(bridge.home).length, expected);
  }
});

test("resumed from disk without any approval and crashed: a second resume does not run its calls twice", async (t) => {
  const { bridge, runId } = await paused(t, `await autodom.get_page_info({}); await autodom.delete_cookie({ name: "a" }); await autodom.hover({ selector: "#a" });`, gated().answer);
  await bridge.kill();
  const second = await again(t, bridge.home, { AUTODOM_AUDIT: "0" }, gated("hover").answer);
  void second.call("run_code", { resume: runId }).catch(() => {});
  await until(() => sent(second, "hover") === 1, "it did not go on");
  assert.equal(sent(second, "delete_cookie"), 1);
  await second.kill();
  await resumesNothing(await again(t, bridge.home), runId);
});
