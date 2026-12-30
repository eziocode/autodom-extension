// A plan the agent presents runs only when the user says yes. Nobody to ask, no
// answer, a card that cannot be shown and a stopped run all mean no.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { loadSw, panelSender, plain } from "./helpers/sw-harness.mjs";

const PLAN = `{ domains: ["a.test"], approach: "do it", title: "T" }`;
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

// The worker with a side panel that records what it is asked. Long timers are
// collected instead of started, so a test decides when two minutes have passed.
function worker(panel) {
  const asked = [];
  const long = [];
  const sw = loadSw({
    globals: { setTimeout: (fn, ms, ...a) => (ms >= 30000 ? (long.push({ fn, ms }), -1) : setTimeout(fn, ms, ...a)) },
    setup: (chrome) => {
      chrome.runtime.sendMessage = async (m) => {
        if (m.type !== "PLAN_APPROVAL_REQUEST") return;
        asked.push(m);
        return panel?.(m);
      };
    },
  });
  long.length = 0;
  const answer = (approved) =>
    sw.chrome.runtime.onMessage.fire({ type: "PLAN_APPROVAL_RESPONSE", requestId: asked[0].requestId, approved }, panelSender(sw.chrome), () => {});
  return { sw, asked, long, answer };
}

test("approve and reject do what they say", { timeout: 5000 }, async () => {
  for (const approved of [true, false]) {
    const w = worker();
    const p = w.sw.run(`_requestPlanApproval("sidepanel:1", ${PLAN})`);
    await tick();
    w.answer(approved);
    assert.equal((await p).approved, approved);
  }
});

test("no panel to ask: not approved, and it says so", { timeout: 5000 }, async () => {
  const w = worker(() => Promise.reject(new Error("Receiving end does not exist")));
  const r = plain(await w.sw.run(`_requestPlanApproval("sidepanel:1", ${PLAN})`));
  assert.equal(r.approved, false);
  assert.match(r.message, /panel/i);
});

test("no answer in two minutes: not approved, and a late yes changes nothing", { timeout: 5000 }, async () => {
  const w = worker();
  const p = w.sw.run(`_requestPlanApproval("sidepanel:1", ${PLAN})`);
  await tick();
  const timer = w.long.find((t) => t.ms === 120000);
  assert.ok(timer, `a two-minute limit, got ${w.long.map((t) => t.ms)}`);
  timer.fn();
  const r = plain(await p);
  assert.equal(r.approved, false);
  assert.match(r.message, /2 minutes/);
  w.answer(true);
  assert.equal(w.sw.run("_pendingPlanApprovals.size"), 0);
});

test("Stop while the plan waits ends the wait", { timeout: 5000 }, async () => {
  const w = worker();
  const p = w.sw.run(`globalThis.__stop = new AbortController(); _requestPlanApproval("sidepanel:1", ${PLAN}, __stop.signal)`);
  await tick();
  w.sw.run("__stop.abort()");
  assert.equal((await p).approved, false);
});

test("a scheduled run is not offered the plan tool: nobody is there to answer", () => {
  const { sw } = worker();
  const names = (origin) => plain(sw.run(`_agentTools("openai", ${JSON.stringify(origin)}).map((t) => t.function?.name || t.name)`));
  assert.ok(names("agent").includes("update_plan"));
  assert.ok(!names("schedule").includes("update_plan"));
  assert.ok(names("schedule").length > 5, "the other tools stay");
});

test("a card that cannot be shown answers no", () => {
  const src = readFileSync(new URL("../extension/content/chat-panel.js", import.meta.url), "utf8");
  const from = src.indexOf('if (message.type === "PLAN_APPROVAL_REQUEST"');
  const block = src.slice(from, src.indexOf("// ─── Agent run state changed", from));
  const sent = [];
  vm.runInNewContext(`(function (message) { ${block} })({ type: "PLAN_APPROVAL_REQUEST", requestId: "plan_1" })`, {
    _renderPlanApprovalCard() {
      throw new Error("no messages container");
    },
    _swallowRuntimeLastError() {},
    chrome: { runtime: { sendMessage: (m) => sent.push(m) } },
  });
  assert.deepEqual(plain(sent), [{ type: "PLAN_APPROVAL_RESPONSE", requestId: "plan_1", approved: false }]);
});
