// Loads the real service worker in a vm sandbox with a stub `chrome` and a
// scripted page, to check that action tools attach page_changes: what is
// reported, when the wait ends, when the observer is skipped, and what
// happens when a native dialog blocks the page. The
// page-side half is checked in a real DOM by
// tests/fixtures/observe/lib-harness.html.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import vm from "node:vm";

const HERE = { site: "crm.test", tabId: 1 }; // the page a held call was approved for

const here = dirname(fileURLToPath(import.meta.url));
const bgDir = resolve(here, "../extension/background");
const swSrc = readFileSync(resolve(bgDir, "service-worker.js"), "utf8");

function autoStub() {
  const fn = function () {
    const cb = arguments[arguments.length - 1];
    if (typeof cb === "function") setTimeout(() => cb(undefined), 0);
    return Promise.resolve(undefined);
  };
  return new Proxy(fn, {
    get(target, prop) {
      if (prop === "then") return undefined;
      if (prop === "addListener" || prop === "removeListener") return () => {};
      if (prop === "hasListener") return () => false;
      if (!(prop in target)) target[prop] = autoStub();
      return target[prop];
    },
  });
}

function event() {
  const listeners = [];
  return {
    listeners,
    addListener: (fn) => listeners.push(fn),
    removeListener: (fn) => {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    hasListener: (fn) => listeners.includes(fn),
    fire: (...args) => listeners.slice().forEach((fn) => fn(...args)),
  };
}

class FakeWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  constructor() {
    this.readyState = 1;
    this.sent = [];
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  close() {}
}

// `page` scripts the tab: what the action returns, what the observer
// reports, and a hook that runs while the action is in flight.
function loadSw(page = {}) {
  const tabs = new Map([[1, { id: 1, windowId: 1, active: true, url: "https://crm.test/lead/7", title: "Lead", status: "complete" }]]);
  const calls = [];
  const area = () => ({
    get: (_k, cb) => {
      if (typeof cb === "function") setTimeout(() => cb({}), 0);
      return Promise.resolve({});
    },
    set: (_o, cb) => {
      if (typeof cb === "function") setTimeout(cb, 0);
      return Promise.resolve();
    },
    remove: () => Promise.resolve(),
  });
  const chrome = autoStub();
  chrome.storage = { local: area(), session: area(), onChanged: event() };
  chrome.runtime = autoStub();
  chrome.runtime.getManifest = () => ({ version: "7.3.0", manifest_version: 3 });
  chrome.runtime.getURL = (p) => `chrome-extension://test/${p}`;
  chrome.runtime.lastError = undefined;
  chrome.runtime.onMessage = event();
  chrome.webNavigation.onCreatedNavigationTarget = event();
  chrome.webRequest = { onBeforeRequest: event(), onCompleted: event(), onErrorOccurred: event() };
  chrome.webNavigation.onCreatedNavigationTarget = event();
  const cdp = [];
  const detached = [];
  chrome.debugger = {
    onEvent: event(),
    onDetach: event(),
    attach: async () => {},
    detach: async () => {
      detached.push(Date.now());
    },
    sendCommand: async (_target, method, params) => {
      cdp.push({ method, params });
      if (method === "Page.handleJavaScriptDialog" && !page.cdp?.[method]) chrome.debugger.onEvent.fire({ tabId: 1 }, "Page.javascriptDialogClosed", {});
      if (page.cdp?.[method]) return page.cdp[method](params, chrome);
      return {};
    },
  };
  chrome.tabs = autoStub();
  Object.assign(chrome.tabs, {
    onUpdated: event(),
    onActivated: event(),
    onCreated: event(),
    onRemoved: event(),
    async get(id) {
      if (!tabs.has(id)) throw new Error(`No tab with id: ${id}`);
      return { ...tabs.get(id) };
    },
    async query() {
      return [...tabs.values()].map((t) => ({ ...t }));
    },
    sendMessage: () => Promise.resolve(),
  });
  const armedAt = { t: 0 };
  chrome.scripting = {
    async executeScript({ func, args }) {
      calls.push(func.name);
      switch (func.name) {
        case "_pageWfObserveArm":
          if (page.arming) await page.arming();
          armedAt.t = Date.now();
          return [{ result: { ok: true } }];
        case "_pageWfRunAction":
        case "_pageWfObserveAct": {
          const fused = func.name === "_pageWfObserveAct";
          if (fused) armedAt.t = Date.now();
          if (page.duringAction) await page.duringAction({ chrome, tabs });
          const res = page.action || { ok: true, via: "document", tag: "BUTTON", text: "Save" };
          return [{ result: fused ? { ...res, armed: !!(res.ok || res.needsContext) } : res }];
        }
        case "_pageWfObserveCollect": {
          const idleMs = page.idleMs ? page.idleMs(Date.now() - armedAt.t) : 1000;
          if (!args[0] || (args[0] === "ifQuiet" && idleMs < args[1])) {
            return [{ result: { ok: true, idleMs, mutations: 0 } }];
          }
          return [{ result: { ok: true, idleMs: 1000, mutations: 0, changes: structuredClone(page.changes || {}) } }];
        }
        default:
          if (page.blocked === true || page.blocked?.()) await new Promise(() => {});
          return [{ result: { ok: true } }];
      }
    },
  };
  const ctx = {
    chrome,
    console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    queueMicrotask,
    AbortController,
    AbortSignal,
    URL,
    TextEncoder,
    TextDecoder,
    structuredClone,
    crypto: globalThis.crypto,
    fetch: () => Promise.reject(new Error("no network in tests")),
    navigator: { userAgent: "node" },
    WebSocket: FakeWebSocket,
    Blob,
    btoa,
    atob,
  };
  ctx.globalThis = ctx;
  ctx.self = ctx;
  ctx.importScripts = (...files) => {
    for (const f of files) vm.runInContext(readFileSync(resolve(bgDir, f), "utf8"), ctx, { filename: f });
  };
  vm.createContext(ctx);
  vm.runInContext(swSrc, ctx, { filename: "service-worker.js" });
  const ws = new FakeWebSocket();
  vm.runInContext("ws = __ws; isConnected = true;", Object.assign(ctx, { __ws: ws }));
  let seq = 0;
  // extra: more fields of the TOOL_CALL frame.
  const tool = async (name, params, extra = {}) => {
    const id = `c${++seq}`;
    const t0 = Date.now();
    vm.runInContext("_onWsConn_TOOL_CALL(__msg)", Object.assign(ctx, { __msg: { type: "TOOL_CALL", id, clientId: "codex", tool: name, params, ...extra } }));
    const end = Date.now() + 8000;
    while (Date.now() < end) {
      const r = ws.sent.find((m) => m.type === "TOOL_RESULT" && m.id === id);
      if (r) {
        delete r.result?.__private; // the server takes it off
        return { result: r.result, ms: Date.now() - t0 };
      }
      await new Promise((r2) => setTimeout(r2, 5));
    }
    throw new Error(`no TOOL_RESULT for ${name}`);
  };
  const run = (code) => vm.runInContext(code, ctx);
  return { chrome, tabs, calls, cdp, detached, tool, run };
}

async function ready(page) {
  const sw = loadSw(page);
  await new Promise((r) => setTimeout(r, 20));
  const pinned = await sw.tool("pin_tab", { tabId: 1 });
  assert.equal(pinned.result.pinned, true, JSON.stringify(pinned.result));
  sw.calls.length = 0;
  return sw;
}

const MODAL = {
  overlays: [
    {
      change: "opened",
      kind: "dialog",
      label: "Duplicate lead",
      text: "A lead with this email exists.",
      modal: true,
      buttons: [{ ref: "@e41", label: "Merge" }],
    },
  ],
};

test("an action that changes nothing has no page_changes and settles fast", async () => {
  const sw = await ready();
  const { result, ms } = await sw.tool("click", { selector: "#save" });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal("page_changes" in result, false);
  assert.ok(ms < 300, `settled quickly (${ms}ms)`);
  // Two injections in all: arm + act in one, probe + collect in one.
  assert.deepEqual(sw.calls.filter((n) => n.startsWith("_pageWf")), [
    "_pageWfObserveAct",
    "_pageWfObserveCollect",
  ]);
});

test("a ref click is two injections too", async () => {
  const sw = await ready({ action: { ok: true, via: "document", tag: "BUTTON" } });
  const { result } = await sw.tool("click", { ref: "@e3" });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual(sw.calls.filter((n) => n.startsWith("_pageWf")), ["_pageWfObserveAct", "_pageWfObserveCollect"]);
});

test("snapshotAfter: the snapshot rides back on the action's result, after it settled", async () => {
  const sw = await ready({ changes: MODAL });
  const { result } = await sw.tool("click", { selector: "#save", snapshotAfter: true });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.match(result.__snapshot.snapshot, /^Page: Lead/);
  assert.equal(result.__snapshot.url, "https://crm.test/lead/7");
  assert.ok(sw.calls.indexOf("_pageWfCandidates") > sw.calls.lastIndexOf("_pageWfObserveCollect"), "taken after the page settled");
  const failed = await ready({ action: { ok: false, error: "Invalid selector: !!" } });
  const miss = await failed.tool("click", { selector: "!!", snapshotAfter: true });
  assert.equal("__snapshot" in miss.result, false, "a failed action has no snapshot");
});

test("settle time is counted for diagnostics, and the policy check's tab read is reused", async () => {
  const sw = await ready();
  let gets = 0;
  const get = sw.chrome.tabs.get;
  sw.chrome.tabs.get = async (id) => (gets++, get(id));
  await sw.tool("get_page_info", {});
  const plain = gets;
  assert.ok(plain >= 1);
  const before = sw.run("_swCostSnapshot().settle.count");
  await sw.tool("click", { selector: "#save" });
  assert.equal(sw.run("_swCostSnapshot().settle.count"), before + 1);
  // A held call's tab is read again, not taken from a stale hand-over.
  sw.run("globalThis.__ctx = { tabId: 1, _preTab: { tab: { id: 1, url: 'https://old.test/' }, at: Date.now() - 5000 } }");
  gets = 0;
  await sw.run("handleToolCall('get_page_info', {}, 'x', globalThis.__ctx)");
  assert.ok(gets >= 1, "stale hand-over ignored");
  assert.equal(sw.run("'_preTab' in globalThis.__ctx"), false);
});

test("a loaded page in AutoDOM's own group gets the page library early; a user's page does not", async () => {
  const sw = await ready();
  sw.run("globalThis.__owned = false; globalThis.AutoDOMTabGroup.isOwnedByAnyClient = () => globalThis.__owned");
  sw.chrome.tabs.onUpdated.fire(1, { status: "complete" }, {});
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(sw.calls.includes("_pageWfLib"), false, "not a tab AutoDOM opened");
  sw.run("globalThis.__owned = true");
  sw.chrome.tabs.onUpdated.fire(1, { status: "loading" }, {});
  sw.chrome.tabs.onUpdated.fire(1, { status: "complete" }, {});
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(sw.calls.filter((n) => n === "_pageWfLib"), ["_pageWfLib"]);
});

test("an action in a frame arms the top document before it runs", async () => {
  const sw = await ready();
  await sw.tool("click", { selector: "#save", frameId: 4 });
  const wf = sw.calls.filter((n) => n.startsWith("_pageWf"));
  assert.ok(wf.indexOf("_pageWfObserveArm") >= 0 && wf.indexOf("_pageWfObserveArm") < wf.indexOf("_pageWfRunAction"), wf.join());
});

test("a tool that does not act through the page library is armed first", async () => {
  const sw = await ready();
  await sw.tool("click_by_index", { index: 1 });
  assert.equal(sw.calls.filter((name) => !/Opens$/.test(name))[0], "_pageWfObserveArm", sw.calls.join());
});

test("fill_form arms once, with its first field", async () => {
  const sw = await ready();
  const { result } = await sw.tool("fill_form", { fields: [{ selector: "#a", value: "1" }, { selector: "#b", value: "2" }] });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual(sw.calls.filter((n) => n.startsWith("_pageWf")), [
    "_pageWfObserveAct",
    "_pageWfRunAction",
    "_pageWfObserveCollect",
  ]);
});

test("a dialog opened by the action is reported with its buttons", async () => {
  const sw = await ready({ changes: MODAL });
  const { result } = await sw.tool("click", { selector: "#save" });
  assert.equal(result.success, true);
  assert.equal(result.page_changes.overlays[0].label, "Duplicate lead");
  assert.equal(result.page_changes.overlays[0].buttons[0].ref, "@e41");
  assert.equal(typeof result.page_changes.waited_ms, "number");
  assert.equal("settled" in result.page_changes, false);
});

test("waits for a request the action started before reading the page", async () => {
  const sw = await ready({
    changes: MODAL,
    duringAction: ({ chrome }) => {
      chrome.webRequest.onBeforeRequest.fire({ requestId: "r1" });
      setTimeout(() => chrome.webRequest.onCompleted.fire({ requestId: "r1" }), 250);
    },
  });
  const always = sw.chrome.webRequest.onBeforeRequest.listeners.length; // the worker's own
  const { result, ms } = await sw.tool("click", { selector: "#save" });
  assert.ok(ms >= 250, `waited for the save (${ms}ms)`);
  assert.ok(ms < 900, `did not wait for the cap (${ms}ms)`);
  assert.equal(result.page_changes.overlays[0].kind, "dialog");
  assert.equal(sw.chrome.webRequest.onBeforeRequest.listeners.length, always, "request listeners removed");
});

test("a request that never finishes ends at the cap and is flagged", async () => {
  const sw = await ready({
    duringAction: ({ chrome }) => chrome.webRequest.onBeforeRequest.fire({ requestId: "poll" }),
  });
  const { result, ms } = await sw.tool("click", { selector: "#save", observe: 300 });
  assert.ok(ms >= 300 && ms < 900, `stopped at the caller's cap (${ms}ms)`);
  assert.equal(result.page_changes.pending_requests, 1);
  assert.equal(result.page_changes.settled, false);
});

test("a page that never goes quiet stops early and says it has not settled", async () => {
  const sw = await ready({ changes: MODAL, idleMs: () => 0 });
  const { result, ms } = await sw.tool("click", { selector: "#save" });
  assert.ok(ms >= 400 && ms < 1000, `bounded on a busy page (${ms}ms)`);
  assert.equal(result.page_changes.settled, false);
});

test("a tab opened by the action is reported", async () => {
  const sw = await ready({
    duringAction: ({ chrome, tabs }) => {
      tabs.set(9, { id: 9, windowId: 1, openerTabId: 1, url: "https://crm.test/print", title: "Print", status: "complete" });
      // Chromium names the tab in front as the opener of the user's own tabs too.
      tabs.set(10, { id: 10, windowId: 1, openerTabId: 1, url: "https://other.test/", title: "Unrelated", status: "complete" });
      tabs.set(11, { id: 11, windowId: 1, url: "https://other.test/new", title: "The user's", status: "complete" });
      for (const id of [9, 10, 11]) chrome.tabs.onCreated.fire({ id });
      chrome.webNavigation.onCreatedNavigationTarget.fire({ tabId: 9, sourceTabId: 1, url: "https://crm.test/print" });
    },
  });
  const standing = sw.chrome.tabs.onCreated.listeners.length;
  const { result } = await sw.tool("click", { selector: "#print" });
  assert.deepEqual(result.page_changes.new_tabs, [{ tabId: 9, url: "https://crm.test/print", title: "Print" }]);
  assert.equal(sw.chrome.tabs.onCreated.listeners.length, standing, "the observer's tab listener is removed");
});

test("a URL change the page did not report is still reported", async () => {
  const sw = await ready({
    duringAction: ({ tabs }) => {
      tabs.get(1).url = "https://crm.test/lead/8";
    },
  });
  const { result } = await sw.tool("click", { selector: "#next" });
  assert.equal(result.page_changes.navigation.from, "https://crm.test/lead/7");
  assert.equal(result.page_changes.navigation.to, "https://crm.test/lead/8");
});

test("observe:false skips the observer", async () => {
  const sw = await ready({ changes: MODAL });
  const { result } = await sw.tool("click", { selector: "#save", observe: false });
  assert.equal(result.success, true);
  assert.equal("page_changes" in result, false);
  assert.equal(sw.calls.some((n) => n.startsWith("_pageWfObserve")), false);
});

test("a failed action reports no page_changes", async () => {
  const sw = await ready({ changes: MODAL, action: { ok: false, error: "Invalid selector: !!" } });
  const { result } = await sw.tool("click", { selector: "!!" });
  assert.match(result.error, /Invalid selector/);
  assert.equal("page_changes" in result, false);
});

test("read-only calls are not observed", async () => {
  const sw = await ready({ changes: MODAL });
  await sw.tool("shadow_interact", { hostSelector: "#h", selector: "#x", action: "query" });
  await sw.tool("get_page_info", {});
  assert.equal(sw.calls.some((n) => n.startsWith("_pageWfObserve")), false);
});

const never = () => new Promise(() => {});
const openDialog = (chrome, type, message) =>
  chrome.debugger.onEvent.fire({ tabId: 1 }, "Page.javascriptDialogOpening", { type, message });

test("a native dialog opened by the action returns at once and gates other tools", async () => {
  const sw = await ready({
    duringAction: ({ chrome }) => {
      openDialog(chrome, "confirm", "Delete this lead?");
      return never(); // the page is blocked: the injected script never returns
    },
  });
  sw.run("_debuggerAttached.add(1)"); // a session another feature already holds
  const { result, ms } = await sw.tool("click", { selector: "#delete" });
  assert.ok(ms < 500, `did not wait for the tool timeout (${ms}ms)`);
  assert.equal(result.success, true);
  assert.equal(result.interrupted, "dialog");
  assert.deepEqual(result.page_changes.dialog, { type: "confirm", message: "Delete this lead?" });

  const blocked = await sw.tool("get_page_info", {});
  assert.equal(blocked.result.error, "DIALOG_OPEN");
  assert.equal(blocked.result.dialog.message, "Delete this lead?");
  assert.ok(blocked.ms < 200, `answered without touching the page (${blocked.ms}ms)`);

  const handled = await sw.tool("handle_dialog", { action: "dismiss" });
  assert.equal(handled.result.success, true, JSON.stringify(handled.result));
  assert.equal(handled.result.dialog.type, "confirm");
  assert.equal(sw.cdp.find((c) => c.method === "Page.handleJavaScriptDialog").params.accept, false);

  const after = await sw.tool("get_page_info", {});
  assert.notEqual(after.result.error, "DIALOG_OPEN");
});

test("a dialog that opens while the page settles is reported on the same result", async () => {
  const sw = await ready({
    duringAction: ({ chrome }) => {
      chrome.webRequest.onBeforeRequest.fire({ requestId: "save" });
      setTimeout(() => openDialog(chrome, "alert", "Saved with warnings"), 120);
    },
  });
  sw.run("_debuggerAttached.add(1)");
  const { result, ms } = await sw.tool("click", { selector: "#save" });
  assert.ok(ms >= 120 && ms < 800, `returned when the dialog opened (${ms}ms)`);
  assert.equal(result.success, true);
  assert.equal(result.page_changes.dialog.message, "Saved with warnings");
});

test("a dialog's hint does not take the place of the tool's own", async () => {
  const sw = await ready({
    duringAction: ({ chrome }) => {
      chrome.webRequest.onBeforeRequest.fire({ requestId: "save" });
      setTimeout(() => openDialog(chrome, "alert", "Saved"), 120);
    },
  });
  sw.run("_debuggerAttached.add(1)");
  sw.run(`TOOL_HANDLERS.set("click", ((click) => async (...args) => ({ ...(await click(...args)), hint: "The element is covered." }))(TOOL_HANDLERS.get("click")))`);
  const { result } = await sw.tool("click", { selector: "#save" });
  assert.equal(result.page_changes.dialog?.message, "Saved", JSON.stringify(result));
  assert.match(result.hint, /A native dialog is open.*The element is covered\./);

});

// chrome.debugger as Chromium 159 has it: Page.enable gets no answer while a dialog
// is open, and only a session that enabled Page before knows the dialog.
function dialogBrowser() {
  const page = { open: false, known: false, enabled: false, log: [] };
  page.cdp = {
    "Page.enable": () => {
      page.log.push("Page.enable");
      if (page.open) return never();
      page.enabled = true;
      return {};
    },
    "Page.handleJavaScriptDialog": (_params, chrome) => {
      if (!page.known) throw new Error('{"code":-32602,"message":"No dialog is showing"}');
      page.open = page.known = false;
      chrome.debugger.onEvent.fire({ tabId: 1 }, "Page.javascriptDialogClosed", {});
      return {};
    },
  };
  page.ask = (chrome, message) => {
    page.open = true;
    page.known = page.enabled;
    if (page.known) openDialog(chrome, "confirm", message);
    return never();
  };
  page.duringAction = ({ chrome }) => page.ask(chrome, "sure?");
  return page;
}
// The tab is AutoDOM's own, and a detach ends what the session had enabled.
async function ownTab(page) {
  const sw = await ready(page);
  sw.run("AutoDOMTabGroup.isOwnedByAnyClient = (id) => id === 1");
  const { detach } = sw.chrome.debugger;
  sw.chrome.debugger.detach = async (target) => {
    page.log.push("detach");
    page.enabled = page.known = false;
    return detach(target);
  };
  return sw;
}

test("handle_dialog enables nothing first: that would wait for the dialog itself", async () => {
  const page = dialogBrowser();
  const sw = await ownTab(page);
  assert.equal((await sw.tool("click", { selector: "#delete" })).result.interrupted, "dialog");
  const { result, ms } = await sw.tool("handle_dialog", { action: "accept" });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.ok(ms < 500, `${ms} ms`);
  assert.deepEqual(page.log, ["Page.enable"]);
});

test("after a capture was stopped the tab is watched for dialogs again", async () => {
  for (const tool of ["get_console_logs", "get_network_requests"]) {
    const page = dialogBrowser();
    const { duringAction } = page;
    page.duringAction = null;
    const sw = await ownTab(page);
    await sw.tool("click", { selector: "#save" });
    await sw.tool(tool, {});
    await sw.tool(tool, { stop: true });
    assert.deepEqual(page.log, ["Page.enable", "detach"], tool);
    assert.deepEqual([sw.run("_dialogWatchTabs.size"), sw.run("_debuggerHolds.size")], [0, 0], tool);
    page.duringAction = duringAction;
    const { result } = await sw.tool("click", { selector: "#delete" });
    assert.equal(result.page_changes?.dialog?.message, "sure?", `${tool}: ${JSON.stringify(result)}`);
    assert.equal((await sw.tool("handle_dialog", { action: "accept" })).result.success, true, tool);
  }
});

test("a session is not ended while a dialog is open: no other session could answer it", async () => {
  const page = dialogBrowser();
  const sw = await ownTab(page);
  await sw.tool("click", { selector: "#delete" });
  await sw.run("detachDebuggerSafe(1, { force: true })"); // as har_stop does, which runs while a dialog is open
  assert.deepEqual(page.log, ["Page.enable"]);
  assert.equal((await sw.tool("handle_dialog", { action: "accept" })).result.success, true);
  assert.equal((await sw.tool("click", { selector: "#delete" })).result.interrupted, "dialog", "and it still watches the tab");
});

test("a dialog from before AutoDOM watched the tab: a clear error, not a hang", async () => {
  const page = dialogBrowser();
  page.blocked = true;
  const sw = await ownTab(page);
  page.ask(sw.chrome, "early");
  const handled = await sw.tool("handle_dialog", { action: "accept" });
  assert.match(handled.result.error, /opened before AutoDOM watched this tab.*Only the user can answer/);
  assert.equal(handled.result.success, undefined);
  assert.ok(handled.ms < 2000, `${handled.ms} ms`);
  // The next action does not run, and says so before its own time is over.
  const clicked = await sw.tool("click", { selector: "#save" }, { timeoutMs: 3500 });
  assert.equal(clicked.result.error, "PAGE_BLOCKED");
  assert.equal(sw.calls.includes("_pageWfObserveAct"), false);
  assert.ok(clicked.ms > 2000 && clicked.ms < 3500, `${clicked.ms} ms`);
});

test("a page that is loading or busy for some seconds is waited for, not called blocked", async () => {
  for (const blocked of [true, false]) {
    const page = dialogBrowser();
    page.duringAction = null;
    // The page takes no script for 3.5 s; a busy one not even the probe.
    const free = Date.now() + 3500;
    page.arming = () => new Promise((r) => setTimeout(r, free - Date.now()));
    page.blocked = () => blocked && Date.now() < free;
    const sw = await ownTab(page);
    const { result } = await sw.tool("double_click", { selector: "#save" });
    assert.notEqual(result.error, "PAGE_BLOCKED", `busy: ${blocked}`);
    assert.equal(sw.calls.includes("_pageWfRunAction") || result.success === true, true, JSON.stringify(result));
  }
});

test("a call with a second or less still runs on a healthy page", async () => {
  for (const limit of [300, 500, 1000, 1500]) {
    const page = dialogBrowser();
    page.duringAction = null;
    page.arming = () => new Promise((r) => setTimeout(r, 20));
    const sw = await ownTab(page);
    const { result } = await sw.tool("double_click", { selector: "#save", observe: 0 }, limit);
    assert.notEqual(result.error, "PAGE_BLOCKED", `${limit} ms`);
    assert.equal(sw.calls.includes("_pageWfRunAction"), true, `${limit} ms: ${JSON.stringify(result)}`);
  }
});

test("a dialog that is no longer there does not stay in the way", async () => {
  const page = dialogBrowser();
  const sw = await ownTab(page);
  openDialog(sw.chrome, "confirm", "gone"); // and its end was never reported
  assert.equal((await sw.tool("get_page_info", {})).result.error, "DIALOG_OPEN");
  assert.match((await sw.tool("handle_dialog", { action: "accept" })).result.error, /No dialog is showing/);
  assert.notEqual((await sw.tool("get_page_info", {})).result.error, "DIALOG_OPEN");
});

test("the next dialog, open before the answer to the first is confirmed, stays reported", async () => {
  const page = dialogBrowser();
  const answer = page.cdp["Page.handleJavaScriptDialog"];
  let sw;
  page.cdp["Page.handleJavaScriptDialog"] = (...args) => {
    const reply = answer(...args);
    openDialog(sw.chrome, "confirm", "second");
    return reply;
  };
  sw = await ownTab(page);
  await sw.tool("click", { selector: "#delete" });
  await sw.tool("handle_dialog", { action: "accept" });
  assert.equal((await sw.tool("get_page_info", {})).result.dialog?.message, "second");
});

test("navigate does not bring back the debugging bar the user has closed", async () => {
  const page = dialogBrowser();
  page.duringAction = null;
  const sw = await ownTab(page);
  sw.chrome.tabs.update = async (id, { url }) => ({ id, url, status: "loading" });
  await sw.tool("click", { selector: "#save", observe: false });
  sw.chrome.debugger.onDetach.fire({ tabId: 1 }, "canceled_by_user");
  await sw.tool("navigate", { url: "https://crm.test/new", waitUntil: "none" });
  assert.deepEqual(page.log, []);
});

test("accepting a prompt without a text gives its default, as its OK button does", async () => {
  const defaultPrompt = "d".repeat(300); // longer than what is reported
  for (const [params, expected] of [
    [{ action: "accept" }, defaultPrompt],
    [{ action: "accept", promptText: "Ada" }, "Ada"],
    [{ action: "accept", promptText: "" }, ""],
    [{ action: "dismiss" }, undefined],
  ]) {
    const sw = await ready();
    sw.chrome.debugger.onEvent.fire({ tabId: 1 }, "Page.javascriptDialogOpening", { type: "prompt", message: "name?", defaultPrompt });
    const { result } = await sw.tool("handle_dialog", params);
    assert.equal(result.dialog.default_prompt.length, 200);
    assert.equal(sw.cdp.find((c) => c.method === "Page.handleJavaScriptDialog").params.promptText, expected, JSON.stringify(params));
  }
});

// ─── An answer is only for the dialog the agent was told about ───────

// AutoDOM's tab with "Save draft?" open and named by the click's reply. replace()
// ends it, and with a text opens the page's next one.
async function named({ tell = true, text = "Save draft?" } = {}) {
  const page = dialogBrowser();
  page.duringAction = ({ chrome }) => page.ask(chrome, text);
  const answer = page.cdp["Page.handleJavaScriptDialog"];
  const answered = [];
  page.cdp["Page.handleJavaScriptDialog"] = (params, chrome) => {
    const reply = answer(params, chrome);
    answered.push([page.message, params.accept]);
    return reply;
  };
  const { ask } = page;
  page.ask = (chrome, message) => {
    page.message = message;
    return ask(chrome, message);
  };
  const sw = await ownTab(page);
  if (tell) assert.equal((await sw.tool("click", { selector: "#save" })).result.page_changes.dialog.message, text);
  const replace = (message) => {
    page.open = page.known = false;
    sw.chrome.debugger.onEvent.fire({ tabId: 1 }, "Page.javascriptDialogClosed", {});
    if (message) page.ask(sw.chrome, message);
  };
  const handle = async (action = "accept") => (await sw.tool("handle_dialog", { action })).result;
  return { sw, page, answered, replace, handle };
}
const GONE = "The dialog that was reported is no longer open. Nothing was answered. ";
const NEXT = `${GONE}Another one is open: confirm "Delete everything?".`;
// The last one has its answer, or none was ever reported: nothing went away.
const UNREPORTED = 'Nothing was answered. A dialog is open that has not been reported yet: confirm "Delete everything?". Call handle_dialog again to answer it.';
const NONE = "Nothing was answered. No other dialog is open.";

test("another dialog is open instead: it is named, not answered, and the next call answers it", async () => {
  const { answered, replace, handle } = await named();
  replace("Delete everything?"); // the page was left, or answered by the user, and asks again
  const { error, dialog: open } = await handle();
  assert.deepEqual([error, { ...open }], [NEXT, { type: "confirm", message: "Delete everything?" }]);
  assert.deepEqual(answered, []);
  const { success, action, dialog } = await handle("dismiss");
  assert.deepEqual([success, action, dialog.message], [true, "dismiss", "Delete everything?"]);
  assert.deepEqual(answered, [["Delete everything?", false]]);
});

// What a password field holds is taken out of results, also where a text says value="…".
// The words of a dialog are no field, and its report must stay one.
for (const text of ["Set value = 3 for all rows?", 'Keep value="old"?']) {
  test(`a dialog that says ${text}: told word for word, and it counts as reported`, async () => {
    const { sw, page, answered, replace, handle } = await named({ text });
    assert.equal((await sw.tool("get_page_info", {})).result.dialog.message, text);
    replace("Delete everything?");
    assert.equal((await handle()).error, NEXT);
    assert.deepEqual(answered, [], "the one nobody was told of is not answered");
    replace(text);
    const { error, dialog } = await handle();
    assert.equal(error, `${GONE}Another one is open: confirm "${text}".`);
    assert.equal(dialog.message, text);
    assert.equal((await handle()).success, true, "and it can be answered once another one was named");
    assert.deepEqual(answered, [[text, true]]);
  });
}

test("the dialog is gone, closed by the page or the user: nothing is answered, then or later", async () => {
  const { answered, replace, handle, page, sw } = await named();
  replace(null);
  for (let i = 0; i < 2; i++) assert.deepEqual({ ...(await handle()) }, { error: `${GONE}No other dialog is open.` });
  page.ask(sw.chrome, "Delete everything?");
  assert.equal((await handle()).error, NEXT);
  assert.deepEqual(answered, []);
  assert.equal((await handle()).dialog.message, "Delete everything?");
});

test("after a correct answer, the page's next dialog has to be named first", async () => {
  const { answered, handle, page, sw } = await named();
  assert.equal((await handle()).dialog.message, "Save draft?");
  assert.deepEqual({ ...(await handle()) }, { error: NONE }, "the call came before the dialog");
  page.ask(sw.chrome, "Delete everything?");
  assert.equal((await handle()).error, UNREPORTED);
  assert.deepEqual(answered, [["Save draft?", true]]);
  // Any reply that names it is enough.
  assert.equal((await sw.tool("get_page_info", {})).result.dialog.message, "Delete everything?");
  assert.equal((await handle()).success, true);
});

test("the refusal of another tool, and a batch's step, name a dialog too", async () => {
  for (const tell of [
    (sw) => sw.tool("get_page_info", {}),
    (sw) => sw.run(`TOOL_HANDLERS.get("batch_actions")({ actions: [{ tool: "wait_for_text", args: { text: "x" } }] }, _makeCallContext({ origin: "agent", tabId: 1 }))`),
  ]) {
    const { sw, replace, handle } = await named();
    replace("Delete everything?");
    assert.match(JSON.stringify(await tell(sw)), /DIALOG_OPEN.*Delete everything\?/);
    assert.equal((await handle()).dialog?.message, "Delete everything?");
  }
});

test("a tab whose dialogs were never named: the first is answered, and named in the reply", async () => {
  const { sw, page, answered, handle } = await named({ tell: false });
  await sw.run("_armDialogWatch(1)");
  page.ask(sw.chrome, "early?");
  assert.equal((await handle()).dialog.message, "early?");
  page.ask(sw.chrome, "Delete everything?");
  assert.equal((await handle()).error, UNREPORTED);
  assert.deepEqual(answered, [["early?", true]]);
});

test("a dialog that is replaced while the call gets ready is not mistaken for the first", async () => {
  for (const tell of [true, false]) {
    const { sw, page, answered, replace, handle } = await named({ tell });
    if (!tell) {
      await sw.run("_armDialogWatch(1)");
      page.ask(sw.chrome, "Save draft?");
    }
    const { attach } = sw.chrome.debugger;
    sw.run("_debuggerAttached.delete(1)"); // so that it attaches first
    sw.chrome.debugger.attach = async (...args) => {
      await new Promise((r) => setTimeout(r, 5));
      replace("Delete everything?");
      return attach(...args);
    };
    assert.equal((await handle()).error, tell ? NEXT : UNREPORTED, `named: ${tell}`);
    assert.deepEqual(answered, []);
  }
});

test("a slow reply about an older dialog does not undo what was named since", async () => {
  const { sw, page, handle } = await named();
  const answer = page.cdp["Page.handleJavaScriptDialog"];
  page.cdp["Page.handleJavaScriptDialog"] = async (...args) => {
    const reply = answer(...args);
    page.ask(sw.chrome, "Delete everything?");
    await sw.tool("get_page_info", {}); // names it before this answer is confirmed
    page.cdp["Page.handleJavaScriptDialog"] = answer;
    return reply;
  };
  assert.equal((await handle()).dialog.message, "Save draft?");
  assert.equal((await handle()).dialog?.message, "Delete everything?");
});

test("click and handle_dialog sent together: the click's reply names the dialog in time", async () => {
  const { sw, page, answered, handle } = await named();
  await handle();
  const clicking = sw.tool("click", { selector: "#save" });
  while (!page.open) await new Promise((r) => setTimeout(r, 0));
  assert.equal((await handle()).success, true);
  assert.equal((await clicking).result.interrupted, "dialog");
  assert.equal(answered.length, 2);
});

test("a dialog AutoDOM does not know blocks the page: said so, not that none is open", async () => {
  const { page, replace, handle } = await named();
  replace(null);
  page.blocked = true;
  assert.match((await handle()).error, /not by a dialog AutoDOM can answer/);
});

test("a dialog that opens while a failed answer is looked into is named, not called unknown", async () => {
  for (const blocked of [true, false]) {
    const { sw, page, answered, handle } = await named({ tell: false });
    await sw.run("_armDialogWatch(1)");
    const { executeScript } = sw.chrome.scripting;
    sw.chrome.scripting.executeScript = async (spec) => {
      if (spec.func.toString() !== "() => 1") return executeScript(spec);
      page.ask(sw.chrome, "Delete everything?");
      return blocked ? never() : [{ result: 1 }];
    };
    const { error, dialog } = await handle();
    assert.deepEqual([error, dialog?.message], [UNREPORTED, "Delete everything?"], `blocked: ${blocked}`);
    assert.deepEqual(answered, []);
    assert.equal((await handle()).success, true);
  }
});

test("what was named is forgotten when the tab closes", async () => {
  const { sw } = await named();
  assert.equal(sw.run("_namedDialogs.size"), 1);
  sw.chrome.tabs.onRemoved.fire(1);
  assert.equal(sw.run("_namedDialogs.size"), 0);
});

// ─── … and only when the agent gets the reply ────────────────────────

const later = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const send = (sw, message) => sw.run(`_onWsConn_${message.type}(${JSON.stringify(message)})`);
const replyTo = async (sw, id) => {
  for (let i = 0; i < 800; i++) {
    const reply = sw.run("__ws").sent.find((m) => m.id === id);
    if (reply) return reply.result;
    await later(5);
  }
  throw new Error(`no reply to ${id}`);
};
// "Save draft?" is named and gone. The next click asks "Delete everything?", when `ask` is called.
async function namedThenClick(options) {
  const env = await named(options);
  const { sw, page, replace } = env;
  replace(null);
  let ask;
  const asked = new Promise((r) => (ask = r));
  page.duringAction = ({ chrome }) => asked.then(() => page.ask(chrome, "Delete everything?"));
  const click = async (timeoutMs) => {
    void send(sw, { type: "TOOL_CALL", id: "late", clientId: "codex", tool: "click", params: { selector: "#all" }, timeoutMs });
    while (!sw.calls.includes("_pageWfObserveAct")) await later(2);
  };
  sw.calls.length = 0;
  return { ...env, ask, click };
}

test("a dialog that opens after its call was cancelled or timed out is not named by the late reply", async () => {
  for (const how of ["cancelled", "timed out"]) {
    const { sw, answered, handle, ask, click } = await namedThenClick();
    await click(how === "timed out" ? 60 : 5000);
    if (how === "cancelled") await send(sw, { type: "TOOL_CANCEL", id: "late", reason: "client_cancelled" });
    else await later(80);
    ask();
    await replyTo(sw, "late");
    assert.equal((await handle()).error, NEXT, how);
    assert.deepEqual(answered, [], how);
    assert.equal((await handle("dismiss")).dialog.message, "Delete everything?", how);
  }
});

test("a cancel that crosses the reply, or a server that could not pass it on: the reply names nothing", async () => {
  const { sw, answered, handle, ask, click } = await namedThenClick();
  await click();
  ask();
  assert.equal((await replyTo(sw, "late")).page_changes.dialog.message, "Delete everything?");
  await later();
  await send(sw, { type: "TOOL_CANCEL", id: "late", reason: "not_delivered" });
  assert.equal((await handle()).error, NEXT);
  assert.deepEqual(answered, []);
});

test("a dialog named by a second reply stays named when the first is taken back", async () => {
  const { sw, handle, ask, click } = await namedThenClick();
  await click();
  ask();
  await replyTo(sw, "late");
  assert.equal((await sw.tool("get_page_info", {})).result.error, "DIALOG_OPEN");
  await send(sw, { type: "TOOL_CANCEL", id: "late" });
  assert.equal((await handle()).success, true);
});

test("a tab in which nothing was named stays one when its only reply is taken back; an answer is not taken back", async () => {
  const { sw, page, answered, handle, replace, click, ask } = await namedThenClick({ tell: false });
  await click();
  ask();
  await replyTo(sw, "late");
  await later();
  await send(sw, { type: "TOOL_CANCEL", id: "late" });
  assert.equal((await handle()).dialog.message, "Delete everything?");
  // The answer's own reply is lost: still nothing unnamed is answered.
  await send(sw, { type: "TOOL_CANCEL", id: "c3" });
  replace("And this?");
  assert.match((await handle()).error, /Nothing was answered\. .*And this\?/);
  assert.deepEqual(answered, [["Delete everything?", true]]);
});

// What the server is told besides the results. Keys are unknown: the nth dialog is "Dn".
function dialogFrames(sw) {
  const keys = [];
  const name = (key) => `D${(keys.includes(key) ? keys.indexOf(key) : keys.push(key) - 1) + 1}`;
  return sw.run("__ws").sent.flatMap((m) => {
    if (m.type === "DIALOG_OPENED") return [`${name(m.key)} opened "${m.dialog.message}" for ${[...m.clients]}`];
    if (m.type === "DIALOG_CLOSED") return [`${name(m.key)} closed`];
    return m.dialogState ? [`${m.id} says ${name(m.dialogState.key)} is ${m.dialogState.open ? "open" : "closed"}`] : [];
  });
}
const TOLD = ['D1 opened "Save draft?" for codex', "c2 says D1 is open"];

test("the server is told of a dialog in a client's tab: opened, named, closed", async () => {
  // By the page or the user, by an answer, with the tab, and with the tab after the session has ended.
  for (const [how, end, ...last] of [
    ["by the page", ({ replace }) => replace(null), "D1 closed"],
    ["the page asks again", ({ replace }) => replace("Delete everything?"), "D1 closed", 'D2 opened "Delete everything?" for codex'],
    ["answered", ({ handle }) => handle(), "D1 closed", "c4 says D1 is closed"],
    ["with its tab", ({ sw }) => sw.chrome.tabs.onRemoved.fire(1), "D1 closed"],
    ["with its tab, session gone", ({ sw }) => (sw.chrome.debugger.onDetach.fire({ tabId: 1 }, "target_closed"), sw.chrome.tabs.onRemoved.fire(1)), "D1 closed"],
    ["only its session ended: it may be open still", ({ sw }) => sw.chrome.debugger.onDetach.fire({ tabId: 1 }, "canceled_by_user")],
  ]) {
    const env = await named();
    await env.sw.tool("get_page_info", {});
    await end(env);
    assert.deepEqual(dialogFrames(env.sw), [...TOLD, "c3 says D1 is open", ...last], how);
  }
});

test("the server is not told of a dialog in a tab that no client works in", async () => {
  const { sw, page } = await named();
  sw.run("_clientPins.clear(); AutoDOMTabGroup.clientOwning = () => null");
  page.open = page.known = false;
  sw.chrome.debugger.onEvent.fire({ tabId: 1 }, "Page.javascriptDialogClosed", {});
  page.ask(sw.chrome, "Delete everything?");
  assert.deepEqual(dialogFrames(sw), [...TOLD, "D1 closed"]);
});

test("a dialog that closed before the reply with it left is told as closed", async () => {
  const { sw, replace } = await named();
  replace("Delete everything?");
  sw.run("globalThis.__compact = _compactBridgeToolResult; _compactBridgeToolResult = (r) => (__between(), __compact(r))");
  sw.run("globalThis").__between = () => replace(null);
  assert.equal((await sw.tool("get_page_info", {})).result.dialog.message, "Delete everything?");
  assert.deepEqual(dialogFrames(sw).slice(-2), ["D2 closed", "c3 says D2 is closed"]);
});

test("a dialog that a note of the server has named may be answered; a key that is not of the open one names nothing", async () => {
  const keyOf = (sw) => sw.run("__ws").sent.filter((m) => m.type === "DIALOG_OPENED").at(-1).key;
  for (const told of [true, false]) {
    const { sw, answered, replace } = await named();
    const old = keyOf(sw);
    replace("Delete everything?");
    await send(sw, { type: "TOOL_CALL", id: "n", clientId: "codex", tool: "handle_dialog", params: { action: "accept" }, toldDialogs: [told ? keyOf(sw) : old, "x"] });
    const result = await replyTo(sw, "n");
    assert.deepEqual([result.error, answered.length], told ? [undefined, 1] : [NEXT, 0]);
  }
});

test("a dialog that the agent never heard of is not called one that was reported", async () => {
  // Its reply was taken back after it had closed: a script kept it to itself.
  const { sw, handle, replace } = await named();
  replace(null);
  await send(sw, { type: "TOOL_CANCEL", id: "c2", reason: "not_delivered" });
  assert.deepEqual({ ...(await handle()) }, { error: NONE });
  replace("Delete everything?");
  assert.equal((await handle()).error, UNREPORTED);
});

// ─── The chat agent in the browser ───────────────────────────────────

// Each turn is what the model answers; asked[n] is what it was sent before that.
// gate(tool): runs before each call.
async function chat(sw, turns, { provider = "openai", mode = null, gate } = {}) {
  const asked = [];
  const answer = async (options) => {
    asked.push(JSON.stringify(options.messagesOverride));
    const turn = turns.shift();
    if (turn instanceof Error) throw turn;
    if (typeof turn === "string") return { response: turn, toolCalls: [] };
    const toolCalls = (turn || []).map(([name, args = {}], i) => ({ id: `t${asked.length}-${i}`, name, arguments: JSON.stringify(args) }));
    return { response: "", toolCalls, assistantMessage: { role: "assistant", content: "" }, assistantContent: [{ type: "text", text: "." }] };
  };
  Object.assign(sw.run("AutoDOMProviders"), { callOpenAI: answer, callAnthropic: answer });
  sw.run("AutoDOMActionGate").requestDecision = async ({ toolName }) => (gate?.(toolName), { allowed: true });
  sw.run("globalThis").__chat = { providerType: provider, text: "go", context: {}, conversationHistory: [], initialTabId: 1, panelSurface: 1, attachments: [], mode };
  const reply = await sw.run("runAgentLoop(__chat)");
  return { asked, reply };
}

test("chat agent: a failed take_screenshot says so and names the dialog", async () => {
  for (const provider of ["openai", "anthropic"]) {
    const { sw, answered, replace, handle } = await named();
    replace("Delete everything?");
    const { asked } = await chat(sw, [[["take_screenshot"]], [["handle_dialog", { action: "dismiss" }]], "done"], { provider });
    const told = JSON.parse(asked[1]).at(-1).content;
    assert.match(JSON.stringify(told), /DIALOG_OPEN.*Delete everything\?/, provider);
    assert.doesNotMatch(JSON.stringify(told), /Screenshot captured/, provider);
    assert.deepEqual(answered, [["Delete everything?", false]], provider);
    assert.equal((await handle()).error, `The dialog that was reported is no longer open. ${NONE}`, "the one this client knows");
  }
});

test("chat agent: what a reply must say reaches the model, or the user when no model reads it", async () => {
  const NOTE = "It may have read the real location.";
  for (const [turns, options, where] of [
    [[[["take_screenshot"]], "done"], {}, ({ asked }) => asked[1]],
    [["<<END>>"], { mode: "quick" }, ({ asked }) => asked[0]],
    [[JSON.stringify({ steps: [{ tool: "scroll", args: {} }] }), "done"], { mode: "vision-plan" }, ({ asked, reply }) => reply.response + asked.slice(1)],
  ]) {
    const sw = await ownTab(dialogBrowser());
    let left = 1;
    sw.run("AutoDOMBrowser").noteOnReply = () => (left-- > 0 ? NOTE : undefined);
    const out = await chat(sw, turns, options);
    assert.ok(String(where(out)).includes(NOTE), `${options.mode ?? "loop"}: ${JSON.stringify(out).slice(0, 400)}`);
  }
});

test("chat agent: what the model never got is not named", async () => {
  for (const [what, turns, options] of [
    ["the request with it fails", [[["get_page_info"]], new Error("offline")]],
    ["the run ends first", [[["get_page_info"], ["respond_to_user", { markdown: "done" }]]]],
    ["both calls in one turn", [[["get_page_info"], ["handle_dialog", { action: "accept" }]], new Error("offline")]],
    ["quick mode, no answer", [new Error("offline"), new Error("offline")], { mode: "quick" }],
  ]) {
    const { sw, answered, replace, handle } = await named();
    replace("Delete everything?");
    await chat(sw, turns, options).catch(() => {});
    assert.equal((await handle()).error, NEXT, what);
    assert.deepEqual(answered, [], what);
  }
});

test("chat agent: quick mode and the vision plan tell the model of the dialog", async () => {
  for (const [mode, turns] of [
    ["quick", ["<<END>>"]],
    ["quick", ["W\n<<END>>", "<<END>>"]],
    ["vision-plan", ['{"steps":[{"tool":"wait_for_text","args":{"text":"x"}}]}', "done"]],
  ]) {
    const { sw, answered, replace, handle } = await named();
    replace("Delete everything?");
    const { asked } = await chat(sw, turns, { mode });
    for (const request of asked) assert.match(request, /DIALOG_OPEN.*Delete everything\?/, mode);
    assert.equal((await handle()).error, NEXT, "the client has not heard of what the chat was told");
    assert.equal((await handle()).success, true, mode);
    assert.equal(answered.length, 1);
  }
});

test("chat agent: a step of a batch may answer the dialog that an earlier step opened, and only then", async () => {
  const { sw, page, answered, replace } = await named();
  replace(null);
  page.duringAction = ({ chrome }) => page.ask(chrome, "Delete everything?");
  const batch = (...tools) => ["batch_actions", { actions: tools.map((tool) => ({ tool, args: { selector: "#all", action: "accept" } })) }];
  const { asked } = await chat(sw, [[batch("click", "handle_dialog")], [batch("handle_dialog")], "done"]);
  assert.deepEqual(answered, [["Delete everything?", true]]);
  assert.match(asked[2], /No other dialog is open/);
  page.ask(sw.chrome, "And this?");
  await chat(sw, [[batch("handle_dialog")], "done"]);
  assert.equal(answered.length, 1, "opened by nobody's step");
});

// "Save draft?" was named and is gone; an action of the model asks "Delete everything?".
async function modelActs() {
  const env = await named();
  env.replace(null);
  env.page.duringAction = ({ chrome }) => env.page.ask(chrome, "Delete everything?");
  return env;
}
const ACT = ["press_key", { key: "Enter" }];
const ACCEPT = ["handle_dialog", { action: "accept" }];

test("chat agent: a call may answer the dialog that an earlier call of the same turn opened", async () => {
  for (const provider of ["openai", "anthropic"]) {
    const { sw, answered } = await modelActs();
    const { asked } = await chat(sw, [[ACT, ACCEPT], "done"], { provider });
    assert.deepEqual(answered, [["Delete everything?", true]], provider);
    assert.equal(asked[1].split("Delete everything?").length, 3, "both results name it");
  }
  const { sw, answered } = await modelActs();
  const steps = [ACT, ACCEPT].map(([tool, args]) => ({ tool, args }));
  const { reply } = await chat(sw, [JSON.stringify({ steps }), "done"], { mode: "vision-plan" });
  assert.match(reply.response, /Executed 2 step/);
  assert.deepEqual(answered, [["Delete everything?", true]]);
});

test("chat agent: a turn, plan or batch does not answer what came in place of its dialog, in a tab where nothing was named", async () => {
  const steps = [ACT, ACCEPT].map(([tool, args]) => ({ tool, args }));
  for (const [what, turns, options] of [
    ["turn", [[ACT, ACCEPT], "done"]],
    ["plan", [JSON.stringify({ steps }), new Error("offline")], { mode: "vision-plan" }],
    ["batch", [[["batch_actions", { actions: steps }]], "done"]],
  ]) {
    const { sw, page, answered, replace, handle } = await named({ tell: false });
    // The page asks "Save draft?", and by the time of the answer "Delete everything?".
    const { asked } = await chat(sw, turns, {
      ...options,
      gate: (tool) => tool === "handle_dialog" && void replace("Delete everything?"),
    }).catch(() => ({ asked: [] }));
    assert.deepEqual(answered, [], what);
    if (asked.length) assert.match(asked.at(-1), /not been reported yet: confirm .*Delete everything\?/, what);
    assert.equal(page.message, "Delete everything?", what);
    if (asked.length) assert.equal((await handle()).error, UNREPORTED, "only the chat has heard of it");
    assert.equal((await handle()).success, true, what);
  }
});

test("chat agent: a turn does not answer a dialog that no call of it opened", async () => {
  const { sw, page, answered, handle } = await modelActs();
  page.duringAction = null;
  // The page asks between the two calls.
  await chat(sw, [[ACT, ACCEPT], "done"], { gate: (tool) => tool === "handle_dialog" && void page.ask(sw.chrome, "Delete everything?") });
  assert.deepEqual(answered, []);
  assert.equal((await handle()).error, NEXT);
  assert.equal((await handle()).success, true, "now it is named");
});

test("chat agent: a turn's dialog in one tab does not stand for one in another tab", async () => {
  const { sw, answered } = await modelActs();
  const inTab2 = (method, message) => sw.chrome.debugger.onEvent.fire({ tabId: 2 }, `Page.javascriptDialog${method}`, { type: "confirm", message });
  sw.tabs.set(2, { ...sw.tabs.get(1), id: 2 });
  inTab2("Opening", "Old?");
  sw.run("_nameDialogs({ dialog: _pendingDialogs.get(2) })");
  inTab2("Closed");
  inTab2("Opening", "Delete everything?");
  // The run goes on in the other tab before the answer is allowed there.
  const { asked } = await chat(sw, [[ACT, ["get_page_info"], ACCEPT], "done"], {
    gate: (tool) => tool === "get_page_info" && sw.run("for (const ctx of _inflightCallContexts) ctx.tabId = 2"),
  });
  assert.deepEqual(answered, []);
  assert.equal(sw.cdp.some((c) => c.method === "Page.handleJavaScriptDialog"), false);
  assert.match(JSON.parse(asked[1]).at(-1).content, /Nothing was answered/);
});

test("chat agent: a plan may answer the dialog that its snapshot showed", async () => {
  const { sw, answered, replace } = await modelActs();
  replace("Delete everything?");
  await chat(sw, [JSON.stringify({ steps: [{ tool: ACCEPT[0], args: ACCEPT[1] }] })], { mode: "vision-plan" });
  assert.deepEqual(answered, [["Delete everything?", true]]);
});

test("chat agent: a turn that is stopped or fails names nothing, also what it opened itself", async () => {
  for (const [what, turns, stop] of [
    ["the request with the results fails", [[ACT], new Error("offline")]],
    ["the run ends", [[ACT, ["respond_to_user", { markdown: "done" }]]]],
    ["the user stops it", [[ACT, ["get_page_info"], ACCEPT]], true],
  ]) {
    const { sw, answered, handle } = await modelActs();
    await chat(sw, turns, { gate: (tool) => stop && tool === "get_page_info" && sw.run('_stopActiveAgentRun("stopped_by_user")') }).catch(() => {});
    assert.equal((await handle()).error, NEXT, what);
    assert.deepEqual(answered, [], what);
  }
});

test("chat agent: however much of a result is cut, its dialog stays", async () => {
  const { sw } = await named();
  const dialog = { type: "confirm", message: "Delete everything?" };
  const cut = sw.run("AutoDOMAgent.truncateToolResult");
  const text = "x".repeat(20000);
  for (const result of [
    { ok: true, rows: [text], page_changes: { dialog } },
    { ok: false, error: "DIALOG_OPEN", dialog, note: text },
    { ok: true, results: [{ result: { ok: true, html: text } }, { result: { page_changes: { dialog } } }] },
  ]) {
    const out = cut("click", result);
    assert.equal(out.truncated, true);
    assert.equal(out.dialog, dialog);
  }
  assert.equal(cut("take_screenshot", { screenshot: "data:" }).message.startsWith("Screenshot captured"), true);
  assert.deepEqual({ ...cut("take_screenshot", { ok: false, error: "No tab" }) }, { ok: false, error: "No tab" });
});

test("handle_dialog on a page without a dialog says so", async () => {
  const sw = await ownTab(dialogBrowser());
  const { result } = await sw.tool("handle_dialog", { action: "accept" });
  assert.match(result.error, /^Dialog handling failed: .*No dialog is showing/);
});

test("a dialog that opens while a failed answer is looked into is named, not called the user's", async () => {
  for (const blocked of [true, false]) {
    const page = dialogBrowser();
    const sw = await ownTab(page);
    const { executeScript } = sw.chrome.scripting;
    let opened = false;
    sw.chrome.scripting.executeScript = async (spec) => {
      if (opened || spec.func.toString() !== "() => 1") return executeScript(spec);
      opened = true;
      openDialog(sw.chrome, "confirm", "sure?");
      return blocked ? never() : [{ result: 1 }];
    };
    const { result } = await sw.tool("handle_dialog", { action: "accept" });
    assert.match(result.error, /^Nothing was answered\. A dialog is open that has not been reported yet: confirm "sure\?"\./, `blocked: ${blocked}`);
    assert.equal(result.dialog?.message, "sure?");
  }
});

test("AutoDOM's tab is watched before it leaves for a page that may open a dialog at once", async () => {
  const page = dialogBrowser();
  const sw = await ownTab(page);
  sw.chrome.tabs.update = async (id, { url }) => (page.log.push("navigate"), { id, url, status: "loading" });
  await sw.tool("navigate", { url: "https://crm.test/new", waitUntil: "none" });
  assert.deepEqual(page.log, ["Page.enable", "navigate"]);
});

test("without a debugger session the default setting leaves the user's tab unwatched", async () => {
  const sw = await ready();
  await sw.tool("click", { selector: "#save" });
  assert.equal(sw.run("_dialogWatchTabs.size"), 0);
  assert.equal(sw.cdp.length, 0, "no CDP traffic on a tab AutoDOM does not own");
});

test("an unwatched tab that stops responding is reported as blocked, not timed out", async () => {
  const sw = await ready({ blocked: true, duringAction: never });
  const { result, ms } = await sw.tool("click", { selector: "#delete" });
  assert.equal(result.error, "PAGE_BLOCKED");
  assert.ok(ms >= 2400 && ms < 4000, `about 2.5 s, not 30 s (${ms}ms)`);
});

// ─── HAR for API tests, through the real handlers ───────────────────
const W = () => Date.now() / 1000;
const xhr = (chrome, id, url, method = "GET", status = 200, body) => {
  const fire = (m, p) => chrome.debugger.onEvent.fire({ tabId: 1 }, m, p);
  fire("Network.requestWillBeSent", {
    requestId: id, type: "XHR", timestamp: 1, wallTime: W(),
    request: { url, method, headers: { "Content-Type": "application/json" }, ...(body && { postData: body }) },
  });
  fire("Network.responseReceived", { requestId: id, response: { status, mimeType: "application/json", headers: {} } });
  fire("Network.loadingFinished", { requestId: id, timestamp: 1.1, encodedDataLength: 20 });
};

test("a HAR test case: tool calls are linked to their requests and asserted on", async () => {
  let saveCalls = 0;
  const sw = await ready({
    duringAction: ({ chrome }) => {
      saveCalls += 1;
      xhr(chrome, `save${saveCalls}`, "https://crm.test/api/leads/7", "PUT", 200, '{"name":"Ada"}');
    },
  });
  sw.run(`globalThis.__ctx = _makeCallContext({ tabId: 1, callId: "c42" })`);
  const started = await sw.run(`toolHarStart({ label: "edit lead", actions: false, apiOnly: true }, __ctx)`);
  assert.equal(started.recording, true, JSON.stringify(started));

  const click = await sw.run(`_runToolHandler("click", TOOL_HANDLERS.get("click"), { selector: "#save", observe: false }, __ctx)`);
  assert.equal(click.success, true, JSON.stringify(click));

  const hit = await sw.run(`toolWaitForRequest({ urlPattern: "/api/leads/*", method: "PUT", status: "2xx", timeout: 500 }, __ctx)`);
  assert.equal(hit.matched, true, JSON.stringify(hit));
  assert.equal(hit.request.status, 200);
  assert.equal(hit.request.tool, "click", "credited to the click");
  assert.deepEqual(JSON.parse(JSON.stringify(hit.request.requestShape)), { name: "string" });

  const miss = await sw.run(`toolWaitForRequest({ urlPattern: "/api/leads/*", method: "DELETE", timeout: 50 }, __ctx)`);
  assert.equal(miss.matched, false);
  assert.equal(miss.nearMisses[0].method, "PUT");

  const next = await sw.run(`toolHarStart({ label: "second case" }, __ctx)`);
  assert.equal(next.closedSegment.entries, 1);

  const rows = await sw.run(`toolHarEntries({ segment: 0 }, __ctx)`);
  assert.equal(rows.total, 1);

  const stopped = await sw.run(`toolHarStop({}, __ctx)`);
  const log = stopped.har.log;
  assert.equal(log.entries[0]._autodom.callId, "c42");
  assert.deepEqual(JSON.parse(JSON.stringify(log._autodom.segments.map((s) => s.label))), ["edit lead", "second case"]);
  assert.equal((await sw.run(`toolHarEntries({}, __ctx)`)).error.startsWith("No HAR recording"), true);
});

test("a step of a HAR names where text was typed, never the text", async () => {
  const sw = await ready();
  sw.run(`globalThis.__ctx = _makeCallContext({ tabId: 1, callId: "c1" })`);
  await sw.run(`toolHarStart({ actions: false }, __ctx)`);
  for (const [tool, params] of [["type_by_index", { index: 3, text: "hunter2" }], ["type_text", { text: "hunter2" }], ["click", { text: "Save" }]]) {
    await sw.run(`_withHarStep(${JSON.stringify(tool)}, ${JSON.stringify(params)}, __ctx, Promise.resolve())`);
  }
  const { har } = await sw.run(`toolHarStop({}, __ctx)`);
  assert.deepEqual(JSON.parse(JSON.stringify(har.log._autodom.steps.map((s) => s.target ?? null))), ["#3", null, "Save"]);
});

// ─── Vision: screenshot geometry, diff, coordinate clicks ───────────
test("grid diff merges changed cells into regions, largest first", async () => {
  const sw = await ready();
  const out = sw.run(`(() => {
    const cols = 8, rows = 4, a = new Uint8Array(32), b = new Uint8Array(32);
    for (const i of [9, 10, 17, 18, 26]) b[i] = 200;   // a 2x2 block plus a cell below it
    b[7] = 200;                                          // one lone cell
    b[0] = 10;                                           // under the threshold
    return _gridDiff(a, b, cols, rows);
  })()`);
  assert.equal(out.changedCells, 6);
  assert.deepEqual(JSON.parse(JSON.stringify(out.regions)), [
    { c0: 1, r0: 1, c1: 2, r1: 3, cells: 5 },
    { c0: 7, r0: 0, c1: 7, r1: 0, cells: 1 },
  ]);
});

test("baselines compare same-size shots and map regions to page CSS px", async () => {
  const sw = await ready();
  const res = sw.run(`(() => {
    const area = { x: 0, y: 400, width: 640, height: 320 };
    const base = { luma: new Uint8Array(64 * 32), cols: 64, rows: 32, area };
    const now = { luma: new Uint8Array(64 * 32), cols: 64, rows: 32, area };
    now.luma[5 * 64 + 10] = 255;
    _saveBaseline(1, "before-save", base);
    return {
      hit: _compareToBaseline(1, "before-save", now),
      none: _compareToBaseline(1, "nope", now),
      other: _compareToBaseline(1, "before-save", { ...now, area: { ...area, width: 300 } }),
    };
  })()`);
  const hit = JSON.parse(JSON.stringify(res.hit));
  assert.equal(hit.changed, true);
  assert.deepEqual(hit.regions, [{ x: 100, y: 450, width: 10, height: 10 }]);
  assert.match(res.none.error, /No baseline "nope"/);
  assert.equal(res.other.comparable, false);
});

test("playback chunk images reach vision providers while the tool transcript preserves timestamps", () => {
  const sw = loadSw();
  sw.run(`globalThis.chunk = { ok: true, verificationId: "v", chunkIndex: 2, frames: [
    { mediaTime: 1, imageStatus: "not-selected" },
    { mediaTime: 1.03, dataUrl: "data:image/webp;base64,AQID" },
  ] }`);
  const meta = sw.run('AutoDOMAgent.truncateToolResult("media_read_chunk", chunk)');
  assert.equal(meta.frames.length, 2);
  assert.equal(meta.frames[1].imageIndex, 0);
  assert.equal(meta.frames[1].mediaTime, 1.03);
  assert.ok(!JSON.stringify(meta).includes("base64"));
  const get = provider => sw.run(`_playbackImageMessage("media_read_chunk", chunk, "${provider}")`);
  assert.equal(get("openai").content[1].image_url.url, "data:image/webp;base64,AQID");
  assert.equal(get("anthropic").content[0].source.media_type, "image/webp");
  assert.equal(get("ollama").images[0], "AQID");
});

test("click_at_coordinates maps screenshot pixels to the page and can send trusted input", async () => {
  const sw = await ready();
  const seen = [];
  const markers = [];
  sw.chrome.scripting.executeScript = async ({ func, args, target }) => {
    if (func.name === "_pageDrawActionCursor") {
      markers.push({ args, target });
      return [{ result: null }];
    }
    seen.push(args);
    return [{ documentId: "doc-a", frameId: 0, result: { x: 50, y: 60, tag: "CANVAS", id: "map" } }];
  };
  const none = await sw.tool("click_at_coordinates", { x: 10, y: 10, from: "screenshot", observe: false });
  assert.match(none.result.error, /No screenshot of this tab/);

  sw.run("_lastShotGeometry.set(1, { originX: 0, originY: 1200, scale: 0.5 })");
  const synthetic = await sw.tool("click_at_coordinates", { x: 100, y: 40, from: "screenshot", observe: false });
  assert.equal(synthetic.result.success, true, JSON.stringify(synthetic.result));
  assert.equal(synthetic.result.trusted, false);
  const [, , docPoint, , , dispatch] = seen.at(-1);
  assert.deepEqual(JSON.parse(JSON.stringify(docPoint)), { x: 200, y: 1280 }, "origin + image px / scale");
  assert.equal(dispatch, true, "the page dispatches synthetic events");

  const trusted = await sw.tool("click_at_coordinates", { x: 5, y: 5, trusted: true, double: true, observe: false });
  assert.equal(trusted.result.trusted, true, JSON.stringify(trusted.result));
  assert.equal(seen.at(-1)[5], false, "no synthetic events when CDP clicks");
  assert.deepEqual(JSON.parse(JSON.stringify(markers)), [
    { args: [{ x: 50, y: 60 }, null, { labels: true, label: "Click", kind: "click", ttl: 1200 }], target: { tabId: 1, documentIds: ["doc-a"] } },
    { args: [{ x: 50, y: 60 }, null, { labels: true, label: "Double-click", kind: "click", ttl: 1200 }], target: { tabId: 1, documentIds: ["doc-a"] } },
  ], "both synthetic and trusted feedback use the dispatched point and document");
  const mouse = sw.cdp.filter((c) => c.method === "Input.dispatchMouseEvent").map((c) => [c.params.type, c.params.x, c.params.y, c.params.clickCount ?? 0]);
  assert.deepEqual(JSON.parse(JSON.stringify(mouse)), [
    ["mouseMoved", 50, 60, 0],
    ["mousePressed", 50, 60, 1],
    ["mouseReleased", 50, 60, 1],
    ["mousePressed", 50, 60, 2],
    ["mouseReleased", 50, 60, 2],
  ]);
});

// ─── Network control ────────────────────────────────────────────────
const paused = (chrome, requestId, url, extra = {}) =>
  chrome.debugger.onEvent.fire({ tabId: 1 }, "Fetch.requestPaused", {
    requestId, networkId: `n${requestId}`, resourceType: "XHR",
    request: { url, method: "GET", headers: { Origin: "https://crm.test", "X-Old": "1" } }, ...extra,
  });
const answers = (sw) => sw.cdp.filter((c) => /^Fetch\.(continue|fail|fulfill)/.test(c.method)).map((c) => [c.method, c.params.requestId]);

test("network_rules list shows no secret of the last address", async () => {
  const sw = await ready();
  await sw.tool("network_rules", { action: "add", rules: [{ urlPattern: "/api", do: "block" }] });
  paused(sw.chrome, "1", "https://ada:pw@crm.test/api?access_token=t0p&page=2");
  await new Promise((r) => setTimeout(r, 20));
  const [{ lastUrl }] = (await sw.tool("network_rules", {})).result.rules;
  assert.match(lastUrl, /access_token=REDACTED&page=2/);
  assert.doesNotMatch(lastUrl, /t0p|pw@/);
});

test("network_rules answers every paused request: block, mock, modify, pass through", async () => {
  const sw = await ready();
  const added = await sw.tool("network_rules", {
    action: "add",
    rules: [
      { urlPattern: "*/api/leads*", method: "GET", do: "mock", status: 503, json: { error: "down" } },
      { urlPattern: "/ads\\.js$/", do: "block" },
      { id: "auth", urlPattern: "/api/", do: "modify", setRequestHeaders: { Authorization: "Bearer test" }, removeRequestHeaders: ["X-Old"] },
    ],
  });
  assert.equal(added.result.ok, true, JSON.stringify(added.result));
  const enable = sw.cdp.find((c) => c.method === "Fetch.enable");
  assert.deepEqual(JSON.parse(JSON.stringify(enable.params.patterns)), [{ urlPattern: "*", requestStage: "Request" }], "a /regex/ rule pauses everything");

  paused(sw.chrome, "1", "https://crm.test/api/leads?page=2");
  paused(sw.chrome, "2", "https://cdn.test/ads.js");
  paused(sw.chrome, "3", "https://crm.test/api/notes");
  paused(sw.chrome, "4", "https://crm.test/logo.png");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(answers(sw), [
    ["Fetch.fulfillRequest", "1"],
    ["Fetch.failRequest", "2"],
    ["Fetch.continueRequest", "3"],
    ["Fetch.continueRequest", "4"],
  ]);
  const mock = sw.cdp.find((c) => c.method === "Fetch.fulfillRequest").params;
  assert.equal(mock.responseCode, 503);
  assert.equal(Buffer.from(mock.body, "base64").toString(), '{"error":"down"}');
  assert.ok(mock.responseHeaders.some((h) => h.name === "Access-Control-Allow-Origin" && h.value === "https://crm.test"));
  const modified = sw.cdp.filter((c) => c.method === "Fetch.continueRequest").find((c) => c.params.requestId === "3").params.headers;
  assert.deepEqual(JSON.parse(JSON.stringify(modified)), [{ name: "Origin", value: "https://crm.test" }, { name: "Authorization", value: "Bearer test" }]);

  const listed = await sw.tool("network_rules", {});
  assert.deepEqual(listed.result.rules.map((r) => [r.id, r.hits]), [["r1", 1], ["r2", 1], ["auth", 1]]);
  assert.equal("_body" in listed.result.rules[0], false, "mock bodies are not echoed back");

  const cleared = await sw.tool("network_rules", { action: "clear" });
  assert.deepEqual(cleared.result.rules, []);
  assert.ok(sw.cdp.some((c) => c.method === "Fetch.disable"));
});

test("network_rules applies a rule whatever the address looks like, and lists the request", async () => {
  const urls = { long: `https://crm.test/api?a=${"?a=".repeat(2700)}`, longer: `https://crm.test/api${"?a=".repeat(300000)}`, "not an address": "?a=".repeat(3000) + "/api" };
  for (const [name, url] of Object.entries(urls)) {
    for (const [rule, expected] of [[{ do: "block" }, "Fetch.failRequest"], [{ do: "mock", json: {} }, "Fetch.fulfillRequest"], [{ do: "delay", delayMs: 1 }, "Fetch.continueRequest"], [{ do: "modify", setRequestHeaders: { "X-A": "1" } }, "Fetch.continueRequest"]]) {
      const sw = await ready();
      await sw.tool("network_rules", { action: "add", rules: [{ urlPattern: "/api", ...rule }] });
      paused(sw.chrome, "1", url);
      await new Promise((r) => setTimeout(r, 60));
      assert.deepEqual(answers(sw), [[expected, "1"]], `${name} ${rule.do}`);
      const [listed] = (await sw.tool("network_rules", {})).result.rules;
      assert.equal(listed.hits, 1);
      assert.ok(listed.lastUrl.length > 0 && listed.lastUrl.length <= 300);
      if (rule.do === "modify") assert.ok(sw.cdp.find((c) => c.method === "Fetch.continueRequest").params.headers.some((h) => h.name === "X-A"));
    }
  }
});

test("network_rules applies a rule when what is noted about the request fails", async () => {
  for (const broken of ["AutoDOMDebugCapture.redactUrl", "AutoDOMHar.noteIntercept"]) {
    const sw = await ready();
    await sw.tool("network_rules", { action: "add", rules: [{ urlPattern: "/api", do: "block" }] });
    sw.run(`${broken} = () => { throw new RangeError("too much"); }`);
    paused(sw.chrome, "1", "https://crm.test/api");
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(answers(sw), [["Fetch.failRequest", "1"]], broken);
  }
});

test("network_rules: an add that fails leaves the rules as they were", async () => {
  let fail = true;
  const sw = await ready({ cdp: { "Fetch.enable": () => (fail ? Promise.reject(new Error("no session")) : {}) } });
  const add = (id) => sw.tool("network_rules", { action: "add", rules: [{ id, urlPattern: `/${id}`, do: "block" }] });
  const ids = async () => (await sw.tool("network_rules", {})).result.rules.map((r) => r.id);
  assert.match(String((await add("a")).result.error), /no session/);
  assert.equal(String(await ids()), "");
  fail = false;
  await add("b");
  fail = true;
  assert.match(String((await add("c")).result.error), /no session/);
  assert.equal(String(await ids()), "b");
});

test("network_rules: times limits a rule and bad rules are refused", async () => {
  const sw = await ready({ cdp: { "Fetch.fulfillRequest": () => new Promise(() => {}) } });
  const bad = await sw.tool("network_rules", { action: "add", rules: [{ urlPattern: "/x", do: "explode" }] });
  assert.match(bad.result.error, /must be block, mock, delay or modify/);
  await sw.tool("network_rules", { action: "add", rules: [{ urlPattern: "/once", do: "mock", times: 1 }] });
  paused(sw.chrome, "a", "https://crm.test/once");
  paused(sw.chrome, "b", "https://crm.test/once");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(answers(sw), [["Fetch.fulfillRequest", "a"], ["Fetch.continueRequest", "b"]], "second request passes: times reached");
});

test("one-shot CDP tools no longer drop held emulation; reset releases it", async () => {
  const sw = await ready();
  const em = await sw.tool("emulate", { network: "slow-3g", cpuThrottle: 4, observe: false });
  assert.deepEqual(em.result.applied, ["network", "cpu x4"]);
  const cond = sw.cdp.find((c) => c.method === "Network.emulateNetworkConditions").params;
  assert.equal(cond.latency, 2000);
  assert.equal(sw.cdp.find((c) => c.method === "Emulation.setCPUThrottlingRate").params.rate, 4);
  sw.run("_debuggerAttached.add(1)");
  await sw.run("detachDebuggerSafe(1)");
  assert.equal(sw.detached.length, 0, "held: a one-shot tool does not detach");
  const reset = await sw.tool("emulate", { reset: true });
  assert.equal(reset.result.reset, true);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sw.detached.length, 1, "released and detached");
  const bad = await sw.tool("emulate", { network: "5g" });
  assert.match(bad.result.error, /Unknown network preset/);
});

