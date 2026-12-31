// An action held for the user's approval belongs to one session: only it may ask for the
// answer or cancel, it runs there, and only the user can say yes. The real server with a
// fake extension; the browser's side is in sw-sessions.test.mjs and sw-approvals.test.mjs.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApprovals } from "../server/approvals.js";
import { freePort } from "./e2e/mcp-client.mjs";
import { startBridge } from "./helpers/fake-bridge.mjs";

const WebSocket = createRequire(new URL("../server/package.json", import.meta.url))("ws");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const texts = (r) => (r.content || []).filter((c) => c.type === "text").map((c) => c.text);
const json = (r) => JSON.parse(texts(r)[0]);
const SHORT = { AUTODOM_CONFIRM_WAIT_MS: "300" }; // how long confirm_action waits for the user

async function until(what, get) {
  for (let i = 0; i < 200; i++, await sleep(25)) if (await get()) return;
  assert.fail(`timed out: ${what}`);
}

// Clicks run at once, navigations are held. `requests`: what the browser was asked.
async function server(t, { env = {}, opts } = {}) {
  const bridge = await startBridge(
    (m) => (m.tool.endsWith("finish_session") ? { finished: true, isolated: true, closed: [], restored: [] } : m.tool === "__session_live" ? { live: true } : { success: true }),
    { AUTODOM_SESSIONS: "strict", AUTODOM_CONFIRM_MODE: "true", ...SHORT, ...env }, opts);
  t.after(() => bridge.stop());
  const seen = [];
  bridge.ws?.on("message", (data) => {
    const m = JSON.parse(String(data));
    if (/^APPROVAL_|^CLIENT_GONE$/.test(m.type)) seen.push(m);
  });
  const start = async (task) => {
    const id = /session: (ses_[0-9a-f]{16})/.exec(texts(await bridge.callRaw("click", { selector: "#a", task })).at(-1))[1];
    return Object.assign((tool, args = {}) => bridge.callRaw(tool, { ...args, session: id }), { id });
  };
  const ran = () => bridge.frames.filter((f) => f.tool === "navigate").map((f) => [f.clientId, f.params.url]);
  return { bridge, seen, start, ran, requests: () => seen.filter((m) => m.type === "APPROVAL_REQUEST") };
}
const hold = async (as, url) => json(await as("navigate", { url })).confirmId;
const gone = async (as, confirmId) => assert.match(json(await as("confirm_action", { confirmId })).error, /^No pending confirmation|expired or was cancelled/);

test("two sessions wait at once: each is asked for by name, runs in its own session, and shows nothing of the other", async (t) => {
  const s = await server(t);
  const [a, b] = [await s.start("weekly report"), await s.start("invoices")];
  const [forA, forB] = [await hold(a, "https://a.test/private"), await hold(b, "https://b.test/")];
  await until("both questions", () => s.requests().length === 2);
  assert.deepEqual(s.requests().map((r) => [r.confirmId, r.session, r.task, r.domain]), [[forA, a.id, "weekly report", "a.test"], [forB, b.id, "invoices", "b.test"]]);

  // B's yes is not A's.
  await s.bridge.approve(forB);
  assert.equal(json(await a("confirm_action", { confirmId: forA })).waitingForUser, true);
  assert.deepEqual(s.ran(), []);
  assert.equal(json(await b("confirm_action", { confirmId: forB })).confirmed, true);
  assert.deepEqual(s.ran(), [[b.id, "https://b.test/"]]);

  // What B can read has nothing of A's question, and B's use of its number changes nothing.
  for (const [tool, args] of [["autodom_diagnostics"], ["audit_query"], ["run_list"], ["confirm_action", { confirmId: forA }], ["cancel_action", { confirmId: forA }]]) {
    const text = texts(await b(tool, args)).join("\n");
    for (const secret of [a.id, "a.test", "weekly report"]) assert.ok(!text.includes(secret), `${tool}: ${secret}`);
  }
  await s.bridge.approve(forA);
  await sleep(100);
  await gone(b, forA); // also once the user said yes: it is A's to run
  assert.equal(json(await a("confirm_action", { confirmId: forA })).confirmed, true);
  assert.deepEqual(s.ran().at(-1), [a.id, "https://a.test/private"]);
});

