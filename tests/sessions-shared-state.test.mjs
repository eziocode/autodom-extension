// What several sessions on one server and in one browser used to share: held
// actions, diagnostics, the audit log, step frames, script and workflow runs,
// recordings, drafts and downloads. First the real server with a fake
// extension, then the real service worker with a fake browser.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBridge } from "./helpers/fake-bridge.mjs";
import { sessionTag } from "../server/sessions.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const texts = (r) => (r.content || []).filter((c) => c.type === "text").map((c) => c.text);
const json = (r) => JSON.parse(texts(r)[0]);
const idIn = (r) => /^session: (ses_[0-9a-f]{16})/.exec(texts(r).at(-1))?.[1] ?? assert.fail(JSON.stringify(r).slice(0, 300));

// ── the server ──────────────────────────────────────────────────────────

// Session ids the fake browser says are live, besides what the test's calls start.
const answer = (live) => (m) => {
  if (m.tool === "__session_live") return { live: [...live].some((id) => sessionTag(id) === m.params.tag) };
  if (m.tool.endsWith("finish_session")) return { finished: true, isolated: true, closed: [], restored: [] };
  if (m.params?.selector === "#broken") return { error: `no element ${m.params.selector}` };
  return { success: true };
};
// The fake browser announces no sessions, as an older extension. Until the server has
// given it the time to (ANNOUNCE_MS), a session nobody knows may still be live.
const settled = () => sleep(3500);
async function server(t, { env = {}, onCall, live = new Set(), opts } = {}) {
  const reply = answer(live);
  const bridge = await startBridge((m) => onCall?.(m) ?? reply(m), { AUTODOM_SESSIONS: "strict", AUTODOM_TAKEOVER_GRACE_MS: "300", ...env }, opts);
  t.after(() => bridge.stop());
  const as = (session) => (tool, args = {}) => bridge.callRaw(tool, { ...args, session });
  const start = async (task) => {
    const id = idIn(await bridge.callRaw("click", { selector: `#${task}`, task }));
    return Object.assign(as(id), { id });
  };
  return { bridge, start, as };
}
// Two sessions, "one" and "two", each with a click behind it.
async function two(t, options) {
  const s = await server(t, options);
  return { ...s, a: await s.start("one"), b: await s.start("two") };
}
// The user approves in the side panel, and the session's confirm_action runs the call.
const approved = async (bridge, call, confirmId) => {
  await bridge.approve(confirmId);
  return call("confirm_action", { confirmId });
};
const by = (bridge, session) => (tool, args) => bridge.callRaw(tool, { ...args, session });
const nothingPending = (r, id) => {
  assert.equal(r.isError, true, JSON.stringify(r).slice(0, 300));
  assert.match(json(r).error, new RegExp(`^No pending confirmation with id ${id}\\.`));
};

test("cancel_action and confirm_action on another session's confirmId answer that there is none, and leave it pending", async (t) => {
  const { bridge, a, b } = await two(t, { env: { AUTODOM_CONFIRM_MODE: "true" } });
  const { confirmId } = json(await a("navigate", { url: "https://a.test/private" }));
  for (const tool of ["cancel_action", "confirm_action"]) {
    const [theirs, none] = [await b(tool, { confirmId }), await b(tool, { confirmId: 99 })];
    nothingPending(theirs, confirmId);
    assert.equal(texts(theirs)[0], texts(none)[0].replaceAll("99", String(confirmId)), "the two cannot be told apart");
    // Without an id the call cannot be anybody's.
    assert.equal(json(await bridge.callRaw(tool, { confirmId })).code, "SESSION_REQUIRED");
  }
  assert.equal(bridge.frames.length, 2, "the held call did not run");
  assert.equal(json(await approved(bridge, a, confirmId)).confirmed, true);
  const { tool, clientId, params } = bridge.frames.at(-1);
  assert.deepEqual([tool, clientId, params.url], ["navigate", a.id, "https://a.test/private"]);
  nothingPending(await a("confirm_action", { confirmId }), confirmId);
});