test("performance_stop_trace reads the trace stream and returns a summary", async () => {
  const chunks = [{ data: '{"traceEvents":[', eof: false }, { data: btoa("1,2]}"), base64Encoded: true, eof: true }];
  const sw = await ready({
    cdp: {
      "Tracing.end": (_p, chrome) => {
        setTimeout(() => chrome.debugger.onEvent.fire({ tabId: 1 }, "Tracing.tracingComplete", { stream: "s1" }), 5);
        return {};
      },
      "IO.read": () => chunks.shift(),
    },
  });
  await sw.tool("performance_start_trace", {});
  const stopped = await sw.tool("performance_stop_trace", {});
  assert.equal(stopped.result.success, true, JSON.stringify(stopped.result));
  assert.equal(stopped.result.trace, '{"traceEvents":[1,2]}');
  assert.ok(sw.cdp.some((c) => c.method === "IO.close"));
  assert.equal(sw.run("_debuggerHolds.has(1)"), false, "the trace hold is released");
});

// ─── Accessibility snapshot ─────────────────────────────────────────
const ax = (nodeId, role, name, extra = {}) => ({ nodeId, role: { value: role }, ...(name != null && { name: { value: name } }), ...extra });
const prop = (name, value) => ({ name, value: { value } });
const AX_PAGE = [
  ax("1", "RootWebArea", "Leads", { childIds: ["2", "9"] }),
  ax("2", "generic", "", { parentId: "1", childIds: ["3", "4", "5", "6"] }),
  ax("3", "heading", "Edit lead", { parentId: "2", properties: [prop("level", 2)] }),
  ax("4", "textbox", "Email", { parentId: "2", backendDOMNodeId: 40, value: { value: "a@b" }, properties: [prop("invalid", "true"), prop("required", true)] }),
  ax("5", "checkbox", "Subscribed", { parentId: "2", backendDOMNodeId: 50, properties: [prop("checked", "true")] }),
  ax("6", "button", "Hidden", { parentId: "2", ignored: true, backendDOMNodeId: 60 }),
  ax("9", "button", "Save", { parentId: "1", backendDOMNodeId: 90, properties: [prop("disabled", true)] }),
];
const AX_MODAL = [
  ...AX_PAGE.map((n) => (n.nodeId === "1" ? { ...n, childIds: [...n.childIds, "20"] } : n)),
  ax("20", "dialog", "Discard changes?", { parentId: "1", childIds: ["21", "22"], properties: [prop("modal", true)] }),
  ax("21", "button", "Discard", { parentId: "20", backendDOMNodeId: 210 }),
  ax("22", "button", "Keep editing", { parentId: "20", backendDOMNodeId: 220, properties: [prop("focused", true)] }),
];

