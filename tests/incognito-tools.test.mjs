// `incognito` on the tools that open a tab, in the service worker of both builds.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { toFirefoxManifest } from "../scripts/firefox-manifest.mjs";
import { event, loadSw, plain } from "./helpers/sw-harness.mjs";

const A = "ses_aaaaaaaaaaaaaaaa";
const WHY = { incognito: true, incognitoReason: "user asked" };

// Window 1 is a normal one, window 2 an incognito one; each shows a page of the user's.
async function world({ gecko = false, last = 1, isolation, local, keep = [] } = {}) {
  const tabs = new Map([
    [10, { id: 10, windowId: 1, index: 0, active: true, incognito: false, url: "https://user.test/", title: "User" }],
    [20, { id: 20, windowId: 2, index: 0, active: true, incognito: true, url: "https://secret.test/page", title: "Secret page" }],
  ]);
  // written: every write to storage and every notification as it happens, not what is left at the end.
  for (const [id, tab] of keep) tabs.set(id, { ...tab });
  const state = { allowed: true, last, stored: {}, written: [] };
  let nextId = 100;
  const area = (name) => ({
    get: async (keys, cb) => {
      const out = Object.fromEntries([].concat(keys ?? Object.keys(state.stored)).filter((k) => k in (local || {})).map((k) => [k, local[k]]));
      if (typeof cb === "function") cb(out);
      return out;
    },
    set: async (o, cb) => {
      for (const [k, v] of Object.entries(o)) {
        state.stored[`${name} ${k}`] = structuredClone(plain(v));
        state.written.push(`${name} ${k} ${JSON.stringify(v)}`);
      }
      if (typeof cb === "function") cb();
    },
    remove: async () => {},
  });
  const windowOf = (id, populate) => ({ id, type: "normal", incognito: id === 2, focused: id === state.last, ...(populate && { tabs: [...tabs.values()].filter((t) => t.windowId === id) }) });
  const sw = loadSw({
    gecko,
    noTabGroups: true,
    setup(c) {
      c.storage = { local: area("local"), session: area("session"), onChanged: event() };
      c.notifications = { create: (...args) => (state.written.push(`notification ${JSON.stringify(args.find((x) => x && typeof x === "object"))}`), args.at(-1)?.call?.(null, "n")), clear() {}, onClicked: event() };
      c.extension.isAllowedIncognitoAccess = async () => state.allowed;
      c.windows = {
        onCreated: event(), onRemoved: event(), onFocusChanged: event(),
        get: async (id, o) => windowOf(id, o?.populate),
        getAll: async (o) => [1, 2].map((id) => windowOf(id, o?.populate)),
        getLastFocused: async () => windowOf(state.last),
        update: async (id) => windowOf(id),
      };
      Object.assign(c.tabs, {
        get: async (id) => {
          if (!tabs.has(id)) throw new Error(`No tab with id: ${id}`);
          return { ...tabs.get(id) };
        },
        query: async (q = {}) => [...tabs.values()].filter((t) => (q.active == null || t.active === q.active) && (!q.currentWindow || t.windowId === state.last) && (q.windowId == null || t.windowId === q.windowId)).map((t) => ({ ...t })),
        create: async ({ url, windowId = state.last }) => {
          const tab = { id: nextId++, windowId, index: 1, active: false, incognito: windowId === 2, url, title: "", status: "complete" };
          tabs.set(tab.id, tab);
          return { ...tab };
        },
        update: async (id, props) => {
          Object.assign(tabs.get(id), props.url ? { url: props.url } : {});
          return { ...tabs.get(id) };
        },
        remove: async (id) => void tabs.delete(id),
        goBack: async () => {},
      });
    },
  });
  await new Promise((r) => setTimeout(r, 25));
  let started = false;
  // client: one without a session id, as with AUTODOM_SESSIONS=single
  const call = async (tool, params = {}, { client, task } = {}) => {
    const fields = isolation === false ? { isolation: false } : {};
    const marked = ({ result, mark }) => plain({ ...result, ...(mark !== undefined && { __private: mark }) });
    if (client) return marked(await sw.tool(tool, params, client, fields));
    const reply = await sw.tool(tool, params, A, { session: { start: !started, ...(task && { task }) }, ...fields });
    started = true;
    return marked(reply);
  };
  const opened = () => [...tabs.values()].filter((t) => t.id >= 100);
  const wrote = (pattern) => state.written.filter((text) => pattern.test(text));
  return { sw, state, tabs, call, opened, wrote };
}
const NAV = { url: "https://a.test/", waitUntil: "none" };