test("an action the approval rules hold, and a script's, are the session's too", async (t) => {
  const { bridge, a, b } = await two(t, {
    onCall: (m) => (m.tool === "hover" && !m.confirmed ? { approvalRequired: true, domain: "a.test", rule: { match: "a.test" }, message: "asks" } : undefined),
  });
  const { confirmId } = json(await a("hover", { selector: "#menu" }));
  nothingPending(await b("confirm_action", { confirmId }), confirmId);
  nothingPending(await b("cancel_action", { confirmId }), confirmId);
  assert.equal(json(await a("cancel_action", { confirmId })).cancelled, true);

  const paused = json(await a("run_code", { code: "await autodom.hover({selector:'#menu'}); return 'end';" }));
  nothingPending(await b("cancel_action", { confirmId: paused.confirmId }), paused.confirmId);
  nothingPending(await b("confirm_action", { confirmId: paused.confirmId }), paused.confirmId);
  assert.match(texts(await approved(bridge, a, paused.confirmId))[0], /end/);
  assert.deepEqual(bridge.frames.filter((f) => f.tool === "hover").map((f) => f.clientId), [a.id, a.id, a.id]);
});

test("confirm_action and cancel_action never start a session", async (t) => {
  const { bridge } = await server(t);
  for (const tool of ["confirm_action", "cancel_action"]) {
    const r = await bridge.callRaw(tool, { confirmId: 1, task: "x" });
    assert.equal(json(r).code, "SESSION_REQUIRED");
    assert.equal(texts(r).length, 1, "no id is handed out");
  }
});

test("a held script_save belongs to a session", async (t) => {
  const { a, b, bridge } = await two(t, { env: { AUTODOM_SCRIPT_SAVE: "ask" } });
  const script = { name: "Report", code: "return 1;" };
  assert.equal(json(await bridge.callRaw("script_save", script)).code, "SESSION_REQUIRED");
  const { confirmId } = json(await a("script_save", script));
  nothingPending(await b("confirm_action", { confirmId }), confirmId);
  assert.equal(json(await approved(bridge, a, confirmId)).result.ok, true);
});

test("diagnostics shows the caller's recent calls and errors, and of others only how many there are", async (t) => {
  const { bridge, a, b } = await two(t);
  await a("click", { selector: "#broken", text: "a-secret" });
  await b("hover", { selector: "#broken" });
  const asked = await b("autodom_diagnostics");
  const seen = json(asked);
  assert.deepEqual(seen.recentToolCalls.map((c) => c.tool), ["click", "hover"]);
  assert.deepEqual(seen.recentToolErrors.map((e) => e.tool), ["hover"]);
  assert.deepEqual(seen.timing.recent.map((r) => r.tool), ["click", "hover"]);
  assert.deepEqual(seen.others, { sessions: 1 });
  for (const secret of ["a-secret", a.id]) assert.ok(!texts(asked)[0].includes(secret), secret);
  assert.equal(bridge.frames.at(-1).params.caller, b.id);

  // Who does not say who they are sees nobody's.
  const nobody = json(await bridge.callRaw("autodom_diagnostics", {}));
  assert.deepEqual([nobody.recentToolCalls, nobody.recentToolErrors, nobody.others], [[], [], { sessions: 2 }]);
  assert.ok(nobody.note.includes("session"));
  assert.ok(!JSON.stringify(nobody).includes("ses_"));
});