function axPage(nodes) {
  return {
    cdp: {
      "Accessibility.getFullAXTree": () => ({ nodes }),
      "DOM.pushNodesByBackendIdsToFrontend": ({ backendNodeIds }) => ({ nodeIds: backendNodeIds.map((id) => id + 1000) }),
    },
  };
}

test("ax snapshot: roles, names, states, refs; ignored and generic nodes pruned", async () => {
  const sw = await ready(axPage(AX_PAGE));
  sw.chrome.scripting.executeScript = async ({ func }) => {
    if (func.name === "_pageWfAdoptAx") return [{ result: { ok: true, refs: { 0: "e1", 1: "e2", 2: "e3" } } }];
    return [{ result: { ok: true } }];
  };
  const { result } = await sw.tool("take_snapshot", { mode: "ax" });
  assert.equal(result.mode, "ax", JSON.stringify(result));
  const lines = result.snapshot.split("\n");
  assert.deepEqual(lines.slice(1, 5), [
    'heading "Edit lead" [level=2]',
    '@e1 textbox "Email" [invalid required value="a@b"]',
    '@e2 checkbox "Subscribed" [checked]',
    '@e3 button "Save" [disabled]',
  ]);
  assert.ok(!result.snapshot.includes("Hidden"), "ignored node left out");
  const tags = sw.cdp.filter((c) => c.method === "DOM.setAttributeValue").map((c) => [c.params.nodeId, c.params.value]);
  assert.deepEqual(JSON.parse(JSON.stringify(tags)), [[1040, "0"], [1050, "1"], [1090, "2"]]);
});

