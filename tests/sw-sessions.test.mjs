// Sessions side by side in the real service worker: the order of their calls,
// which tabs and windows a call may name, what lists show of the others, and
// the one queue for bringing a tab forward. The browser is a small fake with
// several windows; bridge frames go in, TOOL_RESULT frames come out.
import { test } from "node:test";
import assert from "node:assert/strict";
import { event, loadSw, panelSender, plain } from "./helpers/sw-harness.mjs";
import { sessionTag } from "../server/sessions.js";

const A = "ses_aaaaaaaaaaaaaaaa";
const B = "ses_bbbbbbbbbbbbbbbb";
const LATER = { session: { start: false } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const inUse = (tabId) => ({ error: `TAB_IN_USE: tab ${tabId} is in use by another AutoDOM session.`, code: "TAB_IN_USE", stop: true });
const thatInUse = { error: "TAB_IN_USE: that tab is in use by another AutoDOM session.", code: "TAB_IN_USE", stop: true };
const usersTab = (tabId) => ({
  error: `TAB_IN_USE: tab ${tabId} is the user's. If the user asked for it, take it with pin_tab {tabId:${tabId}} first.`,
  code: "TAB_IN_USE",
  stop: true,
});

// Tab 1 is the user's, in front; window 2 is a popup of the user's.
function browser() {
  const tabs = new Map();
  const windows = new Map([[1, "normal"], [2, "popup"]]);
  const activated = []; // every tabs.update({ active: true }), in order
  let nextId = 100;
  let nextWindow = 10;
  let chrome;
  const add = (props) => {
    const windowId = props.windowId ?? 1;
    const tab = {
      id: props.id ?? nextId++,
      windowId,
      index: [...tabs.values()].filter((t) => t.windowId === windowId).length,
      active: props.active === true,
      url: props.url || "about:blank",
      title: props.title ?? `title of ${props.url || "about:blank"}`,
      status: "complete",
      openerTabId: props.openerTabId,
    };
    tabs.set(tab.id, tab);
    chrome?.tabs.onCreated.fire({ ...tab });
    // Whose page opened it, right after; null for one the user opened with the new-tab button.
    const source = props.source === undefined ? props.openerTabId : props.source;
    if (source != null) chrome?.webNavigation.onCreatedNavigationTarget.fire({ sourceTabId: source, tabId: tab.id, url: tab.url });
    return { ...tab };
  };
  const windowOf = (id) => {
    if (!windows.has(id)) throw new Error(`No window with id: ${id}.`);
    return { id, type: windows.get(id), state: "normal", tabs: [...tabs.values()].filter((t) => t.windowId === id).map((t) => ({ ...t })) };
  };
  add({ id: 1, url: "https://user.test/", active: true });
  add({ id: 2, url: "https://user-popup.test/", windowId: 2, active: true });
  return {
    tabs,
    activated,
    active: () => [...tabs.values()].find((t) => t.windowId === 1 && t.active)?.id,
    addTab: add,
    // A page opens a window of its own. Firefox names the opener only in
    // webNavigation when the new tab is in another window.
    openPopup(url, openerTabId, { likeFirefox = false } = {}) {
      const id = nextWindow++;
      windows.set(id, "popup");
      chrome.windows.onCreated.fire({ id, type: "popup" });
      const tab = add({ url, windowId: id, active: true, openerTabId: likeFirefox ? undefined : openerTabId, source: openerTabId });
      return tab;
    },
    setup(c) {
      chrome = c;
      c.webNavigation = { onCommitted: event(), onCompleted: event(), onCreatedNavigationTarget: event() };
      Object.assign(c.tabs, {
        async get(id) {
          if (!tabs.has(id)) throw new Error(`No tab with id: ${id}.`);
          return { ...tabs.get(id) };
        },
        async query(q = {}) {
          return [...tabs.values()]
            .filter((t) => (q.active == null || t.active === q.active) && (q.windowId == null || t.windowId === q.windowId) && (!q.currentWindow || t.windowId === 1))
            .map((t) => ({ ...t }));
        },
        async create(props) {
          return add(props);
        },
        async update(id, props) {
          const tab = tabs.get(id);
          if (!tab) throw new Error(`No tab with id: ${id}.`);
          if (props.url) tab.url = props.url;
          if (props.active) {
            for (const t of tabs.values()) if (t.windowId === tab.windowId) t.active = t === tab;
            activated.push(id);
          }
          return { ...tab };
        },
        async remove(id) {
          if (!tabs.delete(id)) throw new Error(`No tab with id: ${id}.`);
          c.tabs.onRemoved.fire(id, {});
        },
      });
      c.windows = {
        onCreated: event(),
        onRemoved: event(),
        get: async (id) => windowOf(id),
        getAll: async () => [...windows.keys()].map(windowOf),
        getLastFocused: async () => windowOf(1),
        update: async (id) => windowOf(id),
        async remove(id) {
          for (const t of windowOf(id).tabs) await c.tabs.remove(t.id);
          windows.delete(id);
        },
      };
    },
  };
}

// A worker with sessions A and B, each on a page of its own.
async function world(options = {}) {
  const b = browser();
  const sw = loadSw({ noTabGroups: true, ...options, setup: (c, ctx) => (b.setup(c), options.setup?.(c, ctx)) });
  await sleep(20);
  const call = async (id, tool, params = {}) => plain((await sw.tool(tool, params, id, LATER)).result);
  const open = async (id, url, fields = LATER) => {
    const { result } = await sw.tool("open_new_tab", { url }, id, fields);
    assert.equal(result.error, undefined, JSON.stringify(result));
    return result.tabId;
  };
  const start = { session: { start: true } };
  const a = await open(A, "https://a.test/", start);
  const bTab = await open(B, "https://b.test/secret", start);
  // Replaces a tool by one that reports when it runs; `ms` by the call's params.
  const log = [];
  const stub = (tool) => {
    sw.ctx.__stub = async (params, ctx) => {
      const name = params.name ?? tool;
      log.push(`${name}>`);
      await sleep(params.ms ?? 0);
      log.push(`<${name}`);
      return { ran: name, tabId: ctx.tabId };
    };
    sw.run(`TOOL_HANDLERS.set(${JSON.stringify(tool)}, __stub)`);
  };
  return { ...b, sw, call, open, a, b: bTab, log, stub };
}

// ── the order of calls ──────────────────────────────────────────────────

test("calls of one session run in order, also on two tabs; two sessions overlap", async () => {
  const w = await world();
  w.stub("extract_text");
  const second = await w.open(A, "https://a.test/2");
  const [slow, , fast, other] = await Promise.all([
    w.call(A, "extract_text", { name: "slow", ms: 150 }),
    w.call(A, "pin_tab", { tabId: w.a }),
    w.call(A, "extract_text", { name: "fast" }),
    w.call(B, "extract_text", { name: "other" }),
  ]);
  assert.deepEqual([slow.tabId, fast.tabId, other.tabId], [second, w.a, w.b]);
  assert.deepEqual(w.log, ["slow>", "other>", "<other", "<slow", "fast>", "<fast"]);
});

test("the first calls of a session, sent together, run in the order they came", async () => {
  const w = await world();
  const C = "ses_cccccccccccccccc";
  const first = (tool, params) => w.sw.tool(tool, params, C, { session: { start: true } }).then((r) => plain(r.result));
  const opened = await Promise.all([1, 2, 3].map((n) => first("open_new_tab", { url: `https://c.test/${n}` })));
  assert.deepEqual(opened.map((r) => w.tabs.get(r.tabId).url), [1, 2, 3].map((n) => `https://c.test/${n}`));
  assert.deepEqual(opened.map((r) => r.tabId), opened.map((r) => r.tabId).sort((x, y) => x - y), "opened in that order");

  const D = "ses_dddddddddddddddd";
  const fresh = (tool, params) => w.sw.tool(tool, params, D, { session: { start: true } }).then((r) => plain(r.result));
  const [tab, pinned] = await Promise.all([fresh("open_new_tab", { url: "https://d.test/" }), fresh("pin_tab", {})]);
  assert.equal(pinned.tabId, tab.tabId, JSON.stringify(pinned));
});

test("pin_tab queued behind finish_session is told the session is over", async () => {
  const w = await world();
  const [finished, pinned, named] = await Promise.all([w.call(A, "finish_session"), w.call(A, "pin_tab"), w.call(A, "pin_tab", { tabId: 1 })]);
  assert.equal(finished.finished, true);
  assert.deepEqual([pinned.code, named.code], ["SESSION_UNKNOWN", "SESSION_UNKNOWN"], JSON.stringify([pinned, named]));
});

test("a client without a session lets its next call in early, as before", async () => {
  const w = await world();
  w.stub("extract_text");
  const old = async (tool, params) => plain((await w.sw.tool(tool, params, "mcp_1")).result);
  const first = (await old("open_new_tab", { url: "https://old.test/" })).tabId;
  await old("open_new_tab", { url: "https://old.test/2" });
  await Promise.all([
    old("extract_text", { name: "slow", ms: 150 }),
    old("pin_tab", { tabId: first }),
    old("extract_text", { name: "fast" }),
  ]);
  assert.deepEqual(w.log, ["slow>", "fast>", "<fast", "<slow"]);
});

test("handle_dialog, run_cancel and get_pinned_tab do not wait for the session's running call", async () => {
  const w = await world();
  w.stub("click");
  w.sw.run("TOOL_HANDLERS.set('handle_dialog', async (_p, ctx) => ({ answered: ctx.tabId }))");
  w.sw.run("TOOL_HANDLERS.set('browser_handle_dialog', TOOL_HANDLERS.get('handle_dialog'))");
  const stuck = w.call(A, "click", { name: "stuck", ms: 400 });
  const queued = w.call(A, "click", { name: "queued" });
  await sleep(30);
  assert.deepEqual(await w.call(A, "handle_dialog"), { answered: w.a });
  assert.deepEqual(await w.call(A, "browser_handle_dialog"), { answered: w.a });
  assert.equal((await w.call(A, "run_cancel")).ok, false);
  assert.equal((await w.call(A, "get_pinned_tab")).tabId, w.a);
  assert.equal((await w.call(A, "list_tabs")).count, 1);
  assert.equal((await w.call(A, "__diagnostics")).callingClientId, A);
  assert.deepEqual(w.log, ["stuck>"], "the click is still running and the next one still waits");
  await Promise.all([stuck, queued]);
  assert.deepEqual(w.log, ["stuck>", "<stuck", "queued>", "<queued"]);
});

test("handle_dialog before there is a tab, and while a call is moving to a new one", async () => {
  const w = await world();
  w.sw.run("TOOL_HANDLERS.set('handle_dialog', async (_p, ctx) => ({ answered: (await getActiveTab(ctx)).id }))");
  const first = plain((await w.sw.tool("handle_dialog", {}, "ses_cccccccccccccccc", { session: { start: true } })).result);
  assert.match(first.error, /^NO_AUTODOM_TAB/);

  const create = w.sw.chrome.tabs.create;
  w.sw.chrome.tabs.create = async (props) => (await sleep(100), create(props));
  const opening = w.call(A, "open_new_tab", { url: "https://a.test/2" });
  await sleep(30);
  assert.deepEqual(await w.call(A, "handle_dialog"), { answered: w.a }, "the page that was there");
  const { tabId } = await opening;
  assert.deepEqual(await w.call(A, "handle_dialog"), { answered: tabId });
});

// ── tabs and windows a call names ───────────────────────────────────────

test("a tabId of another session is TAB_IN_USE, whatever the tool", async () => {
  const w = await world();
  const tools = ["close_tab", "switch_tab", "pin_tab", "__pin_tab", "workflow_run", "workflow_record_start", "har_start", "har_stop", "run_undo", "take_snapshot"];
  for (const tool of tools) {
    if (!tool.endsWith("pin_tab")) w.stub(tool);
    assert.deepEqual(await w.call(A, tool, { tabId: w.b, force: true }), inUse(w.b), tool);
  }
  w.stub("handle_dialog");
  assert.deepEqual(await w.call(A, "handle_dialog", { tabId: w.b }), inUse(w.b), "also for what does not queue");
  assert.deepEqual(w.log, [], "no tool ran");
  assert.equal(w.tabs.get(w.b).url, "https://b.test/secret");
  assert.equal((await w.call(A, "get_pinned_tab")).tabId, w.a);
});

test("browser_tabs is held to the same, by id and by position", async () => {
  const w = await world();
  const listIndex = [...w.tabs.keys()].indexOf(w.b);
  const { index, windowId } = w.tabs.get(w.b);
  for (const action of ["select", "close"]) {
    for (const where of [{ tabId: w.b }, { listIndex }, { index, windowId }, { index, currentWindow: true }]) {
      // An id the caller did not give is not told.
      assert.deepEqual(await w.call(A, "browser_tabs", { action, ...where }), where.tabId ? inUse(w.b) : thatInUse, JSON.stringify({ action, ...where }));
    }
  }
  assert.ok(w.tabs.has(w.b));
  const own = await w.call(A, "browser_tabs", { action: "select", index: w.tabs.get(w.a).index, windowId });
  assert.equal(own.tabId, w.a, JSON.stringify(own));
});

test("a batch with a step on another session's tab runs nothing", async () => {
  const w = await world();
  w.stub("click");
  for (const [step, refused] of [
    [{ tool: "close_tab", args: { tabId: w.b } }, inUse(w.b)],
    [{ name: "switch_tab", params: { tabId: w.b } }, inUse(w.b)],
    [{ tool: "switch_tab", args: { tabId: 1 } }, usersTab(1)],
  ]) {
    const r = await w.call(A, "batch_actions", { stopOnError: false, actions: [{ tool: "click", args: {} }, step] });
    assert.deepEqual(r, { ...refused, step: 1 });
  }
  assert.deepEqual(w.log, []);
  assert.ok(w.tabs.has(w.b));
});

test("a window of another session or of the user is TAB_IN_USE for switch_to_popup and close_popup", async () => {
  const w = await world();
  const theirs = w.openPopup("https://b.test/popup-secret", w.b);
  for (const tool of ["switch_to_popup", "close_popup"]) {
    const other = await w.call(A, tool, { windowId: theirs.windowId });
    assert.deepEqual(other, { error: `TAB_IN_USE: window ${theirs.windowId} is in use by another AutoDOM session.`, code: "TAB_IN_USE", stop: true });
    for (const windowId of [1, 2]) {
      const user = await w.call(A, tool, { windowId });
      assert.equal(user.code, "TAB_IN_USE");
      assert.doesNotMatch(user.error, /secret|user\.test|ses_/);
    }
  }
  assert.match((await w.call(A, "close_popup", { windowId: 2 })).error, /^TAB_IN_USE: window 2 is the user's\..*pin_tab/);
  assert.ok(w.tabs.has(theirs.id) && w.tabs.has(2));

  const mine = w.openPopup("https://a.test/popup", w.a);
  const switched = await w.call(A, "switch_to_popup", { windowId: mine.windowId });
  assert.equal(switched.activeTab.id, mine.id, JSON.stringify(switched));
  assert.equal((await w.call(A, "get_pinned_tab")).tabId, mine.id);
  assert.equal((await w.call(A, "close_popup", { windowId: mine.windowId })).success, true);
});

test("switch_tab on a user's tab is refused and names pin_tab, which takes it", async () => {
  const w = await world();
  for (const tool of ["switch_tab", "close_tab", "workflow_run"]) {
    assert.deepEqual(await w.call(A, tool, { tabId: 1 }), usersTab(1), tool);
  }
  assert.equal((await w.call(A, "pin_tab", { tabId: 1 })).adopted, true);
  assert.equal((await w.call(A, "switch_tab", { tabId: w.a })).success, true);
  assert.equal((await w.call(A, "switch_tab", { tabId: 1 })).success, true, "its own now");
  assert.deepEqual(await w.call(B, "pin_tab", { tabId: 1 }), inUse(1));
});

test("what does not exist gets the tool's own answer", async () => {
  const w = await world();
  assert.match((await w.call(A, "pin_tab", { tabId: 999 })).error, /tabId 999 not found/);
  assert.match((await w.call(A, "switch_tab", { tabId: 999 })).error, /^No tab with id: 999/);
  assert.match((await w.call(A, "close_tab", { tabId: 999 })).error, /^Tab 999 is not in the AutoDOM group/);
  assert.match((await w.call(A, "close_popup", { windowId: 999 })).error, /^Failed to close window: No window with id: 999/);
});

test("a client that never started a session is another session to one, and the reverse", async () => {
  const w = await world();
  const old = async (tool, params) => plain((await w.sw.tool(tool, params, "mcp_1")).result);
  const { tabId } = await old("open_new_tab", { url: "https://old.test/" });
  assert.deepEqual(await w.call(A, "pin_tab", { tabId }), inUse(tabId));
  assert.deepEqual(await old("switch_tab", { tabId: w.a }), inUse(w.a));
  assert.deepEqual(await old("switch_tab", { tabId: 1 }), usersTab(1));
});

test("a session that ended while the call waited is told so, not that its tab is taken", async () => {
  const w = await world();
  const [, late] = await Promise.all([w.call(A, "finish_session"), w.call(A, "switch_tab", { tabId: w.a })]);
  assert.equal(late.code, "SESSION_UNKNOWN", JSON.stringify(late));
});

test("a tab lost while the call waited for its turn on it is not used", async () => {
  const w = await world();
  const letGo = await w.sw.run(`_ToolLanes.acquire({ keys: ["tab:${w.a}"] })`);
  const switching = w.call(A, "switch_tab", { tabId: w.a });
  await sleep(30);
  await w.sw.run(`AutoDOMTabGroup.disown(${JSON.stringify(A)}, ${w.a})`);
  letGo();
  assert.deepEqual(await switching, usersTab(w.a));
});

test("a held sensitive action confirmed later does not run on a tab the session has given back", async () => {
  const w = await world();
  w.stub("click");
  const confirm = (confirmId) => new Promise((done) => {
    w.sw.run(`pendingSubmitConfirmations.set(${confirmId}, { tool: "click", params: {}, ctx: { clientId: ${JSON.stringify(A)}, isolated: true, tabId: ${w.a} } })`);
    for (const fn of w.sw.chrome.runtime.onMessage.listeners) fn({ type: "CONFIRM_SUBMIT_ACTION", confirmId }, panelSender(w.sw.chrome), done);
  });
  assert.equal((await confirm(1)).confirmed, true);
  await w.sw.run(`AutoDOMTabGroup.disown(${JSON.stringify(A)}, ${w.a})`);
  assert.equal((await confirm(2)).error, usersTab(w.a).error);
  assert.deepEqual(w.log, ["click>", "<click"]);
});

// ── actions that wait for the user's approval ───────────────────────────

const REQUEST = { type: "APPROVAL_REQUEST", clientId: "mcp_1", tool: "set_storage", tier: "destructive", domain: null, client: "An agent", params: "{}" };
async function approvals(options) {
  const w = await world(options);
  let n = 4000000000;
  const receive = async (frame) => {
    w.sw.ctx.__msg = JSON.parse(JSON.stringify(frame));
    await w.sw.run("_WS_CONN_MESSAGE_HANDLERS[__msg.type](__msg)");
    await sleep(20);
  };
  const ask = async (session, more = {}) => {
    const request = { ...REQUEST, session, confirmId: ++n, expiresAt: Date.now() + 60000, ...more };
    await receive(request);
    return request.confirmId;
  };
  const message = (msg, sender = panelSender(w.sw.chrome)) =>
    new Promise((done) => {
      for (const fn of w.sw.chrome.runtime.onMessage.listeners) fn(msg, sender, (r) => done(plain(r)));
    });
  const waiting = async () => (await message({ type: "APPROVALS_LIST" })).approvals;
  return { ...w, receive, askUser: ask, message, waiting };
}

test("an approval names the site of the session that asks, and never the page the user looks at", async () => {
  const w = await approvals();
  assert.equal(w.active(), 1, "the user looks at user.test");
  await w.askUser(A);
  await w.askUser(B);
  await w.askUser("ses_cccccccccccccccc"); // held before its first call reached the browser
  await w.askUser(undefined); // a server from before sessions
  await w.call(A, "close_tab", { tabId: w.a });
  await w.askUser(A);
  const seen = await w.waiting();
  assert.deepEqual(seen.map((r) => r.domain ?? null), ["a.test", "b.test", null, null, null]);
  assert.deepEqual(seen.map((r) => r.noPage === true), [false, false, true, true, true]);
  assert.ok(!JSON.stringify(seen).includes("user.test"));
  await w.askUser(B, { tool: "navigate", target: { url: "https://named.test/" }, domain: "named.test" });
  assert.equal((await w.waiting()).at(-1).domain, "named.test", "a call that names its site is shown with that");
});

test("two sessions wait at once; what one's answer or end removes is its own", async () => {
  const w = await approvals();
  const [a1, a2, b1] = [await w.askUser(A), await w.askUser(A), await w.askUser(B)];
  const ids = async () => (await w.waiting()).map((r) => r.confirmId);
  assert.deepEqual(await ids(), [a1, a2, b1]);
  assert.equal((await w.message({ type: "APPROVAL_DECIDE", clientId: "mcp_1", confirmId: a1, approved: true })).ok, true);
  assert.deepEqual(await ids(), [a2, b1]);
  await w.call(A, "finish_session");
  await sleep(20);
  assert.deepEqual(await ids(), [b1]);
  await w.askUser(A);
  assert.deepEqual(await ids(), [b1], "nor is one that is over asked for again");
  await w.receive({ type: "CLIENT_GONE", clientId: "mcp_1", sessions: [B] });
  assert.deepEqual(await ids(), [], "its server is gone, and with it the held calls");
});

const sent = (w, confirmId) => w.sw.ws.sent.find((m) => m.type === "APPROVAL_DECISION" && m.confirmId === confirmId);
const confirmed = async (w, session, tool, approvedFor, params = {}, more = {}) =>
  plain((await w.sw.tool(tool, params, session, { ...LATER, confirmed: true, asked: true, approvedFor, ...more })).result);

test("an approved action runs only on the page the user was asked about; on another one they are asked again", async () => {
  const w = await approvals();
  w.stub("click");
  const confirmId = await w.askUser(B, { tool: "click" });
  await w.message({ type: "APPROVAL_DECIDE", clientId: "mcp_1", confirmId, approved: true });
  const { shown } = sent(w, confirmId);
  assert.deepEqual(shown, { site: "b.test", tabId: w.b });
  assert.equal((await confirmed(w, B, "click", shown)).ran, "click");
  // Another site, another tab of the same site, and a page where the user was told of none.
  const other = await w.open(B, "https://b.test/other");
  const again = await confirmed(w, B, "click", shown);
  assert.deepEqual([again.approvalRequired, again.pageChanged, again.domain, again.shown.tabId], [true, true, "b.test", other], JSON.stringify(again));
  await w.call(B, "open_new_tab", { url: "https://bank.test/" });
  assert.match((await confirmed(w, B, "click", shown)).message, /b\.test.*bank\.test/);
  assert.equal((await confirmed(w, B, "click", { site: "", tabId: null })).pageChanged, true);
  assert.deepEqual(w.log, ["click>", "<click"], "it ran once");
});

test("cookie values approved on one site are not given on another, nor is that remembered", async () => {
  const w = await approvals();
  w.stub("get_cookies");
  const values = { values: true };
  const held = await w.call(A, "get_cookies", values);
  assert.deepEqual([held.approvalRequired, held.domain, held.shown], [true, "a.test", { site: "a.test", tabId: w.a }], JSON.stringify(held));
  await w.call(A, "open_new_tab", { url: "https://bank.test/" });
  const moved = await confirmed(w, A, "get_cookies", held.shown, values);
  assert.equal(moved.pageChanged, true);
  assert.equal((await w.call(A, "get_cookies", values)).approvalRequired, true, "no approval is kept for bank.test");
  assert.deepEqual(w.log, []);
  assert.equal((await confirmed(w, A, "get_cookies", moved.shown, values)).ran, "get_cookies");
});

test("an approved action never reaches a page the user opened, and an answer is to what was on screen", async () => {
  const w = await approvals();
  w.stub("click");
  await w.call(A, "get_page_info");
  const waits = await w.askUser(A, { tool: "click" });
  const shown = { site: "a.test", tabId: w.a };
  userOpens(w, w.a);
  await sleep(150);
  const click = await confirmed(w, A, "click", shown);
  assert.deepEqual([click.code, click.theirs], ["TAB_NAVIGATED", true], JSON.stringify(click));
  assert.ok((await confirmed(w, A, "click", shown)).error, "it has no tab then");
  assert.deepEqual(w.log, []);
  await confirmed(w, A, "navigate", null, { url: "https://a.test/next", waitUntil: "none" });
  assert.equal(w.tabs.get(w.a).url, "https://user.test/mine", "an approved navigate leaves it alone, too");

  await w.receive({ ...REQUEST, session: A, confirmId: waits, tool: "click", expiresAt: Date.now() + 60000 });
  const late = await w.message({ type: "APPROVAL_DECIDE", clientId: "mcp_1", confirmId: waits, approved: true, shown });
  assert.equal(late.ok, false);
  assert.match(late.error, /changed/);
  assert.equal(sent(w, waits), undefined);
});

test("an approved call whose page the user leaves while it runs is answered, not asked again; a take-over holds it off", async () => {
  const w = await approvals();
  w.stub("execute_code");
  await w.call(A, "get_page_info");
  const shown = { site: "a.test", tabId: w.a };
  await w.sw.run("_setTakeover")(w.a, true);
  await w.askUser(A, { tool: "execute_code" });
  assert.equal((await w.waiting())[0].domain, "a.test", "it is the session's tab still");
  assert.equal((await confirmed(w, A, "execute_code", shown)).takeover, true);
  await w.sw.run("_setTakeover")(w.a, false);
  assert.deepEqual(w.log, []);

  const running = confirmed(w, A, "execute_code", shown, { ms: 3000 });
  await sleep(50);
  const at = Date.now();
  userOpens(w, w.a);
  const r = await running;
  assert.ok(Date.now() - at < 2000, "at once");
  assert.deepEqual([r.code, r.theirs, r.pageChanged], ["TAB_NAVIGATED", true, undefined], JSON.stringify(r));
});

test("an approval for a tab the call names is shown with that tab's page", async () => {
  const w = await approvals();
  const second = await w.open(A, "https://second.test/");
  await w.askUser(A, { tool: "close_tab", target: { tabId: w.a } });
  await w.askUser(A, { tool: "click", domain: "a.test", shown: { site: "a.test", tabId: w.a } }); // held when it worked there
  assert.deepEqual((await w.waiting()).map((r) => [r.domain, r.shown.tabId]), [["a.test", w.a], ["a.test", w.a]], "the question stays the one of the hold");
  const run = (site, tabId) => confirmed(w, A, "close_tab", { site, tabId }, { tabId: w.a });
  assert.equal((await run("second.test", second)).pageChanged, true);
  assert.equal(w.tabs.has(w.a), true);
  assert.equal((await run("a.test", w.a)).error, undefined);
  assert.deepEqual([w.tabs.has(w.a), w.tabs.has(second)], [false, true]);
});

test("what the server may learn of a tab before a call is held: nothing when the call may not use it", async () => {
  const w = await approvals();
  const ask = async (tool, params, session = A) => w.call(session, "__approval_page", { tool, params });
  assert.deepEqual(await ask("close_tab", { tabId: w.b }), { refused: inUse(w.b) });
  assert.deepEqual(await ask("close_tab", { tabId: 1 }), { refused: usersTab(1) });
  const position = [...w.tabs.keys()].indexOf(w.b);
  assert.deepEqual(await ask("browser_tabs", { action: "close", listIndex: position }), { refused: thatInUse });
  for (const r of [await ask("close_popup", { windowId: 2 }), await ask("close_tab", { tabId: w.b })]) assert.ok(r.refused && !/b\.test|user-popup\.test/.test(JSON.stringify(r)), JSON.stringify(r));
  assert.deepEqual((await ask("close_tab", { tabId: w.a })).page, { site: "a.test", tabId: w.a });
});

test("a question names the tab that is acted on, when the call says so in another way than by its id", async () => {
  const w = await approvals();
  const page = async (tool, params) => (await w.call(A, "__approval_page", { tool, params })).page;
  const popup = w.openPopup("https://popup.test/", w.a);
  await sleep(20);
  const { windowId } = w.tabs.get(popup.id);
  assert.deepEqual(await page("close_popup", { windowId }), { site: "popup.test", tabId: popup.id });
  const position = [...w.tabs.keys()].indexOf(popup.id);
  assert.deepEqual(await page("browser_tabs", { action: "close", listIndex: position }), { site: "popup.test", tabId: popup.id });
  assert.equal((await page("browser_tabs", { action: "close" })).tabId, w.a, "without one its own");
  assert.equal(await page("browser_tabs", { action: "list" }), null);

  const other = await w.open(A, "https://second.test/");
  w.sw.run("workflowEngine").undoTabs = async (runId, ctx) => (assert.deepEqual([ctx.clientId, ctx.session], [A, true]), runId === "code_aaa_aaa" ? [w.a] : [w.a, other]);
  assert.deepEqual(await page("run_undo", { runId: "code_aaa_aaa" }), { site: "a.test", tabId: w.a });
  assert.equal(await page("run_undo", { runId: "code_bbb_bbb" }), null, "several tabs: none is named");
  await w.sw.run("AutoDOMTabGroup").disown(A, w.a); // the user's by now
  w.tabs.get(w.a).url = "https://user.test/mine";
  await w.call(A, "switch_tab", { tabId: other });
  const r = await w.call(A, "__approval_page", { tool: "run_undo", params: { runId: "code_aaa_aaa" } });
  assert.ok(!JSON.stringify(r).includes("user.test"), JSON.stringify(r));
});

test("a page without a host is named by its kind, and is not the same as no page", async () => {
  const w = await approvals();
  const site = async (url) => ((w.tabs.get(w.a).url = url), (await w.call(A, "__approval_page", { tool: "click", params: {} })).page.site);
  assert.equal(await site("file:///home/u/report.html?x=1"), "file:///home/u/report.html");
  assert.equal(await site("data:text/html,hi"), "data:");
  assert.equal(await site("about:blank"), "");
  w.stub("click");
  w.tabs.get(w.a).url = "file:///home/u/two.html";
  assert.equal((await confirmed(w, A, "click", { site: "file:///home/u/one.html", tabId: w.a })).pageChanged, true);
});

test("the empty tab made for an approved call is no other page than none", async () => {
  const w = await approvals();
  const C = "ses_cccccccccccccccc";
  const r = plain((await w.sw.tool("batch_actions", { actions: [{ tool: "navigate", params: { url: "https://c.test/", waitUntil: "none" } }] }, C, { session: { start: true }, confirmed: true, asked: true, approvedFor: { site: "", tabId: null } })).result);
  assert.equal(r.pageChanged, undefined, JSON.stringify(r).slice(0, 300));
  assert.equal(r.autoCreatedTab, true, JSON.stringify(r).slice(0, 300));
});

test("a session opens websites only, in its tab, in a new one, and where the user took the old one", async () => {
  const w = await approvals();
  const bad = ["javascript:alert(1)", "data:text/html,x", "chrome://settings/", "file:///etc/hosts"];
  const refusals = async (from) => {
    for (const url of bad) {
      for (const [tool, params] of [
        ["navigate", { url }],
        ["open_new_tab", { url }],
        ["batch_actions", { actions: [{ tool: "navigate", params: { url } }] }],
        ["workflow_run", { workflow: { name: "x", steps: [{ action: "navigate", url }] } }],
        ["workflow_run", { workflow: { name: "x", steps: [{ action: "navigate", url }] }, newTab: true }],
      ]) assert.match(JSON.stringify(await w.call(A, tool, params)), /takes http:\/\/ and https:\/\/ addresses/, `${from}: ${tool} ${url}`);
    }
    assert.ok([...w.tabs.values()].every((t) => !bad.includes(t.url)), from);
  };
  await w.call(A, "get_page_info");
  await refusals("its own tab");
  userOpens(w, w.a);
  await sleep(150);
  await w.call(A, "get_page_info"); // told
  await refusals("after the user took it");
  assert.equal(w.tabs.get(w.a).url, "https://user.test/mine");
});

test("an ask rule on a session without a tab: one question, and the answer to it runs the call", async () => {
  const w = await approvals({ local: { "autodom.approvalRules": [{ match: "*", tier: "any", policy: "ask" }] } });
  const C = "ses_cccccccccccccccc";
  const params = { workflow: { name: "x", steps: [{ action: "navigate", url: "https://c.test/" }] } };
  w.stub("workflow_run");
  const held = plain((await w.sw.tool("workflow_run", params, C, { session: { start: true } })).result);
  assert.equal(held.approvalRequired, true, JSON.stringify(held));
  const done = await confirmed(w, C, "workflow_run", held.shown, params);
  assert.equal(done.pageChanged, undefined, JSON.stringify(done));
  assert.equal(done.ran, "workflow_run");
});

test("a page's address is cut the same on both sides", async () => {
  const w = await approvals();
  w.stub("click");
  w.tabs.get(w.a).url = `file:///home/u/${"long/".repeat(80)}page.html`;
  const { page } = await w.call(A, "__approval_page", { tool: "click", params: {} });
  const asServerKeepsIt = { site: page.site.slice(0, 300), tabId: page.tabId };
  assert.equal((await confirmed(w, A, "click", asServerKeepsIt)).ran, "click");
});

test("a workflow recording in use elsewhere is not one to stop", async () => {
  const w = await world();
  await w.call(A, "workflow_record_start");
  const own = await w.call(A, "workflow_record_start");
  assert.match(own.error, /Call workflow_record_stop first/);
  const other = await w.call(B, "workflow_record_start");
  assert.match(other.error, /already running/);
  assert.doesNotMatch(other.error, /workflow_record_stop/);
  assert.match(other.error, /not this session's/);
});

test("a call that begins a session with task and finds no tab says why there is none", async () => {
  const w = await world();
  const C = "ses_cccccccccccccccc";
  const click = async (session) => plain((await w.sw.tool("get_page_info", {}, C, { session })).result);
  assert.match((await click({ start: true, task: "again" })).error, /^NO_AUTODOM_TAB[\s\S]*`task` started a new session/);
  const later = (await click({ start: false })).error;
  assert.match(later, /^NO_AUTODOM_TAB/);
  assert.doesNotMatch(later, /`task`/);
});

test("a tab belongs to the session whose page opened it, whatever tab was in front", async () => {
  const w = await world();
  const owner = (id) => w.sw.run("AutoDOMTabGroup").clientOwning(id);
  for (const id of [w.a, w.b]) w.sw.run("_tabGuard").expect(id, w.tabs.get(id).url);
  w.stub("click");
  const waits = [w.call(A, "wait_for_new_tab", { timeout: 500 }), w.call(B, "wait_for_new_tab", { timeout: 500 })];
  await sleep(20);
  const child = w.addTab({ url: "https://b.test/child", openerTabId: w.a, source: w.b, active: true });
  const [a, b] = await Promise.all(waits);
  assert.equal(owner(child.id), B);
  assert.equal(b.newTab?.id, child.id, JSON.stringify(b));
  assert.equal(a.newTab, undefined, JSON.stringify(a));
  // A page of the user's, and the user's own new tab, with A's tab in front.
  for (const source of [1, null]) {
    const theirs = w.addTab({ url: "https://user.test/new", openerTabId: w.a, source });
    await sleep(20);
    assert.equal(owner(theirs.id), null, `source ${source}`);
  }
});

test("where a question's page is looked up from is not kept", async () => {
  const w = await approvals();
  await w.askUser(A, { target: { url: "https://a.test/?token=secret-1", action: "reload" }, tool: "navigate" });
  assert.equal((await w.waiting())[0].domain, "a.test");
  assert.ok(!JSON.stringify(await w.waiting()).includes("secret-1"));
});

test("what the user's side panel does in a session's tab: take over and hand back", async () => {
  const w = await approvals();
  const owns = () => w.sw.run("AutoDOMTabGroup").ownsTab(A, w.a);
  await w.call(A, "get_page_info");
  w.tabs.get(1).active = false;
  w.tabs.get(w.a).active = true;
  const takeover = (on) => w.message({ type: "CHAT_TOOL_CALL", tool: "takeover_set", params: { on }, requestId: "r" });
  assert.equal((await takeover(true)).takeover, true);
  userOpens(w, w.a, "https://user.test/driven");
  await sleep(150);
  assert.equal(owns(), true, "the user was asked to drive");
  assert.equal((await takeover(false)).takeover, false);
  assert.equal(owns(), true);
  userOpens(w, w.a, "https://user.test/after");
  await sleep(150);
  assert.equal(owns(), false, "afterwards the rule is back");
});

test("the word of the user's input is taken from pages only", async () => {
  const w = await approvals();
  const heard = [];
  w.sw.ctx.__heard = (id) => heard.push(id);
  w.sw.run("_noteUserInput = __heard");
  const { id } = w.sw.chrome.runtime;
  const say = (sender) => w.sw.chrome.runtime.onMessage.listeners.forEach((fn) => fn({ type: "AUTODOM_USER_INPUT" }, sender, () => {}));
  say({ id, url: "https://a.test/", tab: { id: w.a } });
  for (const sender of [
    { id, url: w.sw.chrome.runtime.getURL("popup/popup.html"), tab: { id: w.a } },
    { id: "another-extension", url: "https://a.test/", tab: { id: w.a } },
    panelSender(w.sw.chrome),
  ]) say(sender);
  assert.deepEqual(heard, [w.a]);
});

test("without a session, a call that a limit refuses takes no later page for its own", async () => {
  const w = await world();
  const old = async (tool, params, fields = {}) => plain((await w.sw.tool(tool, params, "mcp_1", fields)).result);
  const { tabId } = await old("open_new_tab", { url: "https://old.test/" });
  w.sw.run("_tabGuard").forget(tabId);
  w.sw.run("_tabGuard").expect(tabId, "https://old.test/");
  const refused = await old("navigate", { url: "https://blocked.test/" }, { domains: { allow: [], block: ["blocked.test"] }, tier: "destructive" });
  assert.equal(refused.blocked, true, JSON.stringify(refused));
  assert.equal(w.tabs.get(tabId).url, "https://old.test/");
  navigatedFromOutside(w, tabId, "https://blocked.test/");
  await sleep(150);
  assert.equal(w.sw.run("AutoDOMTabGroup").ownsTab("mcp_1", tabId), false, "the user opened it");
  const before = new Set(w.tabs.keys());
  await old("navigate", { url: "https://old.test/2", waitUntil: "none" }, { domains: { allow: [], block: ["blocked.test"] }, tier: "destructive" });
  assert.equal(w.tabs.get(tabId).url, "https://blocked.test/", "left to the user");
  assert.equal([...w.tabs.keys()].filter((id) => !before.has(id)).length, 1, "and it goes on in a new tab");
});

test("the stored run history names a session by its tag", async () => {
  const w = await withRun();
  const runId = await w.run(A);
  for (let i = 0; i < 100 && (await w.call(A, "run_get", { runId })).status === "running"; i++) await sleep(20);
  const stored = [];
  w.sw.chrome.storage.local.set = async (o) => void stored.push(JSON.stringify(o));
  await w.run(A);
  await sleep(1500);
  const text = stored.join("");
  assert.ok(text.includes(sessionTag(A)), text.slice(0, 200));
  assert.ok(!text.includes(A));
});

test("no page and no tool can answer an approval", async () => {
  const w = await approvals();
  const confirmId = await w.askUser(A);
  const chrome = w.sw.chrome;
  const answer = { type: "APPROVAL_DECIDE", clientId: "mcp_1", confirmId, approved: true };
  const url = chrome.runtime.getURL("sidepanel/index.html");
  for (const sender of [
    { id: chrome.runtime.id, url: "https://a.test/", tab: { id: w.a } },
    { id: chrome.runtime.id, url, tab: { id: w.a } },
    { id: "another-extension", url },
  ]) assert.notEqual((await w.message(answer, sender)).ok, true, sender.url);
  for (const tool of ["approval_decide", "APPROVAL_DECIDE", "confirm_action", "approval_rules_set"]) assert.ok((await w.call(A, tool, { confirmId, approved: true })).error, tool);
  assert.deepEqual(w.sw.ws.sent.filter((m) => m.type === "APPROVAL_DECISION"), []);
  assert.deepEqual((await w.waiting()).map((r) => r.confirmId), [confirmId]);
});

test("isolation off: switch_tab takes any tab, as before", async () => {
  const w = await world();
  await w.sw.chrome.storage.onChanged.fire({ isolationEnabled: { newValue: false } }, "local");
  w.sw.chrome.storage.local.get = async (k) => (k === "isolationEnabled" ? { isolationEnabled: false } : {});
  assert.equal((await w.call(A, "switch_tab", { tabId: 1 })).success, true);
  assert.equal((await w.call(A, "switch_tab", { tabId: w.b })).success, true);
  assert.equal(w.active(), w.b);
});

// ── tabs a call reaches without naming them ─────────────────────────────

test("a workflow recording is stopped only by the session it records, and takes no other's navigations", async () => {
  const w = await world();
  const started = await w.call(A, "workflow_record_start");
  assert.equal(started.tabId, w.a, JSON.stringify(started));
  await w.call(B, "navigate", { url: "https://b.test/secret2", waitUntil: "none" });
  assert.deepEqual(await w.call(B, "workflow_record_stop"), thatInUse);
  const second = await w.call(B, "workflow_record_start");
  assert.match(second.error, /already running/);
  assert.equal("tabId" in second, false);
  assert.deepEqual((await w.call(B, "workflow_list")).recording, { steps: 0 });
  assert.equal((await w.call(A, "workflow_list")).recording.tabId, w.a);
  await w.call(A, "navigate", { url: "https://a.test/next", waitUntil: "none" });
  const stopped = await w.call(A, "workflow_record_stop");
  assert.equal(stopped.ok, true, JSON.stringify(stopped));
  assert.match(JSON.stringify(stopped), /a\.test\/next/);
  assert.doesNotMatch(JSON.stringify(stopped), /secret/);
});

test("the HAR tools do not fall back to another session's recording", async () => {
  const w = await world();
  const started = await w.call(B, "har_start", { actions: false });
  assert.equal(started.ok, true, JSON.stringify(started));
  for (const tool of ["har_stop", "har_entries", "wait_for_request"]) {
    assert.match((await w.call(A, tool)).error, /^No HAR recording on this tab/, tool);
  }
  assert.equal((await w.call(A, "har_status")).recording, false);
  // Its tab closed: the recording is still B's, by id too.
  const spare = await w.open(B, "https://b.test/3");
  await w.sw.chrome.tabs.remove(w.b);
  assert.match((await w.call(A, "har_stop", { tabId: w.b })).error, /^No HAR recording on this tab/);
  assert.ok(w.tabs.has(spare));
  assert.equal((await w.call(B, "har_stop")).ok, true);
});

// The offscreen page's recorder, as far as its messages go.
function recorder() {
  const state = { recording: false, lastObjectUrl: null };
  const answer = {
    AUTODOM_REC_START: () => (Object.assign(state, { recording: true, lastObjectUrl: null }), { ok: true }),
    AUTODOM_REC_STOP: () => (Object.assign(state, { recording: false, lastObjectUrl: "blob:film" }), { ok: true, objectUrl: "blob:film" }),
    AUTODOM_REC_STATUS: () => ({ ok: true, ...state }),
    AUTODOM_REC_RELEASE: () => (Object.assign(state, { lastObjectUrl: null }), { ok: true }),
  };
  const sent = []; // message types
  return {
    state,
    sent,
    setup(c) {
      c.permissions = { contains: (_p, done) => done(true) };
      c.tabCapture = { getMediaStreamId: (_o, done) => done("stream") };
      c.offscreen = { createDocument: async () => {}, Reason: { USER_MEDIA: "USER_MEDIA" } };
      c.runtime.sendMessage = (m, done) => {
        if (m?.__autodom_recorder) sent.push(m.type), done(answer[m.type]?.() ?? { ok: true });
        return Promise.resolve();
      };
    },
  };
}
const notYours = { error: "TAB_IN_USE: the tab recording was not started by this session.", code: "TAB_IN_USE" };

test("a tab recording belongs to the session that started it, also when its tab is closed", async () => {
  const w = await world({ setup: recorder().setup });
  assert.equal((await w.call(B, "tab_recording_start")).ok, true);
  assert.deepEqual(await w.call(A, "tab_recording_stop"), notYours);
  await w.open(B, "https://b.test/2");
  await w.sw.chrome.tabs.remove(w.b);
  assert.deepEqual(await w.call(A, "tab_recording_stop"), notYours);
  assert.equal((await w.call(B, "tab_recording_stop")).objectUrl, "blob:film");
  // Stopped and still held: it is no less B's.
  assert.deepEqual(await w.call(A, "tab_recording_stop"), notYours);
  const status = await w.call(A, "tab_recording_status");
  assert.equal("lastObjectUrl" in status, false, JSON.stringify(status));
  assert.equal((await w.call(B, "tab_recording_status")).lastObjectUrl, "blob:film");
});

test("a tab recording nobody knows the owner of (worker restarted) is refused to sessions, not to other clients", async () => {
  const r = recorder();
  const w = await world({ setup: r.setup });
  assert.notEqual((await w.call(A, "tab_recording_stop")).code, "TAB_IN_USE", "nothing is recorded, so the tool answers");
  r.state.recording = true;
  assert.deepEqual(await w.call(A, "tab_recording_stop"), notYours);
  await w.sw.tool("open_new_tab", { url: "https://old.test/" }, "mcp_1");
  assert.equal((await w.sw.tool("tab_recording_stop", {}, "mcp_1")).result.objectUrl, "blob:film");
  assert.equal("lastObjectUrl" in (await w.call(A, "tab_recording_status")), false);
});

// 4: it would go on taking down what the user does in their own tab.
for (const [how, leave] of [
  ["finish_session", (w) => w.call(A, "finish_session")],
  ["unpin_tab", (w) => w.call(A, "unpin_tab")],
  ["disown", (w) => w.sw.run(`AutoDOMTabGroup.disown(${JSON.stringify(A)}, 1)`)],
  ["close_tab", (w) => w.call(A, "close_tab", { tabId: 1 })],
]) {
  test(`a workflow recording on a user's tab ends when the session gives the tab back (${how})`, async () => {
    const w = await world();
    await w.call(A, "pin_tab", { tabId: 1 });
    assert.equal((await w.call(A, "workflow_record_start")).tabId, 1);
    await leave(w);
    assert.equal(w.sw.run("workflowEngine.isRecording()"), false);
    assert.ok(w.tabs.has(1));
    assert.ok(w.sw.calls.some((c) => c.name === "_pageWfStopRecording" && c.target.tabId === 1), "the page stops listening");
    assert.equal((await w.call(B, "workflow_record_start")).ok, true);
  });
}

test("a recording the user started goes on when a session gives that tab back", async () => {
  const w = await world();
  await w.sw.run("workflowEngine.handlers.workflow_record_start({ tabId: 1 })");
  await w.call(A, "pin_tab", { tabId: 1 });
  await w.call(A, "finish_session");
  assert.equal(w.sw.run("workflowEngine.isRecording()"), true);
});

// ── closing windows ─────────────────────────────────────────────────────

// ── state the sessions used to share ────────────────────────────────────

test("start_recording in two sessions gives two recordings", async () => {
  const w = await world();
  w.stub("extract_text");
  for (const s of [A, B]) assert.equal((await w.call(s, "start_recording")).success, true);
  await w.call(A, "extract_text", { selector: "#a-secret" });
  const opened = await w.open(A, "https://a.test/a-secret");
  w.sw.chrome.tabs.onUpdated.fire(opened, { status: "complete" }, { ...w.tabs.get(opened) });
  w.sw.chrome.tabs.onUpdated.fire(1, { status: "complete" }, { ...w.tabs.get(1) });
  await w.call(B, "extract_text", { selector: "#b" });
  await sleep(300);
  await w.sw.chrome.tabs.remove(opened);
  await w.call(A, "pin_tab", { tabId: w.a });

  const [a, b] = [await w.call(A, "get_recording"), await w.call(B, "get_recording")];
  const kinds = (r) => r.actions.map((x) => x.type);
  assert.deepEqual(kinds(a), ["recording_started", "tool_call", "tool_call", "tab_created", "navigation", "tab_closed", "tool_call"]);
  assert.deepEqual(kinds(b), ["recording_started", "tool_call", "tool_call"], "its own calls only, get_recording too");
  assert.doesNotMatch(JSON.stringify(b), /a-secret|user\.test/);
  assert.doesNotMatch(JSON.stringify(a), /user\.test/, "nor what the user does in tabs of their own");
  assert.match((await w.call(B, "get_session_summary")).summary, /#b/);

  assert.equal((await w.call(B, "stop_recording")).success, true);
  assert.equal((await w.call(A, "get_recording")).active, true, "A's goes on");
  await w.call(A, "finish_session");
  assert.deepEqual(plain(w.sw.run("[...sessionRecordings.keys()]")), [B], "what a session recorded goes with it");
});

test("the user's own session recording takes what happens everywhere, as before", async () => {
  const w = await world();
  w.stub("extract_text");
  await w.sw.run("toolStartRecording({}, _makeCallContext({ origin: 'panel', tabId: 1 }))");
  await w.call(A, "extract_text", { selector: "#a" });
  await w.call(A, "finish_session");
  const seen = await w.sw.run("toolGetRecording({}, _makeCallContext({ origin: 'panel', tabId: 1 }))");
  assert.equal(seen.active, true);
  assert.ok(seen.actions.some((x) => x.type === "tool_call" && /#a/.test(x.description)));
});

test("workflow_from_recording and workflow_save use the calling session's own", async () => {
  const w = await world();
  await w.call(A, "start_recording");
  await w.call(A, "navigate", { url: "https://a.test/a-secret", waitUntil: "none" });
  assert.match((await w.call(B, "workflow_from_recording")).error, /no replayable/);
  assert.match(JSON.stringify(await w.call(A, "workflow_from_recording", { name: "mine" })), /a-secret/);

  assert.match((await w.call(B, "workflow_save")).error, /^Nothing to save/);
  assert.match((await w.sw.run("workflowEngine.handlers.workflow_save({}, { isolated: false })")).error, /^Nothing to save/, "nor is it the user's");
  const saved = await w.call(A, "workflow_save");
  assert.equal(saved.workflow?.name, "mine", JSON.stringify(saved));
});

// A HAR recording and a video of a tab go on after its session otherwise.
for (const [how, leave, over] of [
  ["finish_session", (w) => w.call(A, "finish_session"), true],
  ["an idle release", (w) => w.sw.run(`AutoDOMTabGroup.release(${JSON.stringify(A)}, "idle")`), true],
  ["unpin_tab", (w) => w.call(A, "unpin_tab"), false],
]) {
  test(`the HAR and the video a session records on a user's tab end with ${how}`, async () => {
    const r = recorder();
    const w = await world({ setup: r.setup });
    await w.call(A, "pin_tab", { tabId: 1 });
    assert.equal((await w.call(A, "har_start")).ok, true);
    assert.equal((await w.call(A, "tab_recording_start")).ok, true);
    r.sent.length = 0;
    await leave(w);
    assert.deepEqual(plain(w.sw.run("AutoDOMHar.recordingTabs()")), []);
    assert.equal(w.sw.run("_harTabs.size"), 0);
    assert.equal(w.sw.run("AutoDOMDebugCapture.isActive(1)"), false);
    assert.equal(r.state.recording, false);
    assert.deepEqual(r.sent, over ? ["AUTODOM_REC_STOP", "AUTODOM_REC_RELEASE"] : ["AUTODOM_REC_STOP"]);
    if (!over) assert.equal((await w.call(A, "tab_recording_stop")).objectUrl, "blob:film", "the film stays the session's");
  });
}

test("finish_session leaves the user's HAR and tab recordings alone, running or finished", async () => {
  const r = recorder();
  const w = await world({ setup: r.setup });
  const panel = (tool) => w.sw.run(`TOOL_HANDLERS.get(${JSON.stringify(tool)})({}, _makeCallContext({ origin: "panel", tabId: 1 }))`);
  assert.equal((await panel("har_start")).ok, true);
  await panel("tab_recording_start");
  await panel("tab_recording_stop");
  await w.call(A, "pin_tab", { tabId: 1 });
  r.sent.length = 0;
  await w.call(A, "finish_session");
  assert.deepEqual(plain(w.sw.run("AutoDOMHar.recordingTabs()")), [1]);
  assert.equal(w.sw.run("AutoDOMDebugCapture.isActive(1)"), true, "it still gets its events");
  assert.deepEqual(r.sent, []);
  assert.equal(r.state.lastObjectUrl, "blob:film");
});

test("after a worker restart a session goes on in its tab, and its video still ends with it", async () => {
  const r = recorder();
  const kept = { local: {}, session: {} };
  const keep = (c) => {
    r.setup(c);
    for (const area of ["local", "session"]) c.storage[area].set = async (o) => void Object.assign(kept[area], structuredClone(o));
  };
  const w = await world({ setup: keep });
  assert.equal((await w.call(A, "tab_recording_start")).ok, true);
  r.sent.length = 0;
  const again = loadSw({ noTabGroups: true, ...kept, setup: (c) => (w.setup(c), keep(c)) });
  const call = async (id, tool, params = {}) => plain((await again.tool(tool, params, id, LATER)).result);
  assert.equal((await call(A, "get_pinned_tab")).tabId, w.a);
  assert.deepEqual(await call(B, "tab_recording_stop"), notYours);
  assert.equal(r.state.recording, true);
  await call(A, "finish_session");
  assert.equal(r.state.recording, false);
  assert.deepEqual([w.tabs.has(w.a), w.tabs.has(w.b)], [false, true]);
});

test("after a reload of the extension a tab that shows another site is the user's, and told as TAB_NAVIGATED once; the other goes on", async () => {
  const kept = {};
  const groups = new Map();
  let last = 0;
  const grouped = (c) => {
    c.tabGroups = { get: async (id) => ({ id, windowId: 1 }), update: async () => {}, onRemoved: event() };
    c.tabs.group = async ({ tabIds, groupId = ++last }) => (groups.set(tabIds[0], groupId), groupId);
    const { get } = c.tabs;
    c.tabs.get = async (id) => ({ ...(await get(id)), groupId: groups.get(id) ?? -1 });
    c.storage.local.set = async (o) => void Object.assign(kept, structuredClone(o));
  };
  const w = await world({ noTabGroups: false, setup: grouped });
  w.tabs.get(w.a).url = "https://elsewhere.test/";
  const again = loadSw({ local: kept, setup: (c) => (w.setup(c), grouped(c)) }); // storage.session is empty
  again.run("TOOL_HANDLERS.set('extract_text', async (p, ctx) => ({ on: ctx.tabId }))");
  const read = async (id) => plain((await again.tool("extract_text", {}, id, LATER)).result);
  const told = await read(A);
  assert.equal(told.code, "TAB_NAVIGATED", JSON.stringify(told));
  assert.deepEqual([told.from, told.to, told.stop], ["https://a.test", "https://elsewhere.test/", true]);
  assert.equal(again.run("AutoDOMTabGroup").ownsTab(A, w.a), false);
  assert.equal((await read(A)).on, null);
  assert.equal((await read(B)).on, w.b);
});

test("a tab the browser replaces keeps its session, its pin and its running call", async () => {
  const w = await world({ setup: (c) => (c.tabs.onReplaced = event()) });
  w.stub("click");
  const running = w.call(A, "click", { ms: 100 });
  await sleep(40);
  w.tabs.set(900, { ...w.tabs.get(w.a), id: 900 });
  w.tabs.delete(w.a);
  w.sw.chrome.tabs.onReplaced.fire(900, w.a);
  assert.equal((await running).tabId, 900);
  assert.equal((await w.call(A, "get_pinned_tab")).tabId, 900);
  assert.equal((await w.call(A, "click")).tabId, 900);
  assert.deepEqual((await w.call(A, "finish_session")).closed, [900]);
});

test("a video that takes long to stop does not free the next one", async () => {
  const r = recorder();
  const w = await world({ setup: r.setup });
  await w.call(A, "tab_recording_start");
  const { sendMessage } = w.sw.chrome.runtime;
  w.sw.chrome.runtime.sendMessage = (m, done) => (m?.type === "AUTODOM_REC_STOP" ? setTimeout(() => sendMessage(m, done), 2300) : sendMessage(m, done));
  await w.call(A, "finish_session");
  await w.call(B, "tab_recording_start");
  r.sent.length = 0;
  await sleep(500);
  assert.equal(r.sent.includes("AUTODOM_REC_RELEASE"), false, r.sent.join());
});

test("a session that ends while another's video is starting leaves that one alone", async () => {
  const r = recorder();
  const w = await world({ setup: r.setup });
  await w.call(A, "tab_recording_start");
  await w.call(A, "tab_recording_stop");
  const { sendMessage } = w.sw.chrome.runtime;
  w.sw.chrome.runtime.sendMessage = (m, done) => (m?.type === "AUTODOM_REC_START" ? sendMessage(m, (x) => setTimeout(() => done(x), 150)) : sendMessage(m, done));
  const starting = w.call(B, "tab_recording_start");
  await sleep(50);
  r.sent.length = 0;
  await w.call(A, "finish_session");
  assert.equal((await starting).ok, true);
  assert.deepEqual([r.state.recording, r.sent], [true, []]);
  assert.equal((await w.call(B, "tab_recording_stop")).ok, true);
});

test("a video that could not start leaves the film of the one before with its owner", async () => {
  const r = recorder();
  const w = await world({ setup: r.setup });
  await w.call(A, "tab_recording_start");
  await w.call(A, "tab_recording_stop");
  w.sw.chrome.permissions.contains = (_p, done) => done(false);
  assert.equal((await w.call(B, "tab_recording_start")).ok, false);
  assert.equal((await w.call(A, "tab_recording_stop")).objectUrl, "blob:film");
  assert.deepEqual(await w.call(B, "tab_recording_stop"), notYours);
});

test("what clients without a session leave behind does not grow without end", async () => {
  const w = await world();
  for (let i = 0; i < 60; i++) w.sw.run(`toolStartRecording({}, { isolated: true, clientId: "mcp_${i}", tabId: 1 })`);
  await sleep(100);
  assert.ok(w.sw.run("sessionRecordings.size") <= 51, String(w.sw.run("sessionRecordings.size")));
  assert.equal(w.sw.run('sessionRecordings.has("mcp_59")'), true);
});

test("har_stop does not take a workflow recording that began after its own had ended", async () => {
  const w = await world();
  await w.call(A, "har_start");
  assert.equal((await w.call(A, "workflow_record_stop")).ok, true);
  assert.equal((await w.call(A, "workflow_record_start")).ok, true);
  const stopped = await w.call(A, "har_stop");
  assert.equal(stopped.ok, true, JSON.stringify(stopped));
  assert.equal("workflowDraft" in stopped, false);
  assert.equal(w.sw.run("workflowEngine.isRecording()"), true);
});

test("diagnostics shows the caller's calls and tabs, and of others only how many there are", async () => {
  const w = await world();
  w.stub("extract_text");
  const running = [w.call(A, "extract_text", { ms: 300 }), w.call(B, "extract_text", { ms: 300 })];
  await sleep(50);
  // The server asks as itself and says for whom.
  const seen = plain((await w.sw.tool("__diagnostics", { caller: B }, "mcp_1")).result);
  await Promise.all(running);
  assert.equal(seen.callingClientId, B);
  assert.deepEqual(seen.others, { sessions: 1 });
  assert.deepEqual(seen.pins.map((p) => p.tabId), [w.b]);
  assert.deepEqual(seen.tabIsolation.clients.map((c) => c.clientId), [B]);
  assert.deepEqual(seen.bridgeCalls.calls.map((c) => c.clientId), [B]);
  assert.equal(seen.bridgeCalls.inflight, 3, "all of them, as a number");
  assert.deepEqual(seen.inflightCalls.map((c) => c.clientId), [B]);
  assert.deepEqual(seen.toolLanes.lanes.lanes.map((l) => l.key), [`tab:${w.b}`]);
  const text = JSON.stringify(seen);
  for (const secret of [A, "a.test", `tab:${w.a}`]) assert.ok(!text.includes(secret), `${secret} in ${text}`);

  const nobody = plain((await w.sw.tool("__diagnostics", {}, "mcp_1")).result);
  assert.deepEqual([nobody.others.sessions, nobody.pins], [2, []]);
});

test("the server can ask which sessions are live", async () => {
  const w = await world();
  const live = async (session) => plain((await w.sw.tool("__session_live", { tag: sessionTag(session) }, "mcp_1")).result);
  assert.deepEqual(await live(A), { live: true });
  await w.call(A, "finish_session");
  assert.deepEqual([await live(A), await live(B), await live("ses_0000000000000000")], [{ live: false }, { live: true }, { live: false }]);
});

// ── runs ────────────────────────────────────────────────────────────────

const FLOW = { id: "wf_1", name: "Flow", steps: [{ action: "navigate", url: "https://a.test/a-secret" }, { action: "wait", ms: 1 }], variables: [] };
async function withRun(params = {}) {
  const w = await world();
  // Runs of one step that waits until the test lets it go.
  const run = async (s, more = {}) => {
    const r = await w.call(s, "workflow_run", { workflow: JSON.stringify({ name: "Flow", steps: [{ action: "navigate", url: "https://a.test/a-secret" }] }), wait: false, ...params, ...more });
    assert.ok(r.runId, JSON.stringify(r));
    return r.runId;
  };
  return { ...w, run };
}

test("run_get, run_list and run_undo hide another live session's runs, and show them once it has ended", async () => {
  const w = await withRun();
  const runId = await w.run(A);
  for (let i = 0; i < 100 && (await w.call(A, "run_get", { runId })).status === "running"; i++) await sleep(20);
  assert.match(JSON.stringify(await w.call(A, "run_get", { runId })), /a-secret/);
  // From memory, then from the stored history.
  for (const forget of [() => {}, () => w.sw.run("workflowEngine.clearRunHistory")]) {
    forget();
    assert.deepEqual(await w.call(B, "run_get", { runId }), { ok: false, error: `Run not found: ${runId}` });
    const list = await w.call(B, "run_list");
    assert.deepEqual([list.runs, list.active, list.otherSessionRuns], [[], [], 1]);
  }
  await w.sw.run(`workflowEngine.appendCodeUndo("code_aaa_bbb", { index: 0, label: "x", tabId: ${w.a}, ops: [] }, ${JSON.stringify(A)})`);
  assert.match((await w.call(B, "run_undo", { runId })).error, /^No undo data/);
  assert.equal("otherSessionRuns" in (await w.call(A, "run_list")), false);
  await w.call(A, "finish_session");
  const got = await w.call(B, "run_get", { runId });
  assert.match(JSON.stringify(got), /a-secret/);
  assert.ok(!JSON.stringify([got, await w.call(B, "run_list")]).includes(A), "never the id");
});

test("a run the user started can be read by every session", async () => {
  const w = await withRun();
  const started = await w.sw.run(`workflowEngine.runWorkflow(${JSON.stringify(FLOW)}, { tabId: 1, trigger: "manual" })`);
  assert.equal(started.ok, true, JSON.stringify(plain(started)));
  assert.equal((await w.call(B, "run_get", { runId: started.runId })).ok, true);
});

test("a tab a session's run opens is the session's; the user's and a schedule's is the runner's", async () => {
  const w = await withRun({ newTab: true, keepTab: true });
  const holderOf = async (runId, s) => w.sw.run(`AutoDOMTabGroup.clientOwning(${(await w.call(s, "run_get", { runId })).tabId})`);
  assert.equal(await holderOf(await w.run(A), A), A);
  const many = await w.call(A, "workflow_run_many", { runs: [{ id: "none" }] });
  assert.equal(many.failed, 1);
  assert.equal(await w.sw.run("_openWorkflowRunTab(null).then((t) => AutoDOMTabGroup.clientOwning(t.id))"), "autodom-workflow-runner");
  const before = w.tabs.size;
  await w.call(A, "finish_session");
  assert.ok(w.tabs.size < before, "it goes with the session");
});

test("a client that never began a session: its runs go on after finish_session, in the runner's tab, and anyone reads them", async () => {
  const w = await withRun();
  const old = async (tool, params = {}) => plain((await w.sw.tool(tool, params, "mcp_1")).result);
  const slow = JSON.stringify({ name: "Slow", steps: Array.from({ length: 4 }, () => ({ action: "wait", ms: 50 })) });
  const { runId } = await old("workflow_run", { workflow: slow, wait: false, newTab: true });
  assert.equal((await w.call(B, "run_get", { runId })).ok, true);
  const { tabId } = await old("run_get", { runId });
  assert.equal(w.sw.run(`AutoDOMTabGroup.clientOwning(${tabId})`), "autodom-workflow-runner");
  await old("finish_session");
  await sleep(600);
  assert.equal((await old("run_get", { runId })).status, "passed");
});

test("a session's end stops the runs it started, also on a tab that stays open, no others", async () => {
  const w = await withRun();
  await w.call(A, "pin_tab", { tabId: 1 });
  const slow = JSON.stringify({ name: "Slow", steps: Array.from({ length: 20 }, () => ({ action: "wait", ms: 100 })) });
  const [a, b] = [await w.run(A, { workflow: slow }), await w.run(B, { workflow: slow })];
  await w.call(A, "finish_session");
  await sleep(300);
  const status = async (runId) => (await w.sw.run(`workflowEngine.handlers.run_get({ runId: ${JSON.stringify(runId)} })`)).status;
  assert.deepEqual([await status(a), await status(b)], ["cancelled", "running"]);
  await w.call(B, "run_cancel");
});

// ── downloads ───────────────────────────────────────────────────────────

function downloads() {
  const items = [];
  const onCreated = event();
  let requests = 0;
  let chrome;
  return {
    items,
    setup(c) {
      chrome = c;
      Object.assign(c.webRequest, { onResponseStarted: event(), onBeforeRedirect: event() });
      c.downloads = {
        onCreated,
        onChanged: event(),
        search: async (q) => items.filter((d) => q.id == null || d.id === q.id).slice(0, q.limit ?? 1000).map((d) => ({ ...d })),
      };
    },
    // A page asks for an address and the answer begins. Returns what ends it.
    request(url, tabId) {
      const requestId = `r${++requests}`;
      const { webRequest } = chrome;
      const fire = (event) => webRequest[event].listeners.forEach((fn) => fn({ requestId, url, tabId, type: "main_frame" }));
      fire("onBeforeRequest");
      fire("onResponseStarted");
      return () => fire("onCompleted");
    },
    // What Chrome tells the extension when `tabId` starts a download.
    start(url, tabId, more = {}) {
      if (tabId != null) this.request(url, tabId);
      const item = { id: items.length + 1, url, finalUrl: url, filename: `/d/${url.split("/").at(-1)}`, state: "complete", startTime: new Date().toISOString(), ...more };
      items.unshift(item);
      onCreated.fire({ ...item });
      return item.id;
    },
  };
}

test("list_downloads returns the session's own downloads and counts the rest", async () => {
  const d = downloads();
  const w = await world({ setup: d.setup });
  const [a, b] = [d.start("https://files.test/a.csv", w.a), d.start("https://files.test/b-secret.csv", w.b)];
  d.start("https://files.test/user-secret.csv", 1);
  d.start("https://files.test/unseen-secret.csv", null);
  const own = d.start("https://files.test/again.csv#x", w.a, { url: "https://files.test/again.csv", state: "in_progress" });
  const got = await w.call(A, "list_downloads");
  assert.deepEqual([got.downloads.map((x) => x.id), got.count, got.otherDownloads], [[own, a], 2, 3]);
  assert.doesNotMatch(JSON.stringify(got), /secret/);
  assert.deepEqual((await w.call(B, "list_downloads", { limit: 1 })).downloads.map((x) => x.id), [b]);
  // Its tab closed: still its download.
  await w.open(A, "https://a.test/2");
  await w.sw.chrome.tabs.remove(w.a);
  assert.equal((await w.call(A, "list_downloads")).count, 2);
  const user = await w.sw.run("toolListDownloads({}, _makeCallContext({ origin: 'panel', tabId: 1 }))");
  assert.deepEqual([user.count, "otherDownloads" in user], [5, false], "the user sees all");
});

test("a download that is told of before its request, as in Firefox, is its session's too", async () => {
  const d = downloads();
  const w = await world({ setup: d.setup });
  const waiting = w.call(A, "wait_for_download", { timeout: 2000 });
  await sleep(50);
  d.start("https://files.test/early.csv", null);
  await sleep(60);
  d.request("https://files.test/early.csv", w.a);
  assert.match(JSON.stringify(await waiting), /early\.csv/);
  assert.equal((await w.call(B, "list_downloads")).count, 0);
});

test("wait_for_download waits for the session's own", async () => {
  const d = downloads();
  const w = await world({ setup: d.setup });
  const waiting = w.call(A, "wait_for_download", { timeout: 2000 });
  await sleep(50);
  d.start("https://files.test/b-secret.csv", w.b);
  await sleep(30);
  const mine = d.start("https://files.test/a.csv", w.a);
  assert.equal((await waiting).id, mine);
  assert.equal((await w.call(A, "wait_for_download", { lookbackMs: 5000 })).id, mine, "also one that is there already");
  const none = w.call(A, "wait_for_download", { timeout: 200 });
  await sleep(50);
  d.start("https://files.test/b-secret.csv", w.b);
  const answer = await none;
  assert.deepEqual([/^No new download/.test(answer.error), answer.otherDownloads], [true, 1], JSON.stringify(answer));
});

test("a page that was opened at the address before is not taken for the download", async () => {
  const d = downloads();
  const w = await world({ setup: d.setup });
  const url = "https://files.test/export";
  w.sw.run("_tabGuard").begin(w.a, "navigate", { url }); // A opens it, not the user
  d.request(url, w.a);
  w.sw.chrome.webNavigation.onCommitted.fire({ tabId: w.a, frameId: 0, url });
  d.start(url, w.b);
  assert.equal((await w.call(A, "list_downloads")).count, 0);
  assert.equal((await w.call(B, "list_downloads")).count, 1);
});

test("two tabs that ask for one address at the same time: nobody is told of either file", async () => {
  const d = downloads();
  const w = await world({ setup: d.setup });
  const url = "https://files.test/export";
  d.request(url, w.a);
  d.start(url, w.b);
  d.start(url, null);
  for (const s of [A, B]) {
    const got = await w.call(s, "list_downloads");
    assert.deepEqual([got.count, got.otherDownloads], [0, 2], s);
  }
});

test("a request that ended without a download does not claim a later one", async () => {
  const d = downloads();
  const w = await world({ setup: d.setup });
  const url = "https://files.test/export";
  d.request(url, w.a)();
  await sleep(2200);
  d.start(url, null); // the user's, from a page whose request was not seen
  assert.equal((await w.call(A, "list_downloads")).count, 0);
});

test("a redirected download is found by the address it ended at", async () => {
  const d = downloads();
  const w = await world({ setup: d.setup });
  d.request("https://files.test/final.csv", w.a);
  d.start("https://files.test/go", null, { finalUrl: "https://files.test/final.csv" });
  assert.equal((await w.call(A, "list_downloads")).count, 1);
});

test("wait_for_download sees a file that is complete before it is known whose it is", async () => {
  const d = downloads();
  const w = await world({ setup: d.setup });
  const { query } = w.sw.chrome.tabs;
  w.sw.chrome.tabs.query = async (q) => (await sleep(80), query(q));
  const waiting = w.call(A, "wait_for_download", { waitForComplete: true, timeout: 1500 });
  await sleep(50);
  const id = d.start("blob:https://a.test/1234", null, { state: "in_progress" });
  await sleep(20);
  d.items[0].state = "complete";
  w.sw.chrome.downloads.onChanged.fire({ id, state: { current: "complete" } });
  const from = Date.now();
  const got = await waiting;
  assert.deepEqual([got.id, got.state], [id, "complete"]);
  assert.ok(Date.now() - from < 1000);
});

test("a file a page made itself is the session's whose page it is, unless somebody else could have", async () => {
  const d = downloads();
  const w = await world({ setup: d.setup });
  d.start("blob:https://a.test/1234", null);
  assert.equal((await w.call(A, "list_downloads")).count, 1);
  const users = w.addTab({ url: "https://a.test/mine" });
  d.start("blob:https://a.test/user-secret", null);
  assert.deepEqual([(await w.call(A, "list_downloads")).count, (await w.call(A, "list_downloads")).otherDownloads], [1, 1]);
  await w.sw.chrome.tabs.remove(users.id);
  await w.open(B, "https://a.test/other");
  d.start("blob:https://a.test/5678", null);
  assert.deepEqual([(await w.call(A, "list_downloads")).count, (await w.call(B, "list_downloads")).count], [1, 0]);
});

for (const answer of ["stays", "leaves"]) {
  test(`close_tab on a window's last tab keeps the replacement until the page's question is answered (the user ${answer})`, async () => {
    let answered;
    const page = new Promise((r) => (answered = r));
    const w = await world({ scripts: { _pageIsThere: () => page } });
    w.tabs.get(w.a).windowId = 50;
    w.sw.run('AutoDOMBrowser.leavePage = async () => ({ error: "asks first" })');
    const inWindow = () => [...w.tabs.values()].filter((t) => t.windowId === 50).map((t) => t.url);
    for (let i = 0; i < 2; i++) assert.equal((await w.call(A, "close_tab", { tabId: w.a })).error, "asks first");
    assert.deepEqual(inWindow(), ["https://a.test/", "about:blank"], "one, also when asked twice");
    if (answer === "leaves") await w.sw.chrome.tabs.remove(w.a);
    answered(true);
    await sleep(30);
    assert.deepEqual(inWindow(), answer === "leaves" ? ["about:blank"] : ["https://a.test/"]);
  });
}

test("close_popup hands a popup of the user's back instead of closing it", async () => {
  const w = await world();
  await w.call(A, "pin_tab", { tabId: 2 });
  const { note, ...reply } = await w.call(A, "close_popup", { windowId: 2 });
  assert.deepEqual(reply, { success: true, released: true, restoredTabIds: [2] });
  assert.match(note, /^Window 2 was not closed/);
  assert.ok(w.tabs.has(2));
  assert.deepEqual(await w.call(A, "close_popup", { windowId: 2 }).then((r) => r.code), "TAB_IN_USE", "the user's again");
});

test("close_popup looks at the window again right before closing it", async () => {
  const w = await world();
  const mine = w.openPopup("https://a.test/popup", w.a);
  const get = w.sw.chrome.windows.get;
  let asked = 0;
  w.sw.chrome.windows.get = async (id, o) => {
    if (id === mine.windowId && ++asked === 2) w.addTab({ windowId: id, url: "https://user.test/moved-in" });
    return get(id, o);
  };
  const r = await w.call(A, "close_popup", { windowId: mine.windowId });
  assert.equal(r.code, "TAB_IN_USE", JSON.stringify(r));
  assert.ok(w.tabs.has(mine.id));
});

test("closing the only tab of a popup opens no replacement, in close_tab and in finish_session", async () => {
  const w = await world();
  const one = w.openPopup("https://a.test/1", w.a);
  const two = w.openPopup("https://a.test/2", w.a);
  const create = w.sw.chrome.tabs.create;
  const created = [];
  w.sw.chrome.tabs.create = (props) => (created.push(props), create(props));
  assert.equal((await w.call(A, "close_tab", { tabId: one.id })).closedTabId, one.id);
  await w.call(A, "finish_session");
  assert.deepEqual([one.id, two.id, w.a].map((id) => w.tabs.has(id)), [false, false, false]);
  assert.deepEqual(created, []);
});

// ── lists ───────────────────────────────────────────────────────────────

test("list_tabs returns own tabs only; all:true adds the user's tabs, and other sessions' only as a count", async () => {
  const w = await world();
  await w.open(B, "https://b.test/secret2");
  const own = await w.call(A, "list_tabs");
  assert.deepEqual(own.tabs.map((t) => t.id), [w.a]);
  assert.equal("inUseByOtherSessions" in own, false);
  for (const [tool, params] of [["list_tabs", { all: true }], ["browser_tabs", { action: "list", all: true }]]) {
    const all = await w.call(A, tool, params);
    assert.deepEqual(all.tabs.map((t) => [t.id, t.autodomOwned]), [[1, false], [2, false], [w.a, true]]);
    assert.equal(all.inUseByOtherSessions, 2);
    assert.equal(all.count, 3);
    assert.doesNotMatch(JSON.stringify(all), /secret|ses_/);
  }
});

test("list_popups leaves out other sessions' tabs and windows, and counts them", async () => {
  const w = await world();
  const theirs = w.openPopup("https://b.test/popup-secret", w.b);
  const mine = w.openPopup("https://a.test/popup", w.a);
  const all = await w.call(A, "list_popups");
  assert.deepEqual(all.windows.map((x) => [x.windowId, x.tabs.map((t) => t.id)]), [[1, [1, w.a]], [2, [2]], [mine.windowId, [mine.id]]]);
  assert.deepEqual([all.totalWindows, all.popupCount, all.inUseByOtherSessions], [3, 2, 2]);
  assert.deepEqual(all.windows.map((x) => x.tabCount), [2, 1, 1]);
  assert.doesNotMatch(JSON.stringify(all), new RegExp(`secret|ses_|${theirs.id}|"windowId":${theirs.windowId}`));
});

test("wait_for_popup ignores a window another session or the user opened", async () => {
  const w = await world();
  const waiting = w.call(A, "wait_for_popup", { timeout: 3000 });
  await sleep(30);
  w.openPopup("https://b.test/popup-secret", w.b);
  w.openPopup("https://user.test/popup", 1);
  w.openPopup("https://user.test/other");
  await sleep(400);
  const mine = w.openPopup("https://a.test/popup", w.a);
  const r = await waiting;
  assert.equal(r.window?.windowId, mine.windowId, JSON.stringify(r));
  assert.equal(r.activeTab.id, mine.id);
  assert.equal((await w.call(A, "get_pinned_tab")).tabId, mine.id);
});

for (const likeFirefox of [false, true]) {
  test(`wait_for_popup takes a popup of the session's own and of an adopted tab${likeFirefox ? " (opener named as in Firefox)" : ""}`, async () => {
    const w = await world();
    // As a page does: it says from now on when the user acts there.
    const { scripting } = w.sw.chrome;
    const { executeScript } = scripting;
    scripting.executeScript = async (spec) => (spec.func?.name === "pageWatchInput" ? [{ frameId: 0, result: true }] : executeScript(spec));
    await w.call(A, "pin_tab", { tabId: 1 });
    for (const opener of [w.a, 1]) {
      const waiting = w.call(A, "wait_for_popup", { timeout: 3000 });
      await sleep(30);
      const mine = w.openPopup("https://user.test/popup", opener, { likeFirefox });
      assert.equal((await waiting).activeTab?.id, mine.id, `opened by ${opener}`);
      assert.equal((await w.call(A, "list_tabs")).tabs.some((t) => t.id === mine.id), true);
    }
  });
}

// ── bringing a tab forward ──────────────────────────────────────────────

// The capture chain alone puts two screenshots in order; that the focus queue
// does its part is what the switch_tab {focus:true} tests below show.
test("two screenshots that have to show their tab take turns, and the previously active tab is active again, also after an error", async () => {
  // Chrome does not paint a hidden tab here, so a screenshot has to show the tab.
  const shots = [];
  const w = await world({ cdp: { "Page.captureScreenshot": () => Promise.reject(new Error("no surface")) } });
  w.sw.chrome.tabs.captureVisibleTab = async () => {
    const before = w.active();
    await sleep(60);
    shots.push([before, w.active()]);
    if (shots.length === 1) throw new Error("capture failed");
    return "data:image/jpeg;base64,/9j/";
  };
  const [first, second] = await Promise.all([w.call(A, "take_screenshot"), w.call(B, "take_screenshot")]);
  assert.match(first.error, /capture failed/);
  assert.equal(second.error, undefined, JSON.stringify(second));
  assert.deepEqual(shots, [[w.a, w.a], [w.b, w.b]], "each photographed its own tab, undisturbed");
  assert.deepEqual(w.activated, [w.a, 1, w.b, 1]);
  assert.equal(w.active(), 1);
});

for (const [when, during] of [["before", "wait"], ["during", "capture"]]) {
  test(`a tab the user turns to ${when} the capture is not photographed, and stays in front`, async () => {
    const w = await world({ cdp: { "Page.captureScreenshot": () => Promise.reject(new Error("no surface")) } });
    const other = await w.sw.chrome.tabs.create({ url: "https://user.test/2" });
    const turn = () => w.sw.chrome.tabs.update(other.id, { active: true });
    const update = w.sw.chrome.tabs.update;
    let times; // how often the user turns away
    let shots = 0;
    w.sw.chrome.tabs.update = async (id, props) => {
      const r = await update(id, props);
      if (during === "wait" && id === w.a && times-- > 0) setTimeout(turn, 50);
      return r;
    };
    w.sw.chrome.tabs.captureVisibleTab = async () => {
      if (during === "wait") assert.equal(w.active(), w.a);
      shots++;
      if (during === "capture" && times-- > 0) await turn();
      return "data:image/jpeg;base64,/9j/";
    };
    times = 1;
    assert.equal((await w.call(A, "take_screenshot")).error, undefined, "tried once more");
    assert.equal(w.active(), other.id);
    shots = 0;
    times = 9;
    assert.match((await w.call(A, "take_screenshot")).error, /another tab was brought in front/);
    assert.equal(shots, during === "wait" ? 0 : 2);
    assert.equal(w.active(), other.id);
  });
}

// 6: a run started with wait:false can outlive its session.
test("a workflow run's screenshot is taken only of a tab its session still has", async () => {
  const w = await world({ cdp: { "Page.captureScreenshot": () => Promise.reject(new Error("no surface")) } });
  w.sw.chrome.tabs.captureVisibleTab = async () => "data:image/jpeg;base64,/9j/";
  const shoot = (tabId, owner) => w.sw.run(`_workflowScreenshot(${tabId}, ${JSON.stringify(owner)})`);
  assert.ok(await shoot(w.a, A));
  const runTab = (await w.sw.run(`_openWorkflowRunTab(${JSON.stringify(A)})`)).id;
  assert.ok(await shoot(runTab, A), "the tab a newTab run opened for itself");
  await w.sw.run(`AutoDOMTabGroup.disown(${JSON.stringify(A)}, ${w.a})`);
  w.activated.length = 0;
  await assert.rejects(shoot(w.a, A), /TAB_IN_USE/);
  assert.deepEqual(w.activated, []);
  assert.ok(await shoot(1, null), "the user's own run");

  // Nor where Chrome can photograph it without showing it.
  const hidden = await world({ cdp: { "Page.captureScreenshot": () => ({ data: "/9j/" }) } });
  const shootHidden = () => hidden.sw.run(`_workflowScreenshot(${hidden.a}, ${JSON.stringify(A)})`);
  assert.ok(await shootHidden());
  await hidden.sw.run(`AutoDOMTabGroup.disown(${JSON.stringify(A)}, ${hidden.a})`);
  await assert.rejects(shootHidden(), /TAB_IN_USE/);
});

test("switch_tab {focus:true} waits for the queue, and the tab stays shown", async () => {
  const w = await world({ cdp: { "Page.captureScreenshot": () => Promise.reject(new Error("no surface")) } });
  w.sw.chrome.tabs.captureVisibleTab = async () => {
    await sleep(100);
    assert.equal(w.active(), w.a);
    return "data:image/jpeg;base64,/9j/";
  };
  const shot = w.call(A, "take_screenshot");
  await sleep(200);
  const shown = await w.call(B, "switch_tab", { tabId: w.b, focus: true });
  assert.equal(shown.focused, true);
  assert.equal((await shot).error, undefined);
  assert.equal(w.active(), w.b);
});

test("a tab the session has lost by its turn is not brought forward", async () => {
  const w = await world();
  let letGo;
  const holding = w.sw.run("(p) => _withBrowserFocus(null, { id: 1 }, () => p)")(new Promise((r) => (letGo = r)));
  await sleep(20);
  const showing = w.call(A, "switch_tab", { tabId: w.a, focus: true });
  await sleep(30);
  await w.sw.run(`AutoDOMTabGroup.disown(${JSON.stringify(A)}, ${w.a})`);
  letGo();
  await holding;
  assert.deepEqual(await showing, usersTab(w.a));
  assert.equal(w.active(), 1);
});

// ── native dialogs ──────────────────────────────────────────────────────

test("a dialog on one session's tab, or on the user's, is not reported to another session and not answered by it", async () => {
  const w = await world({ cdp: { "Page.handleJavaScriptDialog": () => ({}) } });
  const { sw, call, a, b } = w;
  const sent = [];
  const { sendCommand } = sw.chrome.debugger;
  sw.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Page.handleJavaScriptDialog") sent.push(target.tabId);
    if (method === "Page.handleJavaScriptDialog" && target.tabId === b) throw new Error("No dialog is showing");
    return sendCommand(target, method, params);
  };
  await sw.run(`ensureDebugger(${a}).then(() => ensureDebugger(1))`);
  for (const tabId of [a, 1]) sw.chrome.debugger.onEvent.fire({ tabId }, "Page.javascriptDialogOpening", { type: "confirm", message: "SECRET?" });

  for (const tool of ["get_page_info", "list_tabs", "click"]) {
    const reply = JSON.stringify(await call(B, tool, tool === "click" ? { selector: "#go", observe: false } : {}));
    assert.equal(/DIALOG_OPEN|SECRET/.test(reply), false, `${tool}: ${reply}`);
  }
  const answer = await call(B, "handle_dialog", { action: "accept" });
  assert.match(answer.error, /No dialog is showing/);
  assert.equal(JSON.stringify(answer).includes("SECRET"), false);
  assert.deepEqual(await call(B, "handle_dialog", { action: "accept", tabId: a }), inUse(a));
  assert.deepEqual(await call(B, "handle_dialog", { action: "accept", tabId: 1 }), usersTab(1));
  assert.deepEqual(sent.filter((id) => id !== b), [], "only B's own tab was asked");

  // A sees its dialog, answers it and goes on; the user's stays.
  assert.equal((await call(A, "get_page_info")).dialog?.message, "SECRET?");
  assert.equal((await call(A, "handle_dialog", { action: "dismiss" })).success, true);
  assert.deepEqual(sent.filter((id) => id !== b), [a]);
  assert.equal(sw.run("_pendingDialogs.has(1)"), true);
});

// ── a tab that changes under its session (tab-guard.js) ─────────────────

// Something outside the session opens a page in its tab.
function navigatedFromOutside(w, tabId, url) {
  w.tabs.get(tabId).url = url;
  w.sw.chrome.webNavigation.onCommitted.fire({ tabId, frameId: 0, url, transitionType: "link", transitionQualifiers: [] });
}
const read = { tool: "wait_for_text", params: { ms: 60 } };

test("a batch ends where its tab was navigated, also with stopOnError:false, and the tab is the user's then", async () => {
  const w = await world();
  w.stub("wait_for_text");
  setTimeout(() => {
    // As if open_new_tab were long ago: what comes now is not its result.
    w.sw.run("_tabGuard").forget(w.a);
    w.sw.run("_tabGuard").expect(w.a, "https://a.test/");
    navigatedFromOutside(w, w.a, "https://elsewhere.test/");
  }, 90);
  const batch = w.call(A, "batch_actions", { stopOnError: false, actions: [read, read, read, read] });
  const other = w.call(B, "batch_actions", { actions: [read, read, read, read] });
  const r = await batch;
  assert.deepEqual([r.ok, r.code, r.stop, r.executed, r.skipped], [false, "TAB_NAVIGATED", true, 2, 2], JSON.stringify(r));
  assert.match(r.error, /the user opened \(https:\/\/elsewhere\.test\//);
  assert.equal((await other).executed, 4);
  assert.equal((await other).ok, true);
  assert.equal((await w.call(A, "wait_for_text")).tabId, null);
  assert.deepEqual(await w.call(A, "switch_tab", { tabId: w.a }), usersTab(w.a));
});

test("a closed tab is told once, then the session goes on without it", async () => {
  const w = await world();
  await w.sw.chrome.tabs.remove(w.a);
  const r = await w.call(A, "extract_text");
  assert.deepEqual([r.code, r.stop, r.from], ["TAB_CLOSED", true, "https://a.test/"], JSON.stringify(r));
  assert.equal((await w.call(A, "list_tabs")).error, undefined);
  assert.match((await w.call(A, "get_page_info")).error, /^NO_AUTODOM_TAB/);
  await w.open(A, "https://a.test/new");
  assert.equal((await w.call(A, "get_page_info")).code, undefined);
});

test("navigate after the tab closed opens a new one, but not in a script, which stops", async () => {
  const w = await world();
  await w.sw.chrome.tabs.remove(w.a);
  const url = "https://a.test/new";
  const inScript = plain((await w.sw.tool("navigate", { url }, A, { ...LATER, captureUndo: { runId: "run_1", seq: 2 } })).result);
  assert.deepEqual([inScript.code, inScript.stop], ["TAB_CLOSED", true], JSON.stringify(inScript));
  const fresh = await w.open(A, "https://a.test/3");
  await w.sw.chrome.tabs.remove(fresh);
  const alone = await w.call(A, "navigate", { url, waitUntil: "none" });
  assert.deepEqual([alone.error, alone.autoCreatedTab], [undefined, true], JSON.stringify(alone));
});

test("a batch whose tab is closed under it stops with TAB_CLOSED", async () => {
  const w = await world();
  w.stub("wait_for_text");
  setTimeout(() => w.sw.chrome.tabs.remove(w.a), 90);
  const r = await w.call(A, "batch_actions", { stopOnError: false, actions: [read, read, read, read] });
  assert.deepEqual([r.code, r.stop, r.executed], ["TAB_CLOSED", true, 3], JSON.stringify(r));
  assert.match(r.error, /\(https:\/\/a\.test\/\) was closed/);
});

test("closing its own tab is no surprise to a session, on its own or in a batch", async () => {
  const w = await world();
  await w.open(A, "https://a.test/2");
  const own = async () => (await w.call(A, "get_pinned_tab")).tabId;
  assert.equal((await w.call(A, "close_tab", { tabId: await own() })).success, true);
  assert.match((await w.call(A, "get_page_info")).error, /^NO_AUTODOM_TAB/);
  await w.call(A, "switch_tab", { tabId: w.a });
  const r = await w.call(A, "batch_actions", {
    actions: [{ tool: "close_tab", params: { tabId: w.a } }, { tool: "open_new_tab", params: { url: "https://a.test/3" } }, { tool: "list_tabs" }],
  });
  assert.equal(r.code, undefined, JSON.stringify(r));
  assert.equal(r.executed, 3, JSON.stringify(r));
});

test("a batch whose session is being released stops with SESSION_UNKNOWN", async () => {
  const w = await world();
  w.stub("wait_for_text");
  setTimeout(() => void w.sw.run("AutoDOMTabGroup").release(A, "idle"), 90);
  const r = await w.call(A, "batch_actions", { stopOnError: false, actions: [read, read, read, read] });
  assert.deepEqual([r.code, r.stop, r.executed], ["SESSION_UNKNOWN", true, 3], JSON.stringify(r));
  assert.equal(r.results[1].result.ran, "wait_for_text", "what was running when the release came keeps its result");
});

test("a client without a session is not stopped by a navigation, and still hears PINNED_TAB_GONE", async () => {
  const w = await world();
  w.stub("wait_for_text");
  const old = async (tool, params) => plain((await w.sw.tool(tool, params, "mcp_1")).result);
  const { tabId } = await old("open_new_tab", { url: "https://old.test/" });
  await old("wait_for_text", {});
  navigatedFromOutside(w, tabId, "https://elsewhere.test/");
  assert.equal((await old("wait_for_text", {})).tabId, tabId);
  await w.sw.chrome.tabs.remove(tabId);
  assert.equal((await old("wait_for_text", {})).error, "PINNED_TAB_GONE");
});

test("a page an adopted tab opens joins the session only right after the session acted there", async () => {
  const w = await world();
  w.stub("click");
  await w.call(A, "pin_tab", { tabId: 1 });
  const owns = (id) => w.sw.run("AutoDOMTabGroup").ownsTab(A, id);
  assert.equal(owns(w.addTab({ url: "https://user.test/new", openerTabId: 1 }).id), false, "the user opened it");
  await w.call(A, "click");
  assert.equal(owns(w.addTab({ url: "https://user.test/clicked", openerTabId: 1 }).id), true);
});

test("a tab the user dragged out of the group stays open when its session finishes", async () => {
  const groups = new Map(); // tabId -> its tab group
  const w = await world({
    noTabGroups: false,
    setup(c) {
      const get = c.tabs.get;
      let last = 0;
      c.tabs.group = async ({ tabIds, groupId = ++last }) => ((groups.set(tabIds[0], groupId), groupId));
      c.tabs.ungroup = async ([id]) => void groups.set(id, -1);
      c.tabs.get = async (id) => ({ ...(await get(id)), groupId: groups.get(id) ?? -1 });
    },
  });
  const kept = await w.open(A, "https://a.test/2");
  groups.set(kept, -1);
  const done = await w.call(A, "finish_session");
  assert.deepEqual(done.closed, [w.a], JSON.stringify(done));
  assert.equal(w.tabs.has(kept), true);
});

// As if A's last action were long ago, and then something outside opened a page.
function navigatedLater(w, tabId, url = "https://elsewhere.test/") {
  w.sw.run("_tabGuard").forget(tabId);
  w.sw.run("_tabGuard").expect(tabId, "https://a.test/");
  navigatedFromOutside(w, tabId, url);
}
const frame = (w, id, tool, params, runId) => w.sw.tool(tool, params, id, { ...LATER, ...(runId && { captureUndo: { runId, seq: 0 } }) }).then((r) => plain(r.result));

test("calls sent together with one that is stopped are all stopped, and nothing of them runs", async () => {
  for (const runId of ["run_1", undefined]) {
    const w = await world();
    w.stub("click");
    navigatedLater(w, w.a);
    const all = await Promise.all(["click", "click", "extract_text", "navigate"].map((tool) => frame(w, A, tool, { url: "https://a.test/x" }, runId)));
    assert.deepEqual(all.map((r) => r.code), Array(4).fill("TAB_NAVIGATED"), JSON.stringify(all));
    assert.ok(all.every((r) => r.stop && /elsewhere\.test/.test(r.error)));
    assert.deepEqual(w.log, []);
    assert.equal((await frame(w, A, "click", {}, runId)).code, runId && "TAB_NAVIGATED", "a later call of the same script is stopped, one of the agent's runs");
    assert.equal((await frame(w, A, "click", {}, "run_2")).ran, "click");
    assert.equal((await w.call(B, "list_tabs")).code, undefined);
  }
});

test("a script's calls queued behind TAB_CLOSED open no new tab", async () => {
  const w = await world();
  await w.sw.chrome.tabs.remove(w.a);
  const before = w.tabs.size;
  const all = await Promise.all(["extract_text", "navigate", "open_new_tab"].map((tool) => frame(w, A, tool, { url: "https://a.test/x" }, "run_1")));
  assert.deepEqual(all.map((r) => r.code), Array(3).fill("TAB_CLOSED"), JSON.stringify(all));
  assert.equal(w.tabs.size, before);
  assert.equal((await frame(w, A, "open_new_tab", { url: "https://a.test/x" }, "run_1")).code, "TAB_CLOSED");
  await w.open(A, "https://a.test/own");
});

test("run_cancel sent with a stopped call still does its work", async () => {
  const w = await world();
  navigatedLater(w, w.a);
  const [read, cancel] = await Promise.all([frame(w, A, "extract_text", {}), frame(w, A, "run_cancel", {})]);
  assert.equal(read.code, "TAB_NAVIGATED");
  assert.equal(cancel.code, undefined, JSON.stringify(cancel));
});

test("an action that waits for its target does not go on looking on a page something else opened", async () => {
  let looks = 0;
  const w = await world({ scripts: { _pageWfObserveAct: () => (looks++, { miss: true }), _pageWfRunAction: () => (looks++, { miss: true }) } });
  await w.call(A, "extract_text");
  const typed = { transitionType: "typed", transitionQualifiers: ["from_address_bar"] };
  const went = new Promise((r) => setTimeout(() => {
    w.tabs.get(w.a).url = "https://elsewhere.test/";
    w.sw.chrome.webNavigation.onCommitted.fire({ tabId: w.a, frameId: 0, url: "https://elsewhere.test/", ...typed });
    r(looks);
  }, 400));
  const r = await w.call(A, "fill_form", { timeout: 5000, fields: [{ selector: "#a", value: "1" }, { selector: "#b", value: "2" }] });
  assert.equal(r.code, "TAB_NAVIGATED", JSON.stringify(r));
  assert.ok(looks <= (await went) + 1, `looked ${looks} times`);
});

test("a session's workflow run in a tab of its own stops there too, and leaves that tab open", async () => {
  const w = await world();
  const before = new Set(w.tabs.keys());
  const workflow = { name: "Wait", steps: Array.from({ length: 5 }, () => ({ action: "wait", ms: 80 })) };
  const running = w.call(A, "workflow_run", { workflow, newTab: true });
  let own;
  for (let i = 0; i < 100 && !own; i++) {
    await sleep(5);
    own = [...w.tabs.keys()].find((id) => !before.has(id));
  }
  w.sw.run("_tabGuard").expect(own, "https://a.test/run");
  navigatedFromOutside(w, own, "https://elsewhere.test/");
  const r = await running;
  assert.deepEqual([r.ok, r.status, r.code, r.stop], [false, "failed", "TAB_NAVIGATED", true], JSON.stringify(r));
  assert.equal(w.tabs.has(own), true, "what the user opened there is not closed");
  assert.equal((await w.call(A, "list_tabs")).code, undefined);
  await w.call(A, "finish_session");
  assert.equal(w.tabs.has(own), true, "it is the user's");
});

test("reading a run that was stopped stops nothing, and a run in a tab of its own only the script that ran it", async () => {
  const w = await world();
  w.stub("click");
  const before = new Set(w.tabs.keys());
  const workflow = { name: "Wait", steps: Array.from({ length: 4 }, () => ({ action: "wait", ms: 60 })) };
  const running = frame(w, A, "workflow_run", { workflow, newTab: true }, "run_1");
  let own;
  for (let i = 0; i < 100 && !own; i++) {
    await sleep(5);
    own = [...w.tabs.keys()].find((id) => !before.has(id));
  }
  const queued = w.call(A, "click");
  w.sw.run("_tabGuard").expect(own, "https://a.test/run");
  navigatedFromOutside(w, own, "https://elsewhere.test/");
  const run = await running;
  assert.equal(run.code, "TAB_NAVIGATED", JSON.stringify(run));
  assert.equal((await queued).ran, "click", "the session's own tab is as it was");
  const [read, click] = await Promise.all([frame(w, A, "run_get", { runId: run.runId }, "run_2"), w.call(A, "click")]);
  assert.deepEqual([read.status, read.code, read.stop], ["failed", "TAB_NAVIGATED", undefined], JSON.stringify(read));
  assert.equal(click.ran, "click");
  assert.equal((await frame(w, A, "click", {}, "run_2")).ran, "click");
});

// ── never close, or navigate away, a page the user opened ───────────────

function userOpens(w, tabId, url = "https://user.test/mine") {
  w.tabs.get(tabId).url = url;
  w.sw.chrome.webNavigation.onCommitted.fire({ tabId, frameId: 0, url, transitionType: "typed", transitionQualifiers: ["from_address_bar"] });
}

test("a page the user opened in a session's tab: no call reaches it, and the session goes on in a new tab", async () => {
  const w = await world();
  await w.call(A, "get_page_info");
  userOpens(w, w.a);
  const first = await w.call(A, "navigate", { url: "https://a.test/next", waitUntil: "none" });
  assert.deepEqual([first.code, first.stop], ["TAB_NAVIGATED", true], JSON.stringify(first));
  for (const [tool, params] of [["close_tab", {}], ["close_tab", { force: true }], ["browser_tabs", { action: "close" }], ["switch_tab", {}]]) {
    assert.equal((await w.call(A, tool, { tabId: w.a, ...params })).code, "TAB_IN_USE", tool);
  }
  const next = await w.call(A, "navigate", { url: "https://a.test/next", waitUntil: "none" });
  assert.equal(next.autoCreatedTab, true, JSON.stringify(next));
  assert.notEqual(next.tabId, w.a);
  await w.call(A, "finish_session");
  assert.equal(w.tabs.get(w.a)?.url, "https://user.test/mine");
  assert.equal(w.tabs.has(next.tabId), false);
});

for (const how of ["by itself", "by a click of the session's"]) {
  test(`a tab that the session's page in front opened ${how}: an address the user types there is never navigated away`, async () => {
    const w = await world();
    await w.sw.chrome.tabs.update(w.a, { active: true });
    w.sw.chrome.tabs.onActivated.fire({ tabId: w.a, windowId: 1 });
    if (how !== "by itself") await w.call(A, "click", { selector: "#x", observe: false });
    const { id } = w.addTab({ url: "https://a.test/child", openerTabId: w.a });
    await sleep(500);
    assert.equal(w.sw.run(`AutoDOMTabGroup.staysPut(${id})`), true);
    assert.equal((await w.call(A, "switch_tab", { tabId: id })).error, undefined);
    userOpens(w, id);
    const told = await w.call(A, "navigate", { url: "https://a.test/next", waitUntil: "none" });
    assert.deepEqual([told.code, told.theirs], ["TAB_NAVIGATED", true], JSON.stringify(told));
    await w.call(A, "navigate", { url: "https://a.test/next", waitUntil: "none" });
    assert.equal(w.tabs.get(id).url, "https://user.test/mine");
    assert.equal((await w.call(A, "switch_tab", { tabId: id })).code, "TAB_IN_USE");
    await w.call(A, "finish_session");
    assert.equal(w.tabs.get(id).url, "https://user.test/mine");
  });
}

test("a tab the user opens from a lent page right after a call is theirs", async () => {
  const w = await world();
  await w.call(A, "pin_tab", { tabId: 1 });
  await w.call(A, "click", { selector: "#x", observe: false });
  w.sw.run("_tabGuard").userInput(1);
  const { id } = w.addTab({ url: "https://user.test/theirs", openerTabId: 1 });
  await sleep(500);
  assert.equal(w.sw.run(`AutoDOMTabGroup.clientOwning(${id})`), null);
  assert.equal((await w.call(A, "switch_tab", { tabId: id })).code, "TAB_IN_USE");
});

test("close_tab right as the user opens a page refuses, and stops nothing", async () => {
  const w = await world();
  await w.call(A, "get_page_info");
  w.sw.run("AutoDOMTabGroup").configure({ usersPage: async () => true });
  const r = await w.call(A, "close_tab", { tabId: w.a, force: true });
  assert.match(r.error, /the user opened/);
  assert.deepEqual([r.stop, w.tabs.has(w.a)], [undefined, true]);
});

test("a tab the user lent is never closed: close_tab {force:true} and close_popup hand it back", async () => {
  const w = await world();
  await w.call(A, "pin_tab", { tabId: 1 });
  assert.equal((await w.call(A, "close_tab", { tabId: 1, force: true })).restoredTabId, 1);
  await w.call(A, "pin_tab", { tabId: 2 });
  assert.deepEqual((await w.call(A, "close_popup", { windowId: 2 })).restoredTabIds, [2]);
  assert.deepEqual([w.tabs.has(1), w.tabs.has(2)], [true, true]);
});

test("a popup of the session's in which the user opened a page is not closed", async () => {
  const w = await world();
  const popup = w.openPopup("https://a.test/popup", w.a);
  await sleep(20);
  await w.call(A, "switch_to_popup", { windowId: popup.windowId });
  await w.call(A, "get_page_info");
  userOpens(w, popup.id);
  const codes = [];
  for (let i = 0; i < 2; i++) codes.push((await w.call(A, "close_popup", { windowId: popup.windowId })).code);
  assert.deepEqual(codes, ["TAB_NAVIGATED", "TAB_IN_USE"]);
  assert.equal(w.tabs.has(popup.id), true);
});

test("a client without a session: its tab stays too, once the user opened a page in it", async () => {
  const w = await world();
  const old = async (tool, params) => plain((await w.sw.tool(tool, params, "mcp_1")).result);
  const { tabId } = await old("open_new_tab", { url: "https://old.test/" });
  const { tabId: other } = await old("open_new_tab", { url: "https://old.test/2" });
  await old("switch_tab", { tabId });
  await old("get_page_info", {});
  userOpens(w, tabId);
  assert.match((await old("get_page_info", {})).error, /^NO_AUTODOM_TAB/, "it just has no tab");
  assert.equal((await old("close_tab", { tabId, force: true })).code, "TAB_IN_USE");
  const next = await old("navigate", { url: "https://old.test/3", waitUntil: "none" });
  assert.equal(next.autoCreatedTab, true, JSON.stringify(next));
  await old("finish_session", {});
  assert.deepEqual([w.tabs.has(tabId), w.tabs.has(other)], [true, false]);
});

test("a workflow run does not close its own tab when the user opened a page in it", async () => {
  const w = await world();
  for (const id of [A, "mcp_1"]) {
    const before = new Set(w.tabs.keys());
    const workflow = { name: "Wait", steps: [{ action: "wait", ms: 150 }] };
    const running = w.sw.tool("workflow_run", { workflow, newTab: true }, id, id === A ? LATER : {});
    let own;
    for (let i = 0; i < 100 && !own; i++) {
      await sleep(5);
      own = [...w.tabs.keys()].find((t) => !before.has(t));
    }
    w.sw.run("_tabGuard").expect(own, "https://a.test/run");
    userOpens(w, own);
    await running;
    assert.equal(w.tabs.has(own), true, id);
  }
});

test("a release that a new worker finishes leaves open a tab that shows another site by now", async () => {
  const kept = {};
  const store = (c) => (c.storage.local.set = async (o) => void Object.assign(kept, structuredClone(o)));
  const w = await world({ setup: store });
  const own = await w.open(A, "https://a.test/2");
  await w.call(A, "get_page_info");
  w.sw.run("AutoDOMTabGroup").beginCall(A); // holds the release up until the worker is gone
  void w.sw.run("AutoDOMTabGroup").release(A, "finish_session");
  await sleep(30);
  w.tabs.get(w.a).url = "https://user.test/mine";
  const again = loadSw({ noTabGroups: true, local: kept, session: { __autodom_sessions_run: kept.__autodom_sessions.run }, setup: (c) => (w.setup(c), store(c)) });
  await again.run("AutoDOMTabGroup").ready();
  for (let i = 0; i < 200 && (w.tabs.has(own) || again.run("AutoDOMTabGroup").clientOwning(w.a) !== null); i++) await sleep(20);
  assert.deepEqual([w.tabs.has(w.a), w.tabs.has(own)], [true, false]);
});

test("the slow end of a hand-over: the session has no tab from the first moment", async () => {
  const w = await world();
  await w.call(A, "get_page_info");
  w.sw.run("AutoDOMTabGroup").onGiveBack(() => sleep(1500));
  userOpens(w, w.a);
  await sleep(150);
  assert.equal(w.sw.run("AutoDOMTabGroup").clientOwning(w.a), A, "it is still on its way");
  assert.equal((await w.call(A, "navigate", { url: "https://a.test/1", waitUntil: "none" })).code, "TAB_NAVIGATED");
  const second = await w.call(A, "navigate", { url: "https://a.test/2", waitUntil: "none" });
  assert.equal(second.autoCreatedTab, true, JSON.stringify(second));
  assert.deepEqual(await w.call(A, "switch_tab", { tabId: w.a }), usersTab(w.a));
  assert.equal(w.tabs.get(w.a).url, "https://user.test/mine");
});

test("the mark outlives the worker: for a client without a session, and for a release that was half done", async () => {
  for (const client of ["mcp_1", A]) {
    const kept = {};
    const store = (c) => (c.storage.local.set = async (o) => void Object.assign(kept, structuredClone(o)));
    const w = await world({ setup: store });
    const fields = client === A ? LATER : {};
    const { tabId } = (await w.sw.tool("open_new_tab", { url: "https://old.test/" }, client, fields)).result;
    await w.sw.tool("get_page_info", {}, client, fields);
    const Tab = w.sw.run("AutoDOMTabGroup");
    if (client === A) {
      Tab.beginCall(A); // holds it up until the worker is gone
      void Tab.release(A, "finish_session");
    } else {
      Tab.onGiveBack(() => new Promise(() => {}));
    }
    userOpens(w, tabId);
    w.sw.chrome.tabs.onUpdated.fire(tabId, { url: "https://user.test/mine" }, { ...w.tabs.get(tabId) });
    await sleep(200);
    await Tab.saved(); // the page the user opened is the one that is stored now
    const again = loadSw({ noTabGroups: true, local: kept, session: { __autodom_sessions_run: kept.__autodom_sessions.run }, setup: (c) => (w.setup(c), store(c)) });
    const Again = again.run("AutoDOMTabGroup");
    await Again.ready();
    if (client !== A) await Again.release(client, "finish_session");
    for (let i = 0; i < 100 && Again.clientOwning(tabId) !== null; i++) await sleep(20);
    assert.equal(w.tabs.get(tabId)?.url, "https://user.test/mine", client);
  }
});

test("a workflow run's clean-up leaves the tab to a release that has begun", async () => {
  const w = await world();
  const Tab = w.sw.run("AutoDOMTabGroup");
  Tab.beginCall(A);
  void Tab.release(A, "finish_session");
  await sleep(20);
  userOpens(w, w.a);
  await sleep(150);
  await w.sw.run("_closeRunTab")(w.a);
  assert.equal(w.tabs.has(w.a), true);
});

test("a tab the user opens from the session's page is not what wait_for_new_tab waits for", async () => {
  const w = await world();
  await w.call(A, "get_page_info");
  w.tabs.get(w.a).active = true;
  w.sw.run("_tabGuard").forget(w.a);
  w.sw.run("_tabGuard").expect(w.a, "https://a.test/");
  const waiting = w.call(A, "wait_for_new_tab", { timeout: 600 });
  await sleep(100);
  w.sw.run("_tabGuard").userInput(w.a);
  const mine = w.addTab({ url: "https://user.test/child", openerTabId: w.a });
  assert.match((await waiting).error, /No new tab/);
  await w.call(A, "finish_session");
  assert.equal(w.tabs.has(mine.id), true);
});

test("while the user has taken the tab over, or shows a workflow, their pages are the session's", async () => {
  for (const [start, end] of [
    [(w) => w.sw.run("_setTakeover")(w.a, true), (w) => w.sw.run("_setTakeover")(w.a, false)],
    [(w) => w.call(A, "workflow_record_start"), (w) => w.call(A, "workflow_record_stop")],
  ]) {
    const w = await world();
    await w.call(A, "get_page_info");
    await start(w);
    userOpens(w, w.a);
    await sleep(150);
    await end(w);
    assert.equal(w.sw.run("AutoDOMTabGroup").ownsTab(A, w.a), true);
    assert.equal((await w.call(A, "get_page_info")).code, undefined);
    userOpens(w, w.a, "https://user.test/after");
    await sleep(150);
    assert.equal(w.sw.run("AutoDOMTabGroup").ownsTab(A, w.a), false, "afterwards the rule is back");
  }
});

test("a release leaves the user a tab they have taken over, or in which they show a workflow", async () => {
  for (const [start, reason] of [
    [(w) => w.sw.run("_setTakeover")(w.a, true), "finish_session"],
    [(w) => w.sw.run("_setTakeover")(w.a, true), "idle"],
    [(w) => w.call(A, "workflow_record_start"), "finish_session"],
  ]) {
    const w = await world();
    const other = await w.open(A, "https://a.test/2");
    await w.call(A, "switch_tab", { tabId: w.a });
    await w.call(A, "get_page_info");
    await start(w);
    userOpens(w, w.a);
    await sleep(150);
    await w.sw.run("AutoDOMTabGroup").release(A, reason);
    assert.deepEqual([w.tabs.get(w.a)?.url, w.tabs.has(other)], ["https://user.test/mine", false], reason);
  }
});

test("finish_session right after the user opened a page ends the session and says which tab stays", async () => {
  const w = await world();
  const other = await w.open(A, "https://a.test/2");
  await w.call(A, "switch_tab", { tabId: w.a });
  await w.call(A, "get_page_info");
  userOpens(w, w.a);
  await sleep(150);
  const done = await w.call(A, "finish_session");
  assert.deepEqual([done.finished, done.closed, done.usersPages, done.code], [true, [other], [w.a], undefined], JSON.stringify(done));
  assert.equal((await w.call(A, "list_tabs")).code, "SESSION_UNKNOWN");
});

test("a tab left open because it was taken over is reported as that", async () => {
  const w = await world();
  await w.sw.run("_setTakeover")(w.a, true);
  const done = await w.call(A, "finish_session");
  assert.deepEqual([done.takenOver, done.usersPages], [[w.a], undefined], JSON.stringify(done));
  const again = await world();
  await again.sw.run("_setTakeover")(again.a, true);
  await again.sw.run("_setTakeover")(again.a, false);
  assert.deepEqual((await again.call(A, "finish_session")).closed, [again.a], "handed back");
});