test("audit lines carry session, and audit_query tells nobody another session's", async (t) => {
  const { bridge, a, b } = await two(t, { env: { AUTODOM_AUDIT: "on" } });
  await a("click", { selector: "#a-secret" });
  await sleep(100);
  const dir = join(bridge.home, "audit");
  const lines = readFileSync(join(dir, readdirSync(dir)[0]), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.tool, l.session]), [a, b, a].map((s) => ["click", sessionTag(s.id)]));

  const seen = json(await b("audit_query"));
  assert.deepEqual([seen.entries.length, seen.total, seen.otherSessionEntries], [1, 1, 2]);
  assert.ok(!JSON.stringify(seen).includes(a.id));
  assert.equal(json(await a("audit_query")).entries.length, 2);
  await a("finish_session");
  const after = json(await b("audit_query"));
  assert.equal(after.entries.filter((e) => e.tool === "click").length, 3, "an ended session's lines can be read");
  assert.ok(!JSON.stringify(after).includes(a.id), "its id still not");
});

test("step tools list, read and clear only the calling session's frames", async (t) => {
  const steps = mkdtempSync(join(tmpdir(), "shared-steps-"));
  t.after(() => rmSync(steps, { recursive: true, force: true }));
  const { bridge, a, b } = await two(t, { env: { AUTODOM_STEPS_DIR: steps } });
  const data = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 7)]).toString("base64");
  for (const [clientId, url] of [[a.id, "https://a.test/"], [b.id, "https://b.test/"]]) {
    bridge.send({ type: "STEP_FRAME", incognito: false, clientId, n: 1, tool: "click", target: "#x", ok: true, ts: Date.now(), url, mime: "image/jpeg", data, w: 480, h: 300, max: 200 });
  }
  await sleep(200);
  assert.match(texts(await b("step_trail"))[0], /b\.test/);
  assert.doesNotMatch(texts(await b("step_trail"))[0], /a\.test/);
  assert.match(texts(await b("step_trail", { action: "get", n: 1 }))[0], /b\.test/);
  assert.match(texts(await b("step_trail", { action: "clear" }))[0], /^Deleted 1 /);
  assert.match(texts(await a("step_trail"))[0], /a\.test/);
  await b("finish_session");
  assert.match(texts(await a("step_trail"))[0], /a\.test/);
});

test("finish_session keeps the chat panel's frames", async (t) => {
  const steps = mkdtempSync(join(tmpdir(), "shared-steps-"));
  t.after(() => rmSync(steps, { recursive: true, force: true }));
  const { bridge, start } = await server(t, { env: { AUTODOM_STEPS_DIR: steps } });
  const a = await start("one");
  bridge.send({ type: "AI_CHAT_REQUEST", id: "chat1", text: "what page is this" });
  let chat;
  for (let i = 0; i < 100 && !chat; i++, await sleep(20)) chat = bridge.frames.find((f) => f.clientId.endsWith(":chat"))?.clientId;
  assert.ok(chat, "the panel's request made a call of its own");
  const data = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 7)]).toString("base64");
  for (const clientId of [a.id, chat]) {
    bridge.send({ type: "STEP_FRAME", incognito: false, clientId, n: 1, tool: "click", target: "#x", ok: true, ts: Date.now(), url: "https://a.test/", mime: "image/jpeg", data, w: 480, h: 300, max: 200 });
  }
  await sleep(200);
  const kept = () => readdirSync(steps, { recursive: true }).filter((name) => name.endsWith(".jpg")).map((name) => name.split("/").at(-2)).sort();
  assert.deepEqual(kept(), [chat.replace(":", "_"), sessionTag(a.id)].sort());
  await a("finish_session");
  assert.deepEqual(kept(), [chat.replace(":", "_")]);
});

test("a snapshot diff compares with the session's own last snapshot, not another's of the same page", async (t) => {
  const page = (m) => (m.tool === "click" && m.params.snapshotAfter ? { success: true, __snapshot: { tabId: 5, url: "https://a.test/", snapshot: "@e1 button Save\n@e2 link Next" } } : undefined);
  const { a, b } = await two(t, { onCall: page });
  await a("click", { selector: "#x", snapshot: "full" });
  assert.doesNotMatch(texts(await b("click", { selector: "#x", snapshot: "diff" }))[0], /snapshot diff:/);
  assert.match(texts(await a("click", { selector: "#x", snapshot: "diff" }))[0], /snapshot diff: 0 added/);
});