test("ax snapshot shows only an open modal dialog, and filters by role and name", async () => {
  const sw = await ready(axPage(AX_MODAL));
  sw.chrome.scripting.executeScript = async () => [{ result: { ok: true, refs: { 0: "e7", 1: "e8" } } }];
  const { result } = await sw.tool("take_snapshot", { mode: "ax" });
  assert.match(result.snapshot, /A modal dialog is open: "Discard changes\?"/);
  assert.match(result.snapshot, /\n  @e7 button "Discard"\n  @e8 button "Keep editing" \[focused\]/);
  assert.ok(!result.snapshot.includes("Email"), "page behind the modal is hidden");
  assert.equal(result.modal.label, "Discard changes?");

  const sw2 = await ready(axPage(AX_PAGE));
  sw2.chrome.scripting.executeScript = async () => [{ result: { ok: true, refs: {} } }];
  const only = await sw2.tool("take_snapshot", { mode: "ax", role: "checkbox" });
  assert.equal(only.result.count, 1);
  assert.match(only.result.snapshot, /checkbox "Subscribed"/);
});

// ─── Browser state ──────────────────────────────────────────────────
test("emulate sets locale, time zone and touch, and reset clears them", async () => {
  const sw = await ready();
  const r = await sw.tool("emulate", { locale: "de-DE", timezone: "Asia/Kolkata", touch: { maxTouchPoints: 2 } });
  assert.deepEqual(r.result.applied, ["locale de-DE", "timezone Asia/Kolkata", "touch"]);
  const sent = (m) => JSON.parse(JSON.stringify(sw.cdp.filter((c) => c.method === m).map((c) => c.params)));
  assert.deepEqual(sent("Emulation.setLocaleOverride"), [{ locale: "de-DE" }]);
  assert.deepEqual(sent("Emulation.setTimezoneOverride"), [{ timezoneId: "Asia/Kolkata" }]);
  assert.deepEqual(sent("Emulation.setTouchEmulationEnabled"), [{ enabled: true, maxTouchPoints: 2 }]);
  await sw.tool("emulate", { reset: true });
  assert.deepEqual(sent("Emulation.setLocaleOverride").at(-1), {});
  assert.deepEqual(sent("Emulation.setTimezoneOverride").at(-1), { timezoneId: "" });
  assert.deepEqual(sent("Emulation.setTouchEmulationEnabled").at(-1), { enabled: false });
});