for (const gecko of [false, true]) {
  const kind = gecko ? "Firefox" : "Chromium";

  test(`${kind}: navigate and open_new_tab with incognito open there and say why; the session stays`, async () => {
    for (const [tool, params] of [["navigate", NAV], ["browser_navigate", NAV], ["open_new_tab", { url: "https://a.test/" }], ["browser_tabs", { action: "new", url: "https://a.test/" }]]) {
      const w = await world({ gecko });
      const r = await w.call(tool, { ...params, ...WHY });
      assert.deepEqual([r.error, r.incognito, r.incognitoReason, r.__private], [undefined, true, "user asked", true], tool);
      assert.deepEqual(w.opened().map((t) => t.windowId), [2], tool);
      await w.call("open_new_tab", { url: "https://b.test/" });
      assert.deepEqual(w.opened().map((t) => t.windowId), [2, 2], tool);
    }
  });

  test(`${kind}: access off: INCOGNITO_OFF with the setting's name, and nothing opens`, async () => {
    for (const [tool, params] of [["navigate", NAV], ["open_new_tab", { url: "https://a.test/" }]]) {
      const w = await world({ gecko });
      w.state.allowed = false;
      const r = await w.call(tool, { ...params, ...WHY });
      assert.equal(r.code, "INCOGNITO_OFF");
      assert.equal(r.stop, true, "what was sent after it does not run on another tab");
      assert.match(r.error, gecko ? /Run in Private Windows/ : /Allow in Incognito/);
      assert.equal(w.opened().length, 0);
    }
  });
}

test("a session that works in a normal tab: navigate with the other value and a reason gets a new tab", async () => {
  const w = await world();
  const first = await w.call("navigate", NAV);
  assert.equal(first.incognito, undefined, "nothing was asked, nothing is said");
  assert.equal((await w.call("navigate", { ...NAV, incognito: true })).code, "INCOGNITO_REASON");
  assert.equal(w.opened().length, 1);
  const r = await w.call("navigate", { ...NAV, ...WHY });
  assert.deepEqual([r.incognito, r.autoCreatedTab], [true, true]);
  assert.deepEqual(w.opened().map((t) => t.windowId), [1, 2]);
  assert.equal((await w.call("navigate", { ...NAV, ...WHY })).autoCreatedTab, undefined, "it is there already");
  assert.equal((await w.call("get_pinned_tab")).incognito, true);
  const back = await w.call("navigate", { ...NAV, incognito: false, incognitoReason: "user asked" });
  assert.equal(back.incognito, false);
  assert.deepEqual(w.opened().map((t) => t.windowId), [1, 2, 1]);
});

test("the user is in an incognito window and nothing is said: incognito, and the reply says so; false wins", async () => {
  const w = await world({ last: 2 });
  assert.match((await w.call("navigate", NAV)).incognitoReason, /used last/);
  const other = await world({ last: 2 });
  assert.equal((await other.call("navigate", { ...NAV, incognito: false })).incognito, false);
  assert.deepEqual(other.opened().map((t) => t.windowId), [1]);
});

test("in a batch: the first step, and a later one", async () => {
  const w = await world();
  await w.call("batch_actions", { actions: [{ tool: "navigate", args: { ...NAV, ...WHY } }] });
  assert.deepEqual(w.opened().map((t) => t.windowId), [2]);
  const later = await world();
  await later.call("batch_actions", { actions: [{ tool: "navigate", args: NAV }, { tool: "navigate", args: { ...NAV, ...WHY } }] });
  assert.deepEqual(later.opened().map((t) => t.windowId), [1, 2]);
});

test("isolation off: the same two parameters; without them the tab in front is used as ever", async () => {
  const w = await world({ isolation: false });
  const r = await w.call("open_new_tab", { url: "https://a.test/", ...WHY });
  assert.deepEqual([r.error, r.incognito], [undefined, true]);
  assert.deepEqual(w.opened().map((t) => t.windowId), [2]);
  const own = await world({ isolation: false });
  assert.match((await own.call("pin_tab", { tabId: 20 })).note, /incognito:false/);
  assert.equal((await own.call("open_new_tab", { url: "https://a.test/" })).incognito, true, "it chose an incognito tab");
  // The same rule as for sessions: where the user was when the work began, and it is said.
  const front = await world({ isolation: false, last: 2 });
  const there = await front.call("open_new_tab", { url: "https://a.test/" });
  assert.deepEqual([there.incognito, /used last/.test(there.incognitoReason)], [true, true]);
  assert.deepEqual([own, front].map((x) => x.opened().map((t) => t.windowId)), [[2], [2]]);
  assert.equal((await front.call("open_new_tab", { url: "https://a.test/", incognito: false, incognitoReason: "user asked" })).incognito, false, "false wins over the mode so far");
  assert.equal(front.opened().at(-1).windowId, 1);
  const says = await world({ isolation: false, last: 2 });
  assert.equal((await says.call("navigate", NAV)).incognito, true, "the tab in front is one");
  const off = await world({ isolation: false });
  off.state.allowed = false;
  assert.equal((await off.call("open_new_tab", { url: "https://a.test/", ...WHY })).code, "INCOGNITO_OFF");
  assert.equal((await off.call("navigate", { ...NAV, ...WHY })).code, "INCOGNITO_OFF");
  assert.equal(off.opened().length, 0);
  assert.equal(off.tabs.get(10).url, "https://user.test/");
});