const PAUSES = (m) => (m.tool === "hover" && !m.confirmed ? { approvalRequired: true, domain: "a.test", rule: { match: "a.test" }, message: "asks" } : undefined);
const HELD = { code: "await autodom.hover({selector:'#a-secret'}); return 'end';" };

test("run_cancel and run_code {resume} on a live run of another session are refused as if there were none", async (t) => {
  const { bridge, a, b } = await two(t, { onCall: PAUSES });
  const { runId, confirmId } = json(await a("run_code", HELD));
  const none = "code_zzzzzz_zzzzzz";
  for (const [tool, args] of [
    ["run_cancel", (id) => ({ runId: id })],
    ["run_code", (id) => ({ resume: id })],
    ["run_get", (id) => ({ runId: id })],
    ["run_undo", (id) => ({ runId: id })],
    ["use_tool", (id) => ({ name: "run_report_view", args: { runId: id } })],
  ]) {
    const [theirs, unknown] = [await b(tool, args(runId)), await b(tool, args(none))];
    assert.equal(texts(theirs)[0], texts(unknown)[0].replaceAll(none, runId), tool);
  }
  const list = json(await b("run_list", { kind: "code" }));
  assert.deepEqual([list.codeRuns, list.otherSessionRuns], [[], 1]);
  const own = json(await a("run_list", { kind: "code" }));
  assert.deepEqual([own.codeRuns.map((r) => r.runId), own.otherSessionRuns], [[runId], undefined]);
  const got = texts(await a("run_get", { runId }))[0];
  assert.match(got, /paused/);
  assert.ok(!got.includes("ses_"), "the id is not in the report");
  assert.match(json(await bridge.callRaw("run_get", { runId })).note, /Pass session/, "who gives no id is told why");
  assert.match(texts(await approved(bridge, a, confirmId))[0], /end/, "still there for its session");
  assert.equal(json(await a("run_code", HELD)).confirmRequired, true);
});

test("a run of another process's session is hidden while the browser says that session is live", async (t) => {
  const live = new Set();
  const { bridge, a } = await two(t, { live });
  const other = await startBridge(undefined, { AUTODOM_SESSIONS: "strict", AUTODOM_HOME: bridge.home }, { port: bridge.port, worker: true });
  t.after(() => other.stop());
  const r = await other.callRaw("run_code", { code: "await autodom.click({selector:'#c'}); return 'other-secret';", task: "three" });
  const c = idIn(r);
  const { runId } = json(r);
  await sleep(200);
  live.add(c);
  assert.equal(json(await a("run_get", { runId })).ok, false);
  assert.equal(json(await a("run_list", { kind: "code" })).otherSessionRuns, 1);
  live.delete(c);
  const now = await a("run_get", { runId });
  assert.match(texts(now)[0], /other-secret/, "ended: anyone may read it");
  assert.ok(!texts(now)[0].includes("ses_"));
});

// A finished run on disk, by a session these processes have not seen.
const STRANGER = "ses_00000000000000ff";
function strangersRun(home, session = STRANGER, runId = "code_strange_run1") {
  mkdirSync(join(home, "runs"), { recursive: true });
  const run = { runId, kind: "code", status: "completed", session, startedAt: new Date().toISOString(), code: "return 'other-secret'", calls: [], result: "other-secret" };
  writeFileSync(join(home, "runs", `${runId}.json`), JSON.stringify(run));
  return runId;
}