test("upload_file hands CDP the element's objectId and checks the input", async () => {
  let kind = "multiple";
  const sw = await ready({
    cdp: {
      "Runtime.evaluate": ({ expression }) => (/missing/.test(expression) ? { result: { type: "object", subtype: "null" } } : { result: { objectId: "obj-7" } }),
      "Runtime.callFunctionOn": () => ({ result: { value: kind } }),
    },
  });
  const ok = await sw.tool("upload_file", { ref: "@e4", files: ["/tmp/a.pdf", "/tmp/b.pdf"] }, { confirmed: true, approvedFor: HERE });
  assert.equal(ok.result.success, true, JSON.stringify(ok.result));
  const set = sw.cdp.find((c) => c.method === "DOM.setFileInputFiles").params;
  assert.deepEqual(JSON.parse(JSON.stringify(set)), { files: ["/tmp/a.pdf", "/tmp/b.pdf"], objectId: "obj-7" });
  assert.match(sw.cdp.find((c) => c.method === "Runtime.evaluate").params.expression, /data-autodom-ref="e4"/);
  assert.ok(!sw.cdp.some((c) => c.method === "DOM.requestNode"), "no node-id round trip");

  kind = "single";
  const many = await sw.tool("upload_file", { selector: "#cv", files: ["/a", "/b"] }, { confirmed: true, approvedFor: HERE });
  assert.match(many.result.error, /takes one file/);
  kind = "no";
  const notFile = await sw.tool("upload_file", { selector: "#name", filePath: "/a" }, { confirmed: true, approvedFor: HERE });
  assert.match(notFile.result.error, /is not an <input type="file">/);
  const missing = await sw.tool("upload_file", { selector: "#missing", filePath: "/a" }, { confirmed: true, approvedFor: HERE });
  assert.match(missing.result.error, /File input not found/);
  kind = "single";
  const quoted = await sw.tool("upload_file", { selector: "input[name='cv']", filePath: "/a" }, { confirmed: true, approvedFor: HERE });
  assert.ok(quoted.result.success, "selectors with quotes are passed as data, not spliced");
});