test("the approved call carries the page the user saw, directly and through a worker, and once", async (t) => {
  const primary = await server(t);
  const relayed = await server(t, { opts: { worker: true, port: primary.bridge.port } });
  for (const s of [primary, relayed]) {
    const a = await s.start("one");
    const { confirmId } = json(await a("close_tab", { tabId: 7 }));
    await until("the question", () => primary.requests().some((r) => r.confirmId === confirmId));
    const { clientId, shown, domain } = primary.requests().find((r) => r.confirmId === confirmId);
    assert.deepEqual([shown, domain], [{ site: "page.test", tabId: 1 }, "page.test"]);
    primary.bridge.send({ type: "APPROVAL_DECISION", clientId, confirmId, approved: true, shown: { site: "a.test", tabId: 7 } });
    assert.equal(json(await a("confirm_action", { confirmId })).confirmed, true);
    const { tool, confirmed, approvedFor } = primary.bridge.frames.at(-1);
    assert.deepEqual([tool, confirmed, approvedFor], ["close_tab", true, { site: "a.test", tabId: 7 }]);
    const other = await hold(a, "https://b.test/");
    await primary.bridge.approve(other);
    await a("confirm_action", { confirmId: other });
    assert.equal(primary.bridge.frames.at(-1).approvedFor, null, "a call that names its URL cannot go elsewhere");
  }
});

test("asked again, a question stays the one the call was held for", async (t) => {
  let site = "a.test";
  const s = await server(t, { opts: { page: () => ({ site, tabId: 7 }) } });
  const a = await s.start("one");
  const { confirmId } = json(await a("execute_code", { code: "1" }));
  await until("the question", () => s.requests().length === 1);
  site = "bank.test";
  assert.equal(json(await a("confirm_action", { confirmId })).waitingForUser, true);
  assert.deepEqual(s.requests().map((r) => [r.domain, r.shown]), Array(2).fill(["a.test", { site: "a.test", tabId: 7 }]));
});

test("a call for a tab it may not use is refused before anybody is asked, and says nothing of the tab", async (t) => {
  const refused = { error: "TAB_IN_USE: tab 9 is in use by another AutoDOM session.", code: "TAB_IN_USE", stop: true };
  const s = await server(t, { opts: { page: () => null, refused } });
  const a = await s.start("one");
  const r = json(await a("close_tab", { tabId: 9 }));
  assert.deepEqual([r.code, r.confirmRequired], ["TAB_IN_USE", undefined], JSON.stringify(r));
  await sleep(100);
  assert.equal(s.requests().length, 0);
});

// A browser whose page is `page.site`: it runs an approved click only for that one.
async function onPages(t, more = {}) {
  const page = { site: "a.test", tabId: 7 };
  const clicks = [];
  const bridge = await startBridge((m) => {
    if (m.tool !== "click" || m.params.selector !== "#buy") return { success: true };
    const domain = page.site;
    if (!m.confirmed) return { approvalRequired: true, tool: "click", tier: "write", domain, shown: { ...page }, message: "Your rule asks." };
    if (m.approvedFor?.site !== page.site) return { approvalRequired: true, pageChanged: true, tool: "click", tier: "write", domain, shown: { ...page }, message: `The page changed: now ${domain}.` };
    clicks.push(page.site);
    return { success: true, on: page.site };
  }, { AUTODOM_SESSIONS: "strict", ...SHORT, ...more.env }, { ...more.opts, page: () => ({ ...page }) });
  t.after(() => bridge.stop());
  const answer = async (confirmId) => {
    await sleep(150);
    bridge.send({ type: "APPROVAL_DECISION", clientId: (await mcpOf(bridge)), confirmId, approved: true, shown: { ...page } });
  };
  return { bridge, page, clicks, answer };
}
const owners = new WeakMap();
const mcpOf = async (bridge) => owners.get(bridge);

test("a page that changed before the approved call ran: the user is asked again, for the new one", async (t) => {
  const { bridge, page, clicks, answer } = await onPages(t);
  bridge.ws.on("message", (d) => {
    const m = JSON.parse(String(d));
    if (m.type === "APPROVAL_REQUEST") owners.set(bridge, m.clientId);
  });
  const id = /session: (ses_[0-9a-f]{16})/.exec(texts(await bridge.callRaw("click", { selector: "#a", task: "x" })).at(-1))[1];
  const a = (tool, args) => bridge.callRaw(tool, { ...args, session: id });
  const code = "const r = await autodom.click({selector:'#buy'}); return r.on;";
  for (const [how, call, done] of [["a call", () => a("click", { selector: "#buy" }), /"on": ?"bank\.test"/], ["a script", () => a("run_code", { code }), /bank\.test/]]) {
    page.site = "a.test";
    clicks.length = 0;
    const first = json(await call());
    await answer(first.confirmId);
    await sleep(100);
    page.site = "bank.test";
    const second = json(await a("confirm_action", { confirmId: first.confirmId }));
    assert.equal(second.confirmRequired, true, `${how}: ${JSON.stringify(second)}`);
    assert.notEqual(second.confirmId, first.confirmId);
    assert.equal(second.domain, "bank.test");
    assert.deepEqual(clicks, [], how);
    assert.equal(json(await a("confirm_action", { confirmId: second.confirmId })).waitingForUser, true, "the old answer does not count");
    await answer(second.confirmId);
    assert.match(texts(await a("confirm_action", { confirmId: second.confirmId }))[0], done);
    assert.deepEqual(clicks, ["bank.test"], how);
  }
});