test("a worker that has let go of the bridge still asks the browser which sessions are live", async (t) => {
  const live = new Set([STRANGER]);
  const { bridge } = await server(t, { live });
  const worker = await startBridge(undefined, { AUTODOM_SESSIONS: "strict", AUTODOM_BROKER: "1", AUTODOM_WORKER_IDLE_MS: "300" }, { port: bridge.port, worker: true });
  try {
    const runId = strangersRun(worker.home);
    const id = idIn(await worker.callRaw("click", { selector: "#w", task: "worker" }));
    const attached = async () => (await bridge.call("autodom_diagnostics", {})).bridge.proxies;
    assert.equal(await attached(), 1);
    for (let i = 0; i < 150 && (await attached()); i++) await sleep(100);
    assert.equal(await attached(), 0, "the worker is dormant");
    assert.equal(json(await worker.callRaw("run_get", { runId, session: id })).ok, false);
    live.clear();
    await settled();
    assert.match(texts(await worker.callRaw("run_get", { runId, session: id }))[0], /other-secret/);
  } finally {
    await worker.stop(); // before the bridge goes: left alone it starts a broker that outlives the test
  }
});

test("with two browsers each is asked, unless it is known which one has the session", async (t) => {
  const { bridge, a } = await two(t);
  const said = { live: true };
  const asked = [];
  const ws = await bridge.linkOther();
  t.after(() => ws.close());
  ws.on("message", (data) => {
    const m = JSON.parse(String(data));
    if (m.type !== "TOOL_CALL") return;
    asked.push(m.tool);
    if (said.live !== undefined) ws.send(JSON.stringify({ type: "TOOL_RESULT", id: m.id, result: { live: said.live } }));
  });
  ws.send(JSON.stringify({ type: "KEEPALIVE", instanceId: "other", browser: { name: "Other", hasWindow: true } }));
  await sleep(200);
  const runId = strangersRun(bridge.home);
  const readable = async () => json(await a("run_get", { runId })).ok;
  await settled();
  assert.equal(await readable(), false, "the other browser has it");
  said.live = false;
  assert.equal(await readable(), true);
  delete said.live;
  assert.equal(await readable(), false, "one that does not answer may have it");
  assert.deepEqual([...new Set(asked)], ["__session_live"]);
});

test("many sessions are asked about at once", async (t) => {
  const { bridge, a } = await two(t, { onCall: (m) => (m.tool === "__session_live" ? sleep(700).then(() => ({ live: true })) : undefined) });
  for (let i = 0; i < 6; i++) strangersRun(bridge.home, `ses_00000000000000f${i}`, `code_strange_r${i}`);
  const from = Date.now();
  assert.equal(json(await a("run_list", { kind: "code" })).otherSessionRuns, 6);
  assert.ok(Date.now() - from < 2500, `${Date.now() - from} ms`);
});

// Another server process, going through the first, with the same data folder.
async function secondProcess(t, bridge, env = {}) {
  const other = await startBridge(undefined, { AUTODOM_SESSIONS: "strict", AUTODOM_HOME: bridge.home, ...env }, { port: bridge.port, worker: true });
  let stopping;
  const stop = () => (stopping ??= other.stop());
  t.after(stop);
  return { ...other, stop };
}

// Where such a session works is not known, so only its own process has the record.
test("another process does not read the runs and audit lines of a session no browser knows yet", async (t) => {
  const { bridge, a } = await two(t);
  const other = await secondProcess(t, bridge, { AUTODOM_CONFIRM_MODE: "true", AUTODOM_AUDIT: "on" });
  const slow = other.callRaw("run_code", { code: "await sleep(1200); return 'other-secret';", task: "three" });
  await sleep(500);
  const hidden = async () => {
    const list = json(await a("run_list", { kind: "code" }));
    return [list.codeRuns.length, list.otherSessionRuns];
  };
  assert.deepEqual(await hidden(), [0, undefined], "while it runs");
  const r = await slow;
  const c = idIn(r);
  await other.callRaw("navigate", { url: "https://other-secret.test/", session: c }); // held, so not sent
  await sleep(200);
  assert.deepEqual(await hidden(), [0, undefined], "and after it");
  assert.match(texts(await other.callRaw("run_get", { runId: json(r).runId, session: c }))[0], /other-secret/, "its own process has it");
  assert.equal(json(await a("run_get", { runId: json(r).runId })).ok, false);
  assert.doesNotMatch(texts(await a("audit_query"))[0], /other-secret/);
  assert.equal(bridge.frames.some((f) => f.clientId === c), false, "no browser was told of it");
  await other.callRaw("finish_session", { session: c });
  await settled();
  assert.equal(json(await a("run_get", { runId: json(r).runId })).ok, false, "nor when it is over");
});