test("a finished download reports its saved path, size and type", async () => {
  const sw = await ready();
  sw.chrome.downloads = {
    onCreated: { addListener(fn) { setTimeout(() => fn({ id: 3, filename: "", url: "https://crm.test/export", state: "in_progress" }), 5); }, removeListener() {} },
    onChanged: { addListener(fn) { setTimeout(() => fn({ id: 3, state: { current: "complete" } }), 15); }, removeListener() {} },
    search: async ({ id }) => (id === 3 ? [{ id: 3, filename: "/Users/me/Downloads/leads.csv", url: "https://crm.test/export", state: "complete", mime: "text/csv", fileSize: 2048 }] : []),
  };
  const r = await sw.tool("wait_for_download", { waitForComplete: true, timeout: 2000 });
  assert.deepEqual(JSON.parse(JSON.stringify(r.result)), {
    id: 3, filename: "/Users/me/Downloads/leads.csv", url: "https://crm.test/export", state: "complete", mime: "text/csv", bytes: 2048,
  });
});

test("cursor follows the dispatch document and stays off during disconnect", async () => {
  const sw = await ready();
  const draws = [];
  sw.chrome.scripting.executeScript = async (spec) => {
    draws.push(JSON.parse(JSON.stringify({ target: spec.target, args: spec.args, world: spec.world })));
    return [{}];
  };
  const result = await sw.run(`_consumeActionPointer(1, {
    frameId: 7, documentId: "frame-doc", result: { success: true,
      _autodomPointer: { x: 10, y: 30, width: 20, height: 20, from: { x: 0, y: 2, width: 4, height: 4 } }
    } })`);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { success: true });
  assert.deepEqual(draws, [{
    target: { tabId: 1, documentIds: ["frame-doc"] }, world: "ISOLATED",
    args: [{ x: 20, y: 40 }, { x: 2, y: 4 }, { labels: true, label: "Click", kind: "click", ttl: 1200 }],
  }]);
  await sw.run('isConnected = false; _consumeActionPointer(1, { result: { _autodomPointer: { x: 3, y: 5 } } })');
  assert.equal(draws.length, 1);
});