test("every list shows the user's incognito tab to a normal session, marked, and tells the server", async () => {
  const w = await world();
  await w.call("navigate", NAV);
  for (const [tool, params, tabsOf] of [
    ["list_tabs", { all: true }, (r) => r.tabs],
    ["browser_tabs", { action: "list", all: true }, (r) => r.tabs],
    ["list_popups", {}, (r) => r.windows.flatMap((x) => x.tabs)],
    ["batch_actions", { actions: [{ tool: "list_tabs", args: { all: true } }] }, (r) => r.results[0].result.tabs],
  ]) {
    const r = await w.call(tool, params);
    const tab = tabsOf(r).find((t) => t.id === 20);
    assert.deepEqual([tab.url, tab.title, tab.incognito], ["https://secret.test/page", "Secret page", true], tool);
    assert.equal(r.__private, "seen", tool);
    assert.equal(tabsOf(r).find((t) => t.id === 10).incognito === true, false, tool);
  }
  assert.equal((await w.call("list_tabs")).__private, false, "its own tabs only");
  assert.equal((await w.call("switch_tab", { tabId: 20 })).code, "TAB_IN_USE", "seeing is not touching");
});

test("nothing of an incognito tab is stored by the extension, also after a normal session has listed it", async () => {
  const w = await world();
  await w.call("navigate", NAV);
  await w.call("list_tabs", { all: true });
  const refused = await w.call("workflow_save", { workflow: { name: "Secret page", steps: [{ action: "navigate", url: "https://x.test/" }] } });
  assert.equal(refused.code, "INCOGNITO_NOT_SAVED");
  assert.equal((await w.call("workflow_save", { workflow: { name: "Mine", steps: [{ action: "navigate", url: "https://x.test/" }] } })).ok, true);
  await w.call("navigate", { url: "https://hidden.test/", waitUntil: "none", ...WHY });
  assert.equal((await w.call("workflow_record_start")).code, "INCOGNITO_NOT_SAVED");
  await new Promise((r) => setTimeout(r, 700));
  const text = JSON.stringify(w.state.stored);
  assert.doesNotMatch(text, /secret\.test|Secret page|hidden\.test/);
  assert.match(text, new RegExp(`{"id":"${A}","incognito":true}`));
});

test("both packages: one copy of the extension serves both kinds of window", () => {
  const manifest = JSON.parse(readFileSync(new URL("../extension/manifest.json", import.meta.url), "utf8"));
  assert.equal(manifest.incognito, "spanning");
  assert.equal(toFirefoxManifest(manifest).incognito, "spanning");
});

// ── stored only when it is known to be normal ───────────────────────────

const settle = (ms = 700) => new Promise((r) => setTimeout(r, ms));

test("schedules and shortcuts: not from a session in incognito, nor with what one was shown", async () => {
  const saves = [
    ["schedule_create", { prompt: "look at https://hidden.test/", every: 60, name: "hidden plan" }],
    ["shortcut_save", { name: "hidden", prompt: "look at https://hidden.test/" }],
  ];
  const w = await world();
  await w.call("navigate", { ...NAV, ...WHY });
  for (const [tool, params] of saves) assert.equal((await w.call(tool, params)).code, "INCOGNITO_NOT_SAVED", tool);
  assert.deepEqual(w.wrote(/hidden/), []);
  // Only the id, as the server sends it for runNow: nothing of the session is stored.
  assert.equal((await w.call("schedule_update", { id: "none" })).error, "Schedule not found");

  const normal = await world();
  await normal.call("navigate", NAV);
  const { schedule } = await normal.call("schedule_create", { prompt: "mine", every: 60 });
  await normal.call("list_tabs", { all: true });
  assert.equal((await normal.call("schedule_create", { prompt: "https://secret.test/page", every: 60 })).code, "INCOGNITO_NOT_SAVED");
  assert.equal((await normal.call("schedule_update", { id: schedule?.id ?? "x", name: "Secret page" })).code, "INCOGNITO_NOT_SAVED");
  assert.deepEqual(normal.wrote(/secret\.test|Secret page/), []);
  assert.equal((await normal.call("shortcut_save", { name: "mine", prompt: "do it" })).ok, true);
});