test("the runs of a session can be read once its process is gone", async (t) => {
  let live = true;
  const { bridge, a } = await two(t, { onCall: (m) => (m.tool === "__session_live" ? { live } : undefined) });
  const other = await secondProcess(t, bridge);
  const { runId } = json(await other.callRaw("run_code", { code: "await autodom.click({ selector: '#c' }); return 'other-secret';", task: "three" }));
  await sleep(200);
  assert.equal(json(await a("run_get", { runId })).ok, false);
  await other.stop();
  live = false;
  await settled();
  assert.match(texts(await a("run_get", { runId }))[0], /other-secret/);
});

test("asking which sessions are live holds up nobody's calls", async (t) => {
  const { bridge } = await two(t, { env: { AUTODOM_MAX_INFLIGHT: "1" }, onCall: (m) => (m.tool === "__session_live" ? sleep(1000).then(() => ({ live: true })) : undefined) });
  const other = await secondProcess(t, bridge);
  const c = idIn(await other.callRaw("click", { selector: "#c", task: "three" }));
  for (let i = 0; i < 4; i++) strangersRun(bridge.home, `ses_00000000000000f${i}`, `code_strange_r${i}`);
  const asking = other.callRaw("run_list", { kind: "code", session: c });
  await sleep(100);
  const from = Date.now();
  await other.callRaw("click", { selector: "#c", session: c });
  assert.ok(Date.now() - from < 700, `the click waited ${Date.now() - from} ms`);
  assert.equal(json(await asking).otherSessionRuns, 4);
});

test("a session whose browser is gone for the moment is hidden at once, without waiting for an answer", async (t) => {
  const { bridge, a } = await two(t);
  const other = await secondProcess(t, bridge);
  const ws = await bridge.linkOther();
  ws.on("message", (data) => {
    const m = JSON.parse(String(data));
    if (m.type === "TOOL_CALL") ws.send(JSON.stringify({ type: "TOOL_RESULT", id: m.id, result: { success: true } }));
  });
  ws.send(JSON.stringify({ type: "KEEPALIVE", instanceId: "other", browser: { name: "Other", hasWindow: true } }));
  ws.send(JSON.stringify({ type: "BROWSER_USE" }));
  await sleep(300);
  const { runId } = json(await other.callRaw("run_code", { code: "await autodom.click({selector:'#c'}); return 'other-secret';", task: "three" }));
  await sleep(200);
  ws.terminate();
  await sleep(100);
  const from = Date.now();
  assert.equal(json(await a("run_get", { runId })).ok, false);
  assert.ok(Date.now() - from < 1500, `${Date.now() - from} ms`);
});

test("after a start, a session no linked browser has announced may be live in one that has not linked yet", async (t) => {
  const { bridge, a } = await two(t); // its browser says "not live" of anybody else
  bridge.send({ type: "SESSIONS", ids: [a.id], over: ["ses_00000000000000ee"] });
  await sleep(100);
  const away = strangersRun(bridge.home);
  const over = strangersRun(bridge.home, "ses_00000000000000ee", "code_strange_run2");
  assert.equal(json(await a("run_get", { runId: away })).ok, false);
  assert.match(texts(await a("run_get", { runId: over }))[0], /other-secret/, "the browser said that this one is over");
});