test("capture hides pointers across frames and restores the rule after a failed capture", async () => {
  const sw = await ready();
  const css = [];
  sw.chrome.scripting.insertCSS = async spec => css.push(["insert", spec]);
  sw.chrome.scripting.removeCSS = async spec => css.push(["remove", spec]);
  await assert.rejects(sw.run('_withoutActionCursor(1, () => { throw new Error("capture failed") })'), /capture failed/);
  assert.deepEqual(css.map(([method]) => method), ["insert", "remove"]);
  assert.equal(css[0][1], css[1][1]);
  assert.deepEqual(JSON.parse(JSON.stringify(css[0][1].target)), { tabId: 1, allFrames: true });
  assert.equal(css[0][1].origin, "USER");
  assert.match(css[0][1].css, /#__autodom_action_cursor/);
});

test("har_stop while a dialog is open: the recording comes back at once, and the session stays", async () => {
  // Chromium holds back every answer of a page that shows a dialog.
  let open = false;
  const held = (value) => () => (open ? new Promise(() => {}) : value);
  const sw = await ready({
    cdp: { "Network.disable": held({}), "Page.getFrameTree": () => ({ frameTree: { frame: { id: "f", url: "https://crm.test/" } } }) },
    scripts: { _pageWfStopRecording: held({ ok: true, wasRecording: true }) },
  });
  assert.equal((await sw.tool("har_start", {})).result.ok, true);
  const event = (method, params) => sw.chrome.debugger.onEvent.fire({ tabId: 1 }, method, params);
  event("Network.requestWillBeSent", { requestId: "1", request: { url: "https://crm.test/api", method: "GET", headers: {} }, timestamp: 1, wallTime: Date.now() / 1000, type: "Fetch" });
  open = true;
  event("Page.javascriptDialogOpening", { type: "confirm", message: "sure?" });
  const { result, ms } = await sw.tool("har_stop", {});
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.match(JSON.stringify(result.har), /crm\.test\/api/);
  assert.ok(ms < 2500, `it took ${ms} ms`);
  assert.equal(sw.detached.length, 0, "only this session can answer the dialog");
  assert.equal((await sw.tool("handle_dialog", { action: "accept" })).result.success, true);
});

test("a capture that is stopped ends only itself: emulation, rules and a trace keep their session", async () => {
  const uses = {
    emulation: ["emulate", { timezone: "Asia/Tokyo" }],
    network_rules: ["network_rules", { action: "add", rules: [{ urlPattern: "*x*", do: "block" }] }],
    trace: ["performance_start_trace", {}],
  };
  for (const [owner, [tool, params]] of Object.entries(uses)) {
    const sw = await ready();
    await sw.tool(tool, params);
    await sw.tool("get_console_logs", { stop: true });
    assert.deepEqual([sw.detached.length, sw.run(`_debuggerHolds.get(1)?.has("${owner}")`)], [0, true], owner);
    const off = sw.cdp.map((c) => c.method).filter((m) => m.endsWith(".disable"));
    assert.ok(off.includes("Runtime.disable") && off.includes("Log.disable"), `${owner}: ${off}`);
    // Network.disable would end the throttling and the like, too.
    assert.equal(off.includes("Network.disable"), owner !== "emulation", owner);
  }
  // With nothing else on the tab the debugging bar goes, as before, also when only dialogs are watched.
  const sw = await ready();
  await sw.tool("get_console_logs", {});
  sw.run('_dialogWatchTabs.add(1); _holdDebugger(1, "dialog"); _holdDebugger(1, "steps:x")');
  await sw.tool("get_console_logs", { stop: true });
  assert.deepEqual([sw.detached.length, sw.run("_dialogWatchTabs.has(1) || _debuggerHolds.has(1)")], [1, false]);
});

test("get_console_logs {stop} during a HAR recording leaves the recording alone", async () => {
  const sw = await ready({ cdp: { "Page.getFrameTree": () => ({ frameTree: { frame: { id: "f", url: "https://crm.test/" } } }) } });
  await sw.tool("get_console_logs", {});
  await sw.tool("har_start", { actions: false });
  const { result } = await sw.tool("get_console_logs", { stop: true });
  assert.equal(result.captureStopped, true);
  sw.chrome.debugger.onEvent.fire({ tabId: 1 }, "Network.requestWillBeSent", { requestId: "1", request: { url: "https://crm.test/api", method: "GET", headers: {} }, timestamp: 1, wallTime: Date.now() / 1000, type: "Fetch" });
  assert.equal(sw.detached.length, 0);
  assert.match(JSON.stringify((await sw.tool("har_stop", {})).result.har), /crm\.test\/api/);
  assert.equal(sw.detached.length, 1, "har_stop then ends what the console capture had begun");
});

test("a capture on a page that a dialog blocks ends in a clear error; a busy page is waited for", async () => {
  const never = () => new Promise(() => {});
  for (const tool of ["get_console_logs", "get_network_requests", "har_start"]) {
    // A dialog from before the watch: the page answers no command at all, and no script runs.
    const stuck = await ready({ cdp: { "Runtime.enable": never, "Performance.getMetrics": never } });
    stuck.run("PAGE_SILENT_FRESH_MS = 100");
    const run = stuck.chrome.scripting.executeScript;
    stuck.chrome.scripting.executeScript = (call) => (call.func.name.startsWith("_getActive") ? run(call) : never());
    const { result, ms } = await stuck.tool(tool, {});
    assert.equal(result.error, "PAGE_BLOCKED", `${tool}: ${JSON.stringify(result)}`);
    assert.match(result.hint, /dialog.*only the user can answer/i, tool);
    assert.match(result.hint, /may be busy/, tool);
    assert.ok(ms < 3000, `${tool} took ${ms} ms`);
    assert.equal(stuck.run("AutoDOMDebugCapture.isActive(1) || _debuggerAttached.has(1)"), false, `${tool}: nothing is left on the tab`);
    // A script that runs for long: the page answers nothing but this one.
    const busy = await ready({ cdp: { "Runtime.enable": () => new Promise((r) => setTimeout(r, 2500, {})), "Page.getFrameTree": () => ({ frameTree: { frame: { id: "f", url: "https://crm.test/" } } }) } });
    busy.run("PAGE_SILENT_FRESH_MS = 100");
    const waited = await busy.tool(tool, tool === "har_start" ? { actions: false } : {});
    assert.equal(waited.result.error, undefined, `${tool}: ${JSON.stringify(waited.result)}`);
    assert.ok(waited.ms >= 2400, tool);
  }
});

test("har_start on a page blocked after its console was captured: the same error, and the capture goes on", async () => {
  let open = false;
  const held = () => (open ? new Promise(() => {}) : {});
  const sw = await ready({ cdp: { "Network.enable": held, "Performance.getMetrics": held } });
  sw.run("PAGE_SILENT_MS = 100");
  await sw.tool("get_console_logs", {});
  open = true;
  const { result } = await sw.tool("har_start", {});
  assert.equal(result.error, "PAGE_BLOCKED");
  assert.equal(sw.run("AutoDOMDebugCapture.isActive(1)"), true);
  assert.equal((await sw.tool("har_status", {})).result.recording, false);
});

test("two frames ask at the same time: the first is closed by Chromium, the second is the user's, and nothing hangs", async () => {
  const sw = await ready({ cdp: { "Page.handleJavaScriptDialog": () => { throw new Error("No dialog is showing"); } } });
  const event = (method, params) => sw.chrome.debugger.onEvent.fire({ tabId: 1 }, `Page.javascriptDialog${method}`, params);
  // Chromium's order: the second opens, which closes the first, and only then says so.
  event("Opening", { type: "confirm", message: "first?" });
  event("Opening", { type: "confirm", message: "second?" });
  event("Closed", { result: false });
  const run = sw.chrome.scripting.executeScript;
  sw.chrome.scripting.executeScript = () => new Promise(() => {});
  for (const [tool, params] of [["get_page_info", {}], ["handle_dialog", { action: "accept" }], ["handle_dialog", { action: "accept" }]]) {
    const { result, ms } = await sw.tool(tool, params);
    assert.match(result.error, tool === "handle_dialog" ? /Only the user can answer/ : /^DIALOG_OPEN$/, JSON.stringify(result));
    assert.equal(result.dialog.message, "second?", tool);
    assert.match(result.hint || result.error, /"first\?".*Cancel.*only the user|Only the user.*"first\?".*Cancel/i, tool);
    assert.ok(ms < 1000, `${tool} took ${ms} ms`);
  }
  assert.equal(sw.cdp.some((c) => c.method === "Page.handleJavaScriptDialog"), false, "nothing is sent that cannot work");
  // The server hears that the first is over and the second still open, until the user answers it.
  const told = () => {
    const names = new Map();
    return sw.run("__ws").sent.filter((m) => /^DIALOG_(OPENED|CLOSED)$/.test(m.type)).map((m) => {
      if (m.dialog) names.set(m.key, m.dialog.message);
      return `${m.type} ${names.get(m.key)}`;
    });
  };
  assert.deepEqual(told(), ["DIALOG_OPENED first?", "DIALOG_OPENED second?", "DIALOG_CLOSED first?"]);
  // The user answers it, and the next dialog is as any other.
  event("Closed", { result: true });
  assert.equal(told().at(-1), "DIALOG_CLOSED second?");
  sw.chrome.scripting.executeScript = run;
  assert.equal((await sw.tool("get_page_info", {})).result.error, undefined);
  event("Opening", { type: "confirm", message: "third?" });
  event("Closed", { result: true });
  assert.equal(sw.run("_pendingDialogs.has(1)"), false);
});

// ── the debugging bar on a tab of the user's ────────────────────────────

const FRAME = { "Page.getFrameTree": () => ({ frameTree: { frame: { id: "f", url: "https://crm.test/" } } }) };
const dialogEvent = (sw, method, params) => sw.chrome.debugger.onEvent.fire({ tabId: 1 }, `Page.javascriptDialog${method}`, params);

test("on a tab AutoDOM does not own, watching for dialogs never keeps the session", async () => {
  for (const [start, end] of [
    [["emulate", { timezone: "Asia/Tokyo" }], ["emulate", { reset: true }]],
    [["get_console_logs", {}], ["get_console_logs", { stop: true }]],
  ]) {
    const sw = await ready();
    await sw.tool(...start);
    await sw.tool("click", { selector: "#save" });
    assert.equal(sw.run("_dialogWatchTabs.has(1)"), true, "it watches while the session is there");
    await sw.tool(...end);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual([sw.detached.length, sw.run("_dialogWatchTabs.has(1)")], [1, false], end[0]);
  }
  const both = await ready();
  await both.tool("emulate", { timezone: "Asia/Tokyo" });
  await both.tool("get_console_logs", {});
  await both.tool("click", { selector: "#save" });
  await both.tool("get_console_logs", { stop: true });
  assert.equal(both.detached.length, 0, "the emulation still needs it");
  await both.tool("emulate", { reset: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(both.detached.length, 1);
});

test("a detach that an open dialog held up is made up for, whoever answers", async () => {
  for (const who of ["agent", "user"]) {
    const sw = await ready({ cdp: FRAME });
    await sw.tool("har_start", { actions: false });
    await sw.tool("click", { selector: "#save" });
    dialogEvent(sw, "Opening", { type: "confirm", message: "sure?" });
    await sw.tool("har_stop", {});
    assert.equal(sw.detached.length, 0, "only this session can answer");
    if (who === "agent") await sw.tool("handle_dialog", { action: "accept" });
    else {
      dialogEvent(sw, "Closed", { result: true });
      // The page asks again at once: that one, too, needs the session.
      dialogEvent(sw, "Opening", { type: "confirm", message: "really?" });
      await new Promise((r) => setTimeout(r, 900));
      assert.equal(sw.detached.length, 0, "not between two dialogs");
      dialogEvent(sw, "Closed", { result: true });
    }
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(sw.detached.length, 1, who);
  }
});

test("a detach that is made up for waits for a call that is running on the tab", async () => {
  const sw = await ready({ cdp: FRAME });
  await sw.tool("har_start", { actions: false });
  await sw.tool("click", { selector: "#save" });
  dialogEvent(sw, "Opening", { type: "confirm", message: "sure?" });
  await sw.tool("har_stop", {});
  sw.run("var running = { tabId: 1 }; _inflightCallContexts.add(running)");
  dialogEvent(sw, "Closed", { result: true });
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(sw.detached.length, 0);
  sw.run("_inflightCallContexts.delete(running)");
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(sw.detached.length, 1);
});

test("a dialog that opens while a detach waits for a picture: the detach is still made up for", async () => {
  const sw = await ready();
  await sw.tool("get_console_logs", {});
  sw.run("var beforeDetach = _tabSize.beforeDetach; _tabSize.beforeDetach = () => new Promise((r) => (globalThis.goOn = r))");
  const stopped = sw.tool("get_console_logs", { stop: true });
  await new Promise((r) => setTimeout(r, 50));
  dialogEvent(sw, "Opening", { type: "confirm", message: "sure?" });
  sw.run("_tabSize.beforeDetach = beforeDetach; goOn()");
  await stopped;
  assert.equal(sw.detached.length, 0, "only this session can answer");
  dialogEvent(sw, "Closed", { result: true });
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(sw.detached.length, 1);
});

test("on AutoDOM's own tab the watch keeps the session, as before", async () => {
  const sw = await ready();
  sw.run("AutoDOMTabGroup.isOwnedByAnyClient = () => true");
  await sw.tool("click", { selector: "#save" });
  await sw.tool("emulate", { timezone: "Asia/Tokyo" });
  await sw.tool("emulate", { reset: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual([sw.detached.length, sw.run("_dialogWatchTabs.has(1)")], [0, true]);
});