test("a scheduled run that worked in incognito: its words are neither stored nor shown by the system", async () => {
  for (const [report, kept] of [[{ status: "failed", detail: "no button on https://hidden.test/", incognito: true }, false], [{ status: "failed", detail: "Secret page" }, false], [{ status: "failed", detail: "plain words" }, true]]) {
    const w = await world({ local: { "autodom.schedules": { s1: { id: "s1", name: "plan", scriptId: "x", every: 60, enabled: true, notifyOn: "always" } } } });
    const fired = w.sw.run(`workflowScheduler.fire("s1", "schedule")`);
    await settle(50);
    const { id } = w.sw.ws.sent.find((m) => m.type === "RUN_SCRIPT");
    await w.sw.run(`_onWsConn_RUN_SCRIPT_RESULT(${JSON.stringify({ id, result: report })})`);
    await fired;
    assert.equal(w.wrote(/hidden|Secret page/).length, 0, JSON.stringify(report));
    assert.equal(w.wrote(/^notification/).length, 1);
    assert.equal(w.wrote(/plain words/).length > 0, kept);
  }
});

test("a question to the user about a call whose window is not known: nothing stored, no site in the notification", async () => {
  const ask = (w, request) => w.sw.run(`_onWsConn_APPROVAL_REQUEST(${JSON.stringify({ confirmId: 5, clientId: "mcp_1", tool: "navigate", domain: "hidden.test", params: `{"url":"https://hidden.test/"}`, expiresAt: Date.now() + 60000, ...request })})`);
  for (const session of ["ses_bbbbbbbbbbbbbbbb", A]) {
    const w = await world();
    if (session === A) await w.call("navigate", { ...NAV, ...WHY });
    await ask(w, { session });
    await settle(50);
    assert.deepEqual(w.wrote(/hidden/), [], session);
    assert.equal(w.wrote(/^notification/).length, 1);
    const { approvals } = plain(await w.sw.run(`_approvals.list({ id: chrome.runtime.id, url: chrome.runtime.getURL("sidepanel/index.html") })`));
    assert.equal(approvals[0].domain, "hidden.test", "the user sees what they approve");
  }
  const asks = await world();
  await asks.call("navigate", NAV);
  await ask(asks, { session: A, params: `{"url":"https://hidden.test/","incognito":true}` });
  assert.deepEqual(asks.wrote(/hidden/), [], "a normal session that wants an incognito tab");
  const normal = await world();
  await normal.call("navigate", NAV);
  await ask(normal, { session: A });
  assert.equal(normal.wrote(/^notification.*hidden\.test/).length, 1);
  assert.ok(normal.wrote(/autodom\.approvals.*hidden/).length > 0);
});

test("the chat: a question about an incognito tab, and its log of permissions", async () => {
  const agent = (w, tool, params, tabId) => w.sw.run(`executeAgentTool(${JSON.stringify(tool)}, ${JSON.stringify(params)}, _makeCallContext({ origin: "agent", tabId: ${tabId}, windowId: 1 }))`);
  const w = await world({ local: { autodomAskBeforeAct: { enabled: true } } });
  w.sw.run(`AutoDOMActionGate.setSettings?.({ enabled: true }); _askChatUser = async (surface, request) => { __asked.push(request); AutoDOMActionGate.deliverDecision(request.requestId, { allowed: true, persist: request.transition ? "transition" : "origin" }); }`.replace("__asked", "(globalThis.__asked ??= [])"));
  // From a normal tab, but into an incognito window.
  for (const [tool, params] of [
    ["navigate", { url: "https://hidden.test/", waitUntil: "none", ...WHY }],
    ["batch_actions", { actions: [{ tool: "navigate", args: { url: "https://hidden.test/", waitUntil: "none", ...WHY } }] }],
  ]) await agent(w, tool, params, 10);
  await agent(w, "click", { selector: "#a" }, 20);
  await settle();
  assert.deepEqual(w.wrote(/hidden|secret/), []);

  const asks = await world();
  await asks.sw.run(`_askChatUser("sidepanel", { requestId: "r", toolName: "click", origin: "https://secret.test", params: "{}", category: "write", tabId: 20, incognito: true })`);
  assert.deepEqual(asks.wrote(/secret/), []);
  assert.equal(asks.wrote(/^notification/).length, 1);
  // Answered, or its timer keeps this process.
  await asks.sw.run(`(async () => { const panel = { id: chrome.runtime.id, url: chrome.runtime.getURL("sidepanel/index.html") }; const { approvals: [r] } = await _approvals.list(panel); await _approvals.decide({ clientId: r.clientId, confirmId: r.confirmId, approved: false }, panel); })()`);
});

test("the task of a session is not stored before it is known where it works", async () => {
  const w = await world();
  await w.call("get_page_info", {}, { task: "hidden work" });
  assert.deepEqual(w.wrote(/hidden work/), []);
  await w.call("navigate", NAV);
  await settle(50);
  assert.ok(w.wrote(/hidden work/).length > 0, "it is a normal one");
});