test("a client's own prompt names the page, and asks again when it changed", async (t) => {
  for (const [how, env] of [["a rule", {}], ["confirm mode", { AUTODOM_CONFIRM_MODE: "true" }]]) {
    const { bridge, page, clicks } = await onPages(t, { env, opts: { initialize: false } });
    const _meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "inline", version: "1" },
      "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
    };
    const call = async (name, args, more = {}) => (await bridge.rpc("tools/call", { name, arguments: args, _meta, ...more })).result;
    const id = /session: (ses_[0-9a-f]{16})/.exec(texts(await call("get_page_info", { task: "x" })).at(-1))[1];
    const tool = how === "a rule" ? ["click", { selector: "#buy", session: id }] : ["execute_code", { code: "1", session: id }];
    const text = (r) => r.inputRequests.approve.params?.message ?? JSON.stringify(r.inputRequests);
    const asked = await call(...tool);
    assert.match(text(asked), / on a\.test/, how);
    if (how !== "a rule") {
      const yes = { inputResponses: { approve: { action: "accept", content: { approve: true } } }, requestState: asked.requestState };
      await call(...tool, yes);
      assert.deepEqual(bridge.frames.at(-1).approvedFor, { site: "a.test", tabId: 7 });
      continue;
    }
    page.site = "bank.test";
    const reply = (from) => call(...tool, { inputResponses: { approve: { action: "accept", content: { approve: true } } }, requestState: from.requestState });
    const again = await reply(asked);
    assert.match(text(again), / on bank\.test/);
    assert.deepEqual(clicks, []);
    await reply(again);
    assert.deepEqual(clicks, ["bank.test"]);
  }
});

test("a session that goes on in another worker is asked for there", async (t) => {
  const primary = await server(t);
  const worker = { opts: { worker: true, port: primary.bridge.port } };
  const [one, two] = [await server(t, worker), await server(t, worker)];
  const a = await one.start("one");
  const moved = (tool, args) => two.bridge.callRaw(tool, { ...args, session: a.id });
  const { confirmId } = json(await moved("navigate", { url: "https://a.test/" }));
  assert.equal(json(await moved("confirm_action", { confirmId })).waitingForUser, true);
  await primary.bridge.approve(confirmId);
  assert.equal(json(await moved("confirm_action", { confirmId })).confirmed, true);
});

test("a worker keeps its link while the user has not answered", async (t) => {
  const primary = await server(t);
  const s = await server(t, { env: { AUTODOM_BROKER: "1", AUTODOM_WORKER_IDLE_MS: "300" }, opts: { worker: true, port: primary.bridge.port } });
  const a = await s.start("one");
  const confirmId = await hold(a, "https://a.test/");
  await until("the question", () => primary.requests().length === 1);
  await sleep(2500);
  assert.equal((await primary.bridge.call("autodom_diagnostics", {})).bridge.proxies, 1);
  await primary.bridge.approve(confirmId);
  await sleep(1500);
  assert.equal(json(await a("confirm_action", { confirmId })).confirmed, true);
  await s.bridge.stop();
  s.bridge.stop = async () => {};
});

