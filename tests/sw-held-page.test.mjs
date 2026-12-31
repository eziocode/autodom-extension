// A question about a held call names a page. The answer counts for that page only: when the tab
// shows another site by the time the call runs, or it would run in another tab, nothing happens
// and the question is asked anew. For MCP approvals, the side panel's own confirm and the chat.
import test from "node:test";
import assert from "node:assert/strict";
import { loadSw, panelSender, plain } from "./helpers/sw-harness.mjs";

const settle = (ms = 25) => new Promise((r) => setTimeout(r, ms));
const JAR = [{ name: "sid", value: "s3cr3t", domain: "x.test", path: "/" }];

async function start({ rules, tab, gecko = false } = {}) {
  const read = [];
  const sw = loadSw({
    gecko,
    tab: { url: "https://one.test/a", ...tab },
    local: rules ? { "autodom.approvalRules": rules } : undefined,
    // The minutes a question may stay open must not keep the test open.
    globals: { setTimeout: (fn, ms, ...args) => (ms > 20_000 ? setTimeout(fn, ms, ...args).unref() : setTimeout(fn, ms, ...args)) },
    setup(chrome) {
      chrome.cookies = { getAll: async (q) => (read.push(q.url), JAR), set: async (c) => c, remove: async (c) => c };
    },
  });
  sw.tabs.set(2, { id: 2, windowId: 1, active: false, url: "https://one.test/other", title: "Two", status: "complete" });
  await settle();
  await sw.tool("pin_tab", { tabId: 1 });
  sw.calls.length = 0;
  const call = async (tool, params, extra) => plain((await sw.tool(tool, params, extra)).result);
  const go = (url, id = 1) => (sw.tabs.get(id).url = url);
  return { sw, call, go, read };
}
const VALUES = { values: true };

test("a held call says which page it is about", async () => {
  const { call } = await start();
  assert.deepEqual((await call("get_cookies", VALUES)).shown, { site: "one.test", tabId: 1 });
});

for (const gecko of [false, true]) test(`approved for one site, the tab now shows another: not run, not remembered, asked anew (${gecko ? "Firefox" : "Chromium"})`, async () => {
  const { call, go, read } = await start({ gecko });
  const { shown } = await call("get_cookies", VALUES);
  go("https://two.test/");
  const late = await call("get_cookies", VALUES, { confirmed: true, approvedFor: shown });
  assert.equal(late.approvalRequired, true);
  assert.equal(late.pageChanged, true);
  assert.equal(late.domain, "two.test");
  assert.deepEqual(late.shown, { site: "two.test", tabId: 1 });
  assert.match(late.message, /one\.test.*two\.test/s);
  assert.deepEqual(read, [], "no cookie was read");
  assert.equal((await call("get_cookies", VALUES)).approvalRequired, true, "and no standing yes for the other site");
  const ok = await call("get_cookies", VALUES, { confirmed: true, approvedFor: late.shown });
  assert.equal(ok.cookies[0].value, "s3cr3t", "the new answer counts");
});

test("a tab that flips between two sites earns no standing yes for the other", async () => {
  const { sw, call, go } = await start();
  const { shown } = await call("get_cookies", VALUES);
  // The first look finds the other site, every later one the approved site again.
  const get = sw.chrome.tabs.get;
  for (let skip = 0; skip < 6; skip++) {
    let n = 0;
    sw.chrome.tabs.get = async (id) => ({ ...(await get(id)), url: n++ === skip ? "https://two.test/" : "https://one.test/a" });
    await call("get_cookies", VALUES, { confirmed: true, approvedFor: shown });
  }
  sw.chrome.tabs.get = get;
  go("https://two.test/");
  assert.equal((await call("get_cookies", VALUES)).approvalRequired, true);
});

test("a question about another tab names that tab's site", async () => {
  const { sw, call, go } = await start({ rules: [{ match: "*", tier: "destructive", policy: "ask" }] });
  for (const tabId of [2, 1]) await sw.tool("pin_tab", { tabId }); // both are the client's, 1 is the one it works on
  go("https://two.test/", 2);
  const held = await call("close_tab", { tabId: 2 });
  assert.equal(held.domain, "two.test", JSON.stringify(held));
  assert.deepEqual(held.shown, { site: "two.test", tabId: 2 });
});

test("another page of the same site is fine, another tab is not", async () => {
  const { call, go } = await start();
  const { shown } = await call("get_cookies", VALUES);
  go("https://one.test/b?c=1");
  assert.ok((await call("get_cookies", VALUES, { confirmed: true, approvedFor: shown })).cookies);

  const again = await start();
  const first = await again.call("get_cookies", VALUES);
  await again.sw.tool("pin_tab", { tabId: 2 });
  assert.equal((await again.call("get_cookies", VALUES, { confirmed: true, approvedFor: first.shown })).pageChanged, true);
});

test("a yes that does not say for what page counts for none", async () => {
  const { call, read } = await start();
  for (const approvedFor of [undefined, null, {}, { site: "one.test" }, "one.test"]) {
    assert.equal((await call("get_cookies", VALUES, { confirmed: true, approvedFor })).pageChanged, true, JSON.stringify(approvedFor));
  }
  assert.deepEqual(read, []);
});

test("a call that names its address does not depend on the page", async () => {
  const { call, go } = await start();
  const params = { url: "https://bank.test/", values: true };
  const held = await call("get_cookies", params);
  assert.equal(held.domain, "bank.test");
  go("https://two.test/");
  assert.ok((await call("get_cookies", params, { confirmed: true, approvedFor: held.shown ?? null })).cookies);
});