test("a browser that has linked and not announced its sessions yet settles nothing", async (t) => {
  const { bridge, a } = await two(t, { env: { AUTODOM_TAKEOVER_GRACE_MS: "300" } });
  bridge.send({ type: "SESSIONS", ids: [a.id], over: [STRANGER] });
  await sleep(100);
  const over = strangersRun(bridge.home);
  const unknown = strangersRun(bridge.home, "ses_00000000000000ee", "code_strange_run2");
  const ws = await bridge.linkOther();
  t.after(() => ws.close());
  ws.on("message", (data) => {
    const m = JSON.parse(String(data));
    if (m.type === "TOOL_CALL") ws.send(JSON.stringify({ type: "TOOL_RESULT", id: m.id, result: { live: false } }));
  });
  ws.send(JSON.stringify({ type: "KEEPALIVE", instanceId: "other", browser: { name: "Other", hasWindow: true } }));
  await sleep(100);
  assert.equal(json(await a("run_get", { runId: unknown })).ok, false);
  assert.match(texts(await a("run_get", { runId: over }))[0], /other-secret/);
});

test("a script that has called no tool yet is its session's already", async (t) => {
  const { a, b } = await two(t);
  const running = a("run_code", { code: "await sleep(1500); return 'end';" });
  await sleep(500);
  const [run] = json(await a("run_list", { kind: "code" })).codeRuns;
  assert.deepEqual([json(await b("run_list", { kind: "code" })).codeRuns, json(await b("run_cancel", { runId: run.runId })).ok], [[], false]);
  assert.equal(json(await running).result, "end");
});

test("a refused script_save is the session's in the audit log", async (t) => {
  const { bridge, a } = await two(t, { env: { AUTODOM_SCRIPT_SAVE: "deny", AUTODOM_AUDIT: "on" } });
  await a("script_save", { name: "Report", code: "return 1;" });
  await sleep(100);
  const dir = join(bridge.home, "audit");
  const last = readFileSync(join(dir, readdirSync(dir)[0]), "utf8").trim().split("\n").map((l) => JSON.parse(l)).at(-1);
  assert.deepEqual([last.tool, last.session], ["script_save", sessionTag(a.id)]);
});

test("asking whether other sessions are live writes nothing to the audit log", async (t) => {
  const { bridge } = await server(t, { live: new Set([STRANGER]) });
  const worker = await startBridge(undefined, { AUTODOM_SESSIONS: "strict", AUTODOM_AUDIT: "all" }, { port: bridge.port, worker: true });
  try {
    strangersRun(worker.home);
    const id = idIn(await worker.callRaw("click", { selector: "#w", task: "worker" }));
    await worker.callRaw("run_list", { kind: "code", session: id });
    await worker.callRaw("autodom_diagnostics", { session: id });
    await sleep(200);
    const dir = join(worker.home, "audit");
    const text = readdirSync(dir).map((f) => readFileSync(join(dir, f), "utf8")).join("");
    assert.match(text, /click/);
    assert.doesNotMatch(text, /__session_live|__diagnostics/);
  } finally {
    await worker.stop();
  }
});

test("no file names a session by the id that opens it", async (t) => {
  const stepsDir = mkdtempSync(join(tmpdir(), "tagged-steps-"));
  t.after(() => rmSync(stepsDir, { recursive: true, force: true }));
  const { bridge, a } = await two(t, { env: { AUTODOM_AUDIT: "all", AUTODOM_STEPS_DIR: stepsDir }, onCall: PAUSES });
  await a("run_code", { code: "await autodom.click({selector:'#x'}); return 'end';" });
  await a("run_code", HELD);
  await a("click", { selector: "#broken" });
  await bridge.callRaw("get_pinned_tab", { task: "waits for its first page" });
  await sleep(300);
  bridge.send({ type: "STEP_FRAME", clientId: a.id, n: 1, tool: "click", target: "#x", ok: true, ts: Date.now(), url: "https://a.test/", mime: "image/jpeg", data: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 7)]).toString("base64"), w: 480, h: 300, max: 200 });
  await sleep(200);
  const steps = readdirSync(stepsDir, { recursive: true }).join("\n");
  assert.ok(steps.includes(sessionTag(a.id)), steps);
  assert.doesNotMatch(steps, /ses_/, "nor by a folder's name");
  const files = readdirSync(bridge.home, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
  assert.ok(files.length >= 3, "audit, runs and errors");
  const text = files.map((e) => readFileSync(join(e.parentPath ?? e.path, e.name), "latin1")).join("\n");
  assert.ok(text.includes(sessionTag(a.id)));
  assert.doesNotMatch(text, /ses_[0-9a-f]{16}/);
});