test("no route an agent has approves: arguments, use_tool, a script, REST, a relayed frame", async (t) => {
  const port = await freePort();
  const s = await server(t, { env: { AUTODOM_HTTP_PORT: String(port), AUTODOM_HTTP_TOKEN: "test-token-of-this-run" } });
  const a = await s.start("one");
  const confirmId = await hold(a, "https://a.test/");
  await until("the question", () => s.requests().length === 1);
  const yes = { confirmId, approved: true, confirmed: true };
  await a("confirm_action", yes);
  await a("use_tool", { name: "confirm_action", args: yes });
  await a("run_code", { code: `try { await autodom.confirm_action(${JSON.stringify(yes)}); } catch (e) { return String(e); }` });
  await fetch(`http://127.0.0.1:${port}/tools/confirm_action`, {
    method: "POST",
    headers: { Authorization: "Bearer test-token-of-this-run", "Content-Type": "application/json" },
    body: JSON.stringify({ confirmId, session: a.id }),
  }).then((r) => r.text());

  // Another process of this machine that has the bridge's own token, as a worker or as a stranger.
  const { token } = JSON.parse(readFileSync(join(tmpdir(), `autodom-bridge-${s.bridge.port}.json`), "utf8"));
  const peer = new WebSocket(`ws://127.0.0.1:${s.bridge.port}`, { headers: { Authorization: `Bearer ${token}` } });
  await new Promise((resolve, reject) => peer.on("open", resolve).on("error", reject));
  const told = [];
  peer.on("message", (data) => told.push(JSON.parse(String(data))));
  const { clientId } = s.requests()[0];
  const decision = { type: "APPROVAL_DECISION", clientId, confirmId, approved: true };
  peer.send(JSON.stringify(decision));
  peer.send(JSON.stringify({ type: "PROXY_HELLO", clientId: "mcp_00000000000000aa", pid: process.pid, sessions: [a.id] }));
  peer.send(JSON.stringify(decision));
  peer.send(JSON.stringify({ type: "INTERNAL_APPROVAL", frame: decision }));
  // A question of its own for that session is one of its own: the answer goes to it, not to A's call.
  peer.send(JSON.stringify({ type: "INTERNAL_APPROVAL", frame: { type: "APPROVAL_REQUEST", confirmId: 5, tool: "navigate", session: a.id, expiresAt: Date.now() + 9999 } }));
  await until("an answer to the worker", () => told.some((m) => m.type === "APPROVAL_SHOWN"));
  assert.equal(s.requests().at(-1).clientId, "mcp_00000000000000aa");
  s.bridge.send({ ...decision, clientId: "mcp_00000000000000aa", confirmId: 5 });
  await until("the answer", () => told.some((m) => m.type === "APPROVAL_DECISION"));
  peer.close();

  assert.equal(json(await a("confirm_action", { confirmId })).waitingForUser, true, "still the user's to answer");
  assert.deepEqual(s.ran(), []);
});

test("a session that ends while it waits takes its question along; the other's stays", async (t) => {
  for (const through of ["the port's own process", "a worker"]) {
    const primary = await server(t);
    const s = through === "a worker" ? await server(t, { opts: { worker: true, port: primary.bridge.port } }) : primary;
    const { ran, seen } = primary;
    const [a, b, c] = [await s.start("one"), await s.start("two"), await s.start("three")];
    const [forA, forB, forC] = [await hold(a, "https://a.test/"), await hold(b, "https://b.test/"), await hold(c, "https://c.test/")];
    await until("three questions", () => primary.requests().length === 3);
    const over = () => seen.filter((m) => m.type === "APPROVAL_DONE").map((m) => m.confirmId);

    await a("finish_session");
    await until(`${through}: A's is withdrawn`, () => over().includes(forA));
    // The browser ended it: idle, or the user closed its tabs.
    primary.bridge.send({ type: "SESSION_RELEASED", clientId: b.id, reason: "idle" });
    await until(`${through}: B's is withdrawn`, () => over().includes(forB));
    // The user's yes was on its way.
    for (const id of [forA, forB]) await primary.bridge.approve(id);
    await sleep(100);
    await gone(b, forB);
    assert.deepEqual(ran(), [], through);
    await primary.bridge.approve(forC);
    assert.equal(json(await c("confirm_action", { confirmId: forC })).confirmed, true, through);
    assert.deepEqual(ran(), [[c.id, "https://c.test/"]], through);
  }
});

test("a server that starts anew has no held calls: a late yes runs nothing", async (t) => {
  const primary = await server(t);
  const worker = { opts: { worker: true, port: primary.bridge.port } };
  const first = await server(t, worker);
  const a = await first.start("one");
  const confirmId = await hold(a, "https://a.test/");
  await until("the question", () => primary.requests().length === 1);
  await first.bridge.stop();
  first.bridge.stop = async () => {};
  const { clientId } = primary.requests()[0];
  await until("the browser hears that the server is gone", () => primary.seen.some((m) => m.type === "CLIENT_GONE" && m.clientId === clientId));
  const second = await server(t, worker);
  const again = (tool, args) => second.bridge.callRaw(tool, { ...args, session: a.id });
  await again("click", { selector: "#a" });
  await primary.bridge.approve(confirmId);
  await sleep(100);
  await gone(again, confirmId);
  assert.deepEqual(primary.ran(), []);
});

test("at most 10 wait for one session and 20 for one server", () => {
  const store = createApprovals();
  const add = (owner, n) => Array.from({ length: n }, () => store.hold({ owner, tool: "navigate" })).filter((id) => id !== null).length;
  assert.equal(add("ses_a", 12), 10);
  assert.equal(add("ses_b", 9), 9, "the others still have room");
  assert.equal(add("ses_c", 5), 1);
  store.dropOwner("ses_a");
  assert.equal(store.waiting().length, 10);
  assert.equal(add("ses_a", 1), 1);
});