test("the worker starts again: a session that was shown incognito tabs saves nothing that could name one", async () => {
  const w = await world();
  await w.call("navigate", NAV);
  await w.call("list_tabs", { all: true });
  await settle(50);
  const kept = w.state.stored["local __autodom_sessions"];
  assert.doesNotMatch(JSON.stringify(kept), /secret/);
  const again = await world({ local: { __autodom_sessions: kept, __autodom_sessions_run: kept.run }, keep: w.tabs });
  const saved = plain((await again.sw.tool("workflow_save", { workflow: { name: "x", steps: [{ action: "navigate", url: "https://secret.test/page" }] } }, A, { session: { start: false } })).result);
  assert.equal(saved.code, "INCOGNITO_NOT_SAVED", JSON.stringify(saved));
});

// ── modes at the edges ──────────────────────────────────────────────────

test("a client without a session id, isolation off, after a restart: a clear error, and the user's tab is left alone", async () => {
  for (const tool of ["navigate", "open_new_tab", "click"]) {
    const w = await world({ isolation: false, local: { __autodom_sessions: { v: 1, sessions: {}, incognito: [{ id: "codex", incognito: true }] } } });
    const r = await w.call(tool, tool === "click" ? { selector: "#a" } : NAV, { client: "codex" });
    assert.equal(r.code, "INCOGNITO_LOST", `${tool}: ${JSON.stringify(r)}`);
    assert.deepEqual([w.opened().length, w.tabs.get(10).url], [0, "https://user.test/"]);
    assert.equal((await w.call("open_new_tab", { ...NAV, incognito: false }, { client: "codex" })).success, true);
  }
});

test("a scheduled script never opens in incognito because the user is there", async () => {
  const w = await world({ last: 2 });
  const { result } = await w.sw.tool("navigate", NAV, "mcp_1:script:1", { unattended: true });
  assert.equal(result.incognito, undefined, JSON.stringify(result));
  assert.deepEqual(w.opened().map((t) => t.windowId), [1]);
});

test("a later step of a batch that opens in incognito says so", async () => {
  const w = await world();
  const r = await w.call("batch_actions", { actions: [{ tool: "navigate", args: NAV }, { tool: "navigate", args: { ...NAV, ...WHY } }, { tool: "open_new_tab", args: { url: "https://b.test/" } }] });
  assert.deepEqual(r.results.map((x) => [x.result.incognito, x.result.incognitoReason]), [[undefined, undefined], [true, "user asked"], [true, "user asked"]]);
});

test("the chat's own agent has the same two parameters, follows the same rule and says it", async () => {
  const run = async (w, tool, params, tabId) => plain(await w.sw.run(`(async () => {
    AutoDOMActionGate.requestDecision = async () => ({ allowed: true });
    const ctx = globalThis.__ctx ??= _makeCallContext({ origin: "agent", tabId: ${tabId}, windowId: ${tabId === 20 ? 2 : 1} });
    return executeAgentTool(${JSON.stringify(tool)}, ${JSON.stringify(params)}, ctx);
  })()`));
  const catalog = (await world()).sw.run(`JSON.stringify(AutoDOMAgent.TOOL_CATALOG.filter((t) => ["navigate", "open_new_tab"].includes(t.name)).map((t) => Object.keys(t.parameters.properties)))`);
  for (const names of JSON.parse(catalog)) assert.ok(names.includes("incognito") && names.includes("incognitoReason"), names.join());
  const asked = await world();
  assert.equal((await run(asked, "open_new_tab", { url: "https://a.test/", ...WHY }, 10)).incognito, true);
  assert.equal(asked.opened()[0].windowId, 2);
  const front = await world({ last: 2 });
  const r = await run(front, "open_new_tab", { url: "https://a.test/" }, 20);
  assert.deepEqual([r.incognito, front.opened()[0].windowId], [true, 2]);
  assert.match(r.incognitoReason, /used last/);
  assert.equal((await run(front, "open_new_tab", { url: "https://a.test/", incognito: false, incognitoReason: "user asked" }, 20)).incognito, false);
});

test("pin_tab says in which kind of window the session opens its tabs from then on, both ways", async () => {
  const w = await world();
  await w.call("navigate", { ...NAV, ...WHY });
  assert.match((await w.call("pin_tab", { tabId: 10 })).note, /normal windows.*nothing about it is saved/s);
  assert.match((await w.call("pin_tab", { tabId: 20 })).note, /incognito windows/);
  assert.equal((await (await world()).call("pin_tab", { tabId: 10 })).note, undefined, "nothing changes");
});