const SCHEDULE = { workflowId: "wf_1", every: 60 };
test("a held schedule change belongs to a session, so it can be confirmed", async (t) => {
  const { bridge } = await server(t, { env: { AUTODOM_CONFIRM_MODE: "true" } });
  const held = await bridge.callRaw("schedule_create", SCHEDULE);
  const id = idIn(held);
  assert.equal(bridge.frames.length, 0);
  assert.equal(json(await bridge.callRaw("schedule_create", SCHEDULE)).code, "SESSION_REQUIRED");
  assert.equal(json(await approved(bridge, by(bridge, id), json(held).confirmId)).confirmed, true);
  assert.deepEqual(bridge.frames.map((f) => [f.tool, f.clientId]), [["schedule_create", id]]);
});

test("the same when an approval rule holds it, and in single mode without any id", async (t) => {
  const onCall = (m) => (m.tool === "schedule_create" && !m.confirmed ? { approvalRequired: true, domain: "a.test", rule: { match: "a.test" }, message: "asks" } : undefined);
  const { bridge } = await server(t, { onCall });
  const held = await bridge.callRaw("schedule_create", SCHEDULE);
  assert.equal(json(await approved(bridge, by(bridge, idIn(held)), json(held).confirmId)).confirmed, true);
  const single = (await server(t, { onCall, env: { AUTODOM_SESSIONS: "single" } })).bridge;
  assert.equal(json(await approved(single, single.callRaw, json(await single.callRaw("schedule_create", SCHEDULE)).confirmId)).confirmed, true);
});

test("finish_session stops that session's running and paused scripts, no others", async (t) => {
  const { a, b } = await two(t, { onCall: (m) => (m.params?.selector === "#wait" ? sleep(400).then(() => ({ success: true })) : PAUSES(m)) });
  const loop = "try { for (let i = 0; i < 6; i++) await autodom.click({selector:'#wait'}); } catch (e) { return 'caught'; } return 'end';";
  const paused = { a: json(await a("run_code", HELD)), b: json(await b("run_code", HELD)) };
  const running = [a("run_code", { code: loop }), b("run_code", { code: loop })];
  await sleep(600);
  await a("finish_session");
  const [mine, theirs] = (await Promise.all(running)).map(json);
  assert.deepEqual([mine.ok, theirs.ok, theirs.result], [false, true, "end"], JSON.stringify(mine));
  assert.match(mine.stopped.reason, /^Cancelled/);
  const status = async (runId) => json(await b("run_get", { runId })).status;
  assert.equal(await status(paused.a.runId), "cancelled");
  assert.equal(await status(paused.b.runId), "paused");
});

test("workflow_save without a workflow says whose draft it means; what needs no session still needs none", async (t) => {
  const { bridge, a } = await two(t);
  assert.equal(json(await bridge.callRaw("workflow_save", {})).code, "SESSION_REQUIRED");
  await bridge.callRaw("workflow_save", { workflow: { name: "x", steps: [] } });
  assert.match(bridge.frames.at(-1).clientId, /^mcp_/);
  await a("workflow_save");
  assert.equal(bridge.frames.at(-1).clientId, a.id);
});