test("the same for uploads, approval rules and confirm mode", async () => {
  const rules = [{ match: "*", tier: "write", policy: "ask" }, { match: "*", tier: "destructive", policy: "ask" }];
  for (const [tool, params, opts] of [
    ["upload_file", { selector: "#f", files: ["/tmp/a.pdf"] }, {}],
    ["click", { selector: "#go" }, { rules }],
    ["execute_code", { code: "return 1" }, { rules }],
    ["set_storage", { key: "k", value: "v" }, { rules }],
    ["batch_actions", { actions: [{ tool: "click", params: { selector: "#go" } }] }, { rules }],
  ]) {
    const { sw, call, go } = await start(opts);
    const held = await call(tool, params);
    assert.deepEqual(held.shown, { site: "one.test", tabId: 1 }, `${tool} ${JSON.stringify(held)}`);
    go("https://two.test/");
    sw.calls.length = sw.cdp.length = 0;
    const late = await call(tool, params, { confirmed: true, approvedFor: held.shown });
    assert.equal(late.pageChanged, true, tool);
    assert.deepEqual([sw.calls.map((c) => c.name), sw.cdp.map((c) => c.method)], [[], []], `${tool} did nothing`);
  }
  // Held by the server alone (confirm mode): the extension would not have asked.
  const { sw, call, go } = await start();
  go("https://two.test/");
  sw.calls.length = 0;
  const late = await call("set_storage", { key: "k", value: "v" }, { confirmed: true, asked: true, approvedFor: { site: "one.test", tabId: 1 } });
  assert.equal(late.pageChanged, true);
  assert.equal(sw.calls.length, 0);
  const now = await call("set_storage", { key: "k", value: "v" }, { confirmed: true, asked: true, approvedFor: late.shown });
  assert.notEqual(now.pageChanged, true);
});

test("the server can ask which page a call would act on: the agent's tab, not the user's", async () => {
  const { sw, call } = await start();
  for (const tabId of [2, 1]) await sw.tool("pin_tab", { tabId }); // both are the client's
  const page = async (tool, params, client) => (await call("__approval_page", { tool, params }, client)).page;
  assert.deepEqual(await page("set_storage", {}), { site: "one.test", tabId: 1 });
  assert.deepEqual(await page("close_tab", { tabId: 2 }), { site: "one.test", tabId: 2 });
  assert.equal(await page("navigate", { url: "https://a.test/" }), null, "names its address");
  assert.equal(await page("schedule_delete", {}), null, "acts on no page");
  await sw.tool("pin_tab", { tabId: 2 });
  assert.equal((await page("set_storage", {})).tabId, 2, "though tab 1 is in front");
});

test("the panel shows the agent's page for a request that comes without one", async () => {
  const { sw, go } = await start();
  go("https://agent.test/", 2);
  await sw.tool("pin_tab", { tabId: 2 });
  sw.ctx.__msg = { type: "APPROVAL_REQUEST", clientId: "codex", confirmId: 5, tool: "set_storage", domain: null, expiresAt: Date.now() + 60000 };
  await sw.run("_onWsConn_APPROVAL_REQUEST(__msg)");
  const listed = await new Promise((resolve) => {
    for (const fn of sw.chrome.runtime.onMessage.listeners) fn({ type: "APPROVALS_LIST" }, panelSender(sw.chrome), resolve);
  });
  assert.equal(plain(listed).approvals[0].domain, "agent.test");
});

test("the side panel's own confirm runs on the page it was asked for", async () => {
  for (const moved of [true, false]) {
    const { sw, go } = await start();
    sw.run("confirmBeforeSubmitConfig.enabled = true");
    const held = plain(await sw.run('handleToolCall("fill_form", { fields: [{ selector: "#a", value: "b" }] }, "x", _makeCallContext({ origin: "panel", tabId: 1 }))'));
    assert.equal(held.confirmRequired, true, JSON.stringify(held));
    if (moved) go("https://two.test/");
    sw.calls.length = 0;
    const r = await new Promise((resolve) => {
      for (const fn of sw.chrome.runtime.onMessage.listeners) fn({ type: "CONFIRM_SUBMIT_ACTION", confirmId: held.confirmId }, panelSender(sw.chrome), resolve);
    });
    if (moved) assert.match(r.error || "", /two\.test/);
    assert.equal(sw.calls.length > 0, !moved, JSON.stringify(plain(r)));
  }
});

test("the chat agent's answered question counts for the page it named", async () => {
  for (const moved of [true, false]) {
    const { sw, go } = await start();
    const asked = [];
    sw.ctx.__ask = (_surface, request) => (asked.push(request), Promise.resolve());
    sw.run("_askChatUser = __ask");
    sw.calls.length = 0;
    const done = sw.run('executeAgentTool("click", { selector: "#go" }, _makeCallContext({ origin: "agent", tabId: 1 }))');
    for (let i = 0; i < 40 && !asked.length; i++) await settle(5);
    assert.equal(asked[0]?.origin, "https://one.test", "it asked");
    if (moved) go("https://two.test/");
    sw.ctx.__id = asked[0].requestId;
    sw.run("AutoDOMActionGate.deliverDecision(__id, { allowed: true })");
    const r = plain(await done);
    assert.equal(r.pageChanged === true, moved, JSON.stringify(r));
    assert.equal(sw.calls.length > 0, !moved);
  }
});