test("a call that names a private tab, in a step of a batch too: the server is told the number", async () => {
  const w = await world();
  await w.call("navigate", NAV);
  assert.deepEqual((await w.call("switch_tab", { tabId: 20 })).__private, [20]);
  assert.deepEqual((await w.call("batch_actions", { actions: [{ tool: "click", args: { tabId: 20, selector: "#a" } }] })).__private, [20]);
  assert.equal((await w.call("get_page_info")).__private, false, "the session goes on as a normal one");
});

test("a session that is shown private tabs is noted before it gets the list", async () => {
  const w = await world();
  await w.call("navigate", NAV);
  await settle(50);
  w.state.written.length = 0;
  const seen = w.sw.tool("list_tabs", { all: true }, A, { session: { start: false } }).then(() => w.wrote(/__autodom_sessions .*"readers":\["ses_/).length);
  assert.ok((await seen) > 0);
});

test("an error in the worker itself: the reply says that nothing is known", async () => {
  const w = await world();
  w.sw.run(`_runBridgeToolCall = async () => { throw new Error("broken") }`);
  assert.equal((await w.call("get_page_info")).__private, "unknown");
});

test("a client without a session id that has done nothing yet: normal only if the user is in a normal window", async () => {
  for (const [last, kept] of [[1, true], [2, false]]) {
    const w = await world({ isolation: false, last });
    assert.equal((await w.call("schedule_create", { prompt: "look at https://hidden.test/", every: 60 }, { client: "codex" })).ok === true, kept, `window ${last}`);
    await w.sw.run(`_onWsConn_APPROVAL_REQUEST(${JSON.stringify({ confirmId: 5, clientId: "codex", tool: "navigate", domain: "hidden.test", params: "{}", expiresAt: Date.now() + 60000 })})`);
    await settle(50);
    assert.equal(w.wrote(/hidden/).length > 0, kept);
  }
});

test("a held call of a session of which nothing is known is stored once it is known to be normal", async () => {
  const w = await world();
  await w.sw.run(`_onWsConn_APPROVAL_REQUEST(${JSON.stringify({ confirmId: 5, clientId: "mcp_1", session: A, tool: "navigate", domain: "hidden.test", params: "{}", expiresAt: Date.now() + 60000 })})`);
  await settle(50);
  assert.deepEqual(w.wrote(/hidden/), []);
  await w.call("navigate", NAV);
  await settle(50);
  assert.ok(w.wrote(/autodom\.approvals.*hidden/).length > 0);
});

test("the chat's work leaves no session behind, and one answer's window is not the next one's", async () => {
  const w = await world({ last: 2 });
  await w.sw.run(`(async () => { for (let i = 0; i < 3; i++) await toolOpenNewTab({ url: "https://a.test/" }, _makeCallContext({ origin: "agent" })); })()`);
  await settle(50);
  assert.deepEqual(w.wrote(/chat:/), []);
  assert.equal(w.sw.run(`AutoDOMTabGroup.isKnownClient("other")`) || w.state.last === 2, true);
  // The chat's agent in the server has one id for every answer.
  const chat = await world({ isolation: false, last: 2 });
  assert.equal((await chat.call("open_new_tab", NAV, { client: "mcp_1:chat" })).incognito, true);
  await chat.sw.run(`_WS_CONN_MESSAGE_HANDLERS.CLIENT_WORK_OVER({ clientId: "mcp_1:chat" })`);
  chat.state.last = 1;
  await chat.sw.run(`AutoDOMTabGroup.lookAtFront()`);
  assert.equal((await chat.call("open_new_tab", NAV, { client: "mcp_1:chat" })).incognito, undefined);
});

test("isolation off: a scheduled script does not load its page in the user's private tab", async () => {
  const w = await world({ isolation: false, last: 2 });
  const { result } = await w.sw.tool("navigate", NAV, "mcp_1:script:1", { unattended: true, isolation: false });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(w.tabs.get(20).url, "https://secret.test/page");
  assert.deepEqual(w.opened().map((t) => t.windowId), [1]);
});

test("isolation off: a client that was shown a private tab cannot save it", async () => {
  const w = await world({ isolation: false });
  await w.call("list_tabs", { currentWindow: false }, { client: "codex" });
  const r = await w.call("workflow_save", { workflow: { name: "x", steps: [{ action: "navigate", url: "https://secret.test/page" }] } }, { client: "codex" });
  assert.equal(r.code, "INCOGNITO_NOT_SAVED", JSON.stringify(r));
});

test("pin_tab on a private tab that a normal session has already: the note is there", async () => {
  const w = await world();
  await w.call("navigate", NAV);
  await w.call("pin_tab", { tabId: 20 });
  await w.call("navigate", { ...NAV, incognito: false, incognitoReason: "user asked" });
  assert.match((await w.call("pin_tab", { tabId: 20 })).note, /incognito windows/);
  assert.equal((await w.call("open_new_tab", { url: "https://b.test/" })).incognito, true, "and it is true");
});

test("what else is kept of a tab: the activity log, its size, who records it, how to undo a step", async () => {
  const kept = { size: /tabSize.*"clientId"/, recording: /tabRecordingBy.*"tabId"/, undo: /[uU]ndo.*#hidden/, log: /hidden words/ };
  for (const [tab, there] of [[10, true], [20, false]]) {
    const w = await world();
    await w.call("pin_tab", { tabId: tab });
    await w.sw.run(`_setTabRecordingBy({ clientId: "${A}", session: "${A}", tabId: ${tab} })`);
    await w.sw.run(`appendActivityLog("info", "test", "hidden words"); _flushActivityLog();`);
    await w.call("set_viewport", { width: 500, height: 600 });
    await w.sw.run(`workflowEngine.appendCodeUndo("code_a_b", { index: 1, tabId: ${tab}, locator: { css: "#hidden" } }, "${A}")`);
    await settle(1200);
    for (const [name, pattern] of Object.entries(kept)) assert.equal(w.wrote(pattern).length > 0, there, `${name} of tab ${tab}: ${w.wrote(pattern)[0]?.slice(0, 160)}`);
  }
});

test("an open side panel hears of a question about a private page too, and is not drawn anew for what it shows already", async () => {
  const w = await world();
  await w.call("navigate", { ...NAV, ...WHY });
  const told = [];
  w.sw.ctx.chrome.runtime.sendMessage = async (m) => void told.push(m.type);
  await w.sw.run(`_onWsConn_APPROVAL_REQUEST(${JSON.stringify({ confirmId: 5, clientId: "mcp_1", session: A, tool: "navigate", domain: "hidden.test", params: "{}", expiresAt: Date.now() + 60000 })})`);
  assert.deepEqual(told.filter((t) => t === "APPROVALS_CHANGED").length, 1);
  await w.sw.run(`_approvals.keep()`);
  assert.deepEqual(told.filter((t) => t === "APPROVALS_CHANGED").length, 1, "only stored");
  await w.sw.run(`_approvals.dropClient("mcp_1")`);
  assert.deepEqual(told.filter((t) => t === "APPROVALS_CHANGED").length, 2);
});

test("a question that is withdrawn right after it was asked again does not come back", async () => {
  const w = await world();
  await w.call("navigate", NAV);
  const request = { confirmId: 5, clientId: "mcp_1", session: A, tool: "click", domain: "a.test", shown: { site: "a.test", tabId: 10 }, params: "{}", expiresAt: Date.now() + 60000 };
  w.sw.run(`void _onWsConn_APPROVAL_REQUEST(${JSON.stringify(request)}); void _approvals.remove({ clientId: "mcp_1", confirmId: 5 });`);
  await settle(50);
  assert.equal(await w.sw.run(`_approvals.count()`), 0);
});

test("the report of a workflow run in incognito says that it is not kept; that of a normal one does not", async () => {
  const workflow = { name: "x", steps: [{ action: "navigate", url: "https://a.test/" }] };
  for (const [how, saved] of [[{}, undefined], [WHY, false]]) {
    const w = await world();
    await w.call("navigate", { ...NAV, ...how });
    const { runId } = await w.call("workflow_run", { workflow, wait: false });
    let run;
    for (let i = 0; i < 80 && !["passed", "failed"].includes(run?.status ?? run?.run?.status); i++, await settle(100)) run = await w.call("run_get", { runId });
    // "passed" comes first; whether the run may be kept is decided after it, and then it is written.
    await settle();
    run = await w.call("run_get", { runId });
    assert.equal((run.run ?? run).status, "passed");
    assert.equal((run.run ?? run).saved, saved, JSON.stringify(run).slice(0, 400));
    assert.equal(w.wrote(new RegExp(`workflowRuns .*${runId}`)).length > 0, saved === undefined);
  }
});

test("isolation off: a scheduled script that asks for incognito gets a tab of its own, not the user's private one", async () => {
  const w = await world({ isolation: false, last: 2 });
  const go = async (url) => (await w.sw.tool("navigate", { url, waitUntil: "none", ...WHY }, "mcp_1:script:1", { unattended: true, isolation: false })).result;
  assert.equal((await go("https://a.test/")).incognito, true);
  assert.equal(w.tabs.get(20).url, "https://secret.test/page");
  assert.deepEqual(w.opened().map((t) => t.windowId), [2]);
  await go("https://b.test/");
  assert.equal(w.opened().length, 1, "and goes on in it");
});

test("isolation off: who was shown a private tab is known after a restart too, until that client finishes", async () => {
  const w = await world({ isolation: false });
  await w.call("list_tabs", { currentWindow: false }, { client: "codex" });
  await settle(50);
  const kept = w.state.stored["local __autodom_sessions"];
  assert.deepEqual(kept.readers, ["codex"]);
  const again = await world({ isolation: false, local: { __autodom_sessions: kept } });
  const save = () => again.call("workflow_save", { workflow: { name: "x", steps: [{ action: "navigate", url: "https://secret.test/page" }] } }, { client: "codex" });
  assert.equal((await save()).code, "INCOGNITO_NOT_SAVED");
  await again.sw.run(`AutoDOMTabGroup.release("codex", "finish_session")`);
  await settle(50);
  assert.deepEqual(again.state.stored["local __autodom_sessions"].readers, []);
});

test("the chat's next answer in its incognito tab says why, and without such a tab the chat is no private client any more", async () => {
  const w = await world();
  const chat = { client: "mcp_1:chat" };
  const first = await w.call("navigate", { ...NAV, ...WHY }, chat);
  assert.equal(first.incognitoReason, "user asked");
  await w.sw.run(`_WS_CONN_MESSAGE_HANDLERS.CLIENT_WORK_OVER({ clientId: "mcp_1:chat" })`);
  const next = await w.call("navigate", { url: "https://b.test/", waitUntil: "none" }, chat);
  assert.deepEqual([next.incognito, next.incognitoReason], [true, "this chat's tab is an incognito one"]);
  const closed = await w.call("close_tab", { tabId: first.tabId }, chat);
  assert.equal(closed.success, true, JSON.stringify(closed));
  w.sw.ctx.chrome.tabs.onRemoved.fire(first.tabId, { windowId: 2 });
  await settle(30);
  await w.sw.run(`_WS_CONN_MESSAGE_HANDLERS.CLIENT_WORK_OVER({ clientId: "mcp_1:chat" })`);
  assert.equal(w.sw.run(`AutoDOMTabGroup.isPrivateSession("mcp_1:chat")`), false);
});

test("a recorded workflow that is not kept says so, also without save", async () => {
  const w = await world();
  await w.call("navigate", NAV);
  await w.call("workflow_record_start");
  await w.call("list_tabs", { all: true });
  await w.sw.run(`(async () => { const g = await chrome.tabs.get(20); void g; })()`);
  const r = await w.call("workflow_record_stop", { name: "Secret page" });
  assert.match(r.note ?? "", /INCOGNITO_NOT_SAVED/, JSON.stringify(r).slice(0, 300));
});

test("a question without a page that is answered while its page is looked up does not appear", async () => {
  const w = await world();
  await w.call("navigate", NAV);
  w.sw.run(`_approvalPage = () => new Promise((r) => (globalThis.__page = () => r({ page: { site: "a.test", tabId: 10 } })))`);
  const request = { confirmId: 5, clientId: "mcp_1", session: A, tool: "click", params: "{}", expiresAt: Date.now() + 60000 };
  w.sw.run(`void _onWsConn_APPROVAL_REQUEST(${JSON.stringify(request)}); void _WS_CONN_MESSAGE_HANDLERS.APPROVAL_DONE({ clientId: "mcp_1", confirmId: 5 });`);
  await settle(30);
  w.sw.run(`__page()`);
  await settle(30);
  assert.equal(await w.sw.run(`_approvals.count()`), 0);
  // Asked once more later, it is there.
  w.sw.run(`void _onWsConn_APPROVAL_REQUEST(${JSON.stringify(request)})`);
  await settle(30);
  w.sw.run(`__page()`);
  await settle(30);
  assert.equal(await w.sw.run(`_approvals.count()`), 1);
});

test("how to undo the steps of a workflow is stored for a normal tab only", async () => {
  for (const [how, stored] of [[{}, true], [WHY, false]]) {
    const w = await world();
    await w.call("navigate", { ...NAV, ...how });
    const { executeScript } = w.sw.ctx.chrome.scripting;
    w.sw.ctx.chrome.scripting.executeScript = async (spec) => (/[dD]igest/.test(spec.func?.name) ? [{ frameId: 0, result: { url: w.tabs.get(spec.target.tabId).url, title: "", hash: 1, count: 1, elements: 1, text: "", dialogs: [], toasts: [], errors: [] } }] : executeScript(spec));
    const { runId } = await w.call("workflow_run", { workflow: { name: "x", steps: [{ action: "navigate", url: "https://b.test/" }] }, wait: false });
    for (let i = 0; i < 60; i++, await settle(100)) if (["passed", "failed"].includes((await w.call("run_get", { runId })).status)) break;
    await settle(300);
    assert.equal(w.wrote(/autodom\.runUndo/).length > 0, stored, JSON.stringify(await w.call("run_get", { runId })).slice(0, 500));
  }
});
