// A window that the page tried to open and the browser blocked (blocked-popups.js): what
// the page's side sees, and what an action's reply says of it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { event, ready } from "./helpers/sw-harness.mjs";

const read = (name) => readFileSync(new URL(`../extension/background/${name}`, import.meta.url), "utf8");
const source = read("senders.js") + read("blocked-popups.js");
const ROOT = "chrome-extension://autodom/";
const FROM_PAGE = { id: "autodom", url: "https://crm.test/lead/7", tab: { id: 1 } };

// A page with its own globals. opens: what the browser's window.open gives.
function makePage({ opens = () => null, baseTarget, own = false, active = false, slowStop = 0, sender = FROM_PAGE } = {}) {
  const listeners = [];
  const messages = event();
  // What stands for the browser's own function has to look native.
  const browsers = { open: (...args) => opens(...args) }.open.bind(null);
  Object.defineProperty(browsers, "name", { value: "open" });
  const window = {
    open: own ? function open(...args) { return opens(...args); } : browsers,
    addEventListener: (type, fn) => listeners.push([type, fn]),
    removeEventListener: (type, fn) => listeners.splice(listeners.findIndex((l) => l[0] === type && l[1] === fn), 1),
    dispatchEvent: (e) => [...listeners].forEach(([type, fn]) => type === e.type && fn(e)),
    CustomEvent: class { constructor(type, { detail = null } = {}) { Object.assign(this, { type, detail }); } },
    chrome: { runtime: { sendMessage: async (message) => messages.fire(message, sender) } },
    setTimeout: () => 1,
    clearTimeout() {},
    navigator: { userActivation: { isActive: active } },
    URL,
    document: { baseURI: "https://crm.test/lead/7", querySelector: () => (baseTarget ? { target: baseTarget } : null) },
  };
  window.window = window;
  let failing = false;
  let gone = false; // the page went on to another address
  const page = vm.createContext(window);
  // A function without a name in its source would print one; the browser's prints this.
  vm.runInContext(`{ const print = Function.prototype.toString; Function.prototype.toString = function () { return this.name === "open" && print.call(this).includes("[native code]") ? "function open() { [native code] }" : print.call(this); }; }`, page);
  const worker = vm.createContext({ chrome: { runtime: { id: "autodom", getURL: () => ROOT, onMessage: messages }, scripting: { executeScript: async ({ func, args }) => (func.name === "_pageStopWatchingOpens" && slowStop && (await new Promise((r) => setTimeout(r, slowStop))), gone ? [{ result: undefined }] : [{ result: vm.runInContext(`(${func})(...${JSON.stringify(args)})`, page) }]) } }, crypto: { randomUUID: () => (failing ? assert.fail("no key") : crypto.randomUUID()) }, setTimeout, clearTimeout });
  vm.runInContext(source, worker);
  const inputs = [];
  worker.AutoDOMUserInput = { seen: (tabId, { kind, at }) => inputs.push([tabId, at <= Date.now() && kind]), begun() {}, ended() {}, left: () => 0 };
  const element = (localName, attrs) => ({ localName, ...attrs, getAttribute: (name) => attrs[name] ?? null, hasAttribute: (name) => name in attrs });
  const happens = (type, on, { prevented = false, submitter } = {}) => {
    const e = { type, target: on, submitter, composedPath: () => [on], defaultPrevented: false };
    for (const [t, fn] of [...listeners]) if (t === type) fn(e);
    e.defaultPrevented = prevented;
  };
  const leaves = () => {
    window.dispatchEvent({ type: "pagehide" });
    gone = true;
  };
  return { window, listeners, element, happens, leaves, fail: (yes) => (failing = yes), inputs, watch: (more) => worker.AutoDOMBlockedPopups.watch(1, more) };
}
const plain = (v) => JSON.parse(JSON.stringify(v));

test("window.open that gives no window is reported with its full address, once the page is itself again", async () => {
  const page = makePage();
  const { open } = page.window;
  const stop = await page.watch();
  assert.notEqual(page.window.open, open);
  assert.deepEqual([page.window.open.name, page.window.open.length], [open.name, open.length]);
  assert.equal(page.window.open("/second?a"), null);
  assert.deepEqual(plain(await stop()), [{ url: "https://crm.test/second?a", sure: true }]);
  assert.equal(page.window.open, open);
  assert.equal(page.listeners.length, 0);
  assert.deepEqual(Object.keys(page.window).filter((k) => /[0-9a-f]{8}/.test(k)), []);
});

test("a window that opened is not reported; with noopener the page cannot know", async () => {
  const opened = {};
  const page = makePage({ opens: (_url, _name, features) => (/noopener/.test(features) ? null : opened) });
  const stop = await page.watch();
  assert.equal(page.window.open("/a"), opened);
  page.window.open("/b", "_blank", "noopener");
  assert.deepEqual(plain(await stop()), [{ url: "https://crm.test/b", sure: false }]);
});

test("a page that was in use as it opened a window says so, when the user's input matters", async () => {
  for (const [active, input, said] of [[true, true, [[1, "active"]]], [false, true, []], [true, false, []]]) {
    const page = makePage({ active, opens: () => ({}) });
    const stop = await page.watch({ input });
    page.window.open("/a");
    assert.deepEqual(plain(await stop()), []);
    assert.deepEqual(page.inputs.filter(([, kind]) => kind === "active"), said);
  }
});

test("a page whose CustomEvent throws still gets its window", async () => {
  const opened = {};
  const page = makePage({ active: true, opens: () => opened });
  await page.watch({ input: true });
  page.window.CustomEvent = class { constructor() { throw new Error("the page's own"); } };
  assert.equal(page.window.open("/a"), opened);
});

test("a page's own window.open is left alone: its null says nothing of the browser", async () => {
  const page = makePage({ own: true });
  const { open } = page.window;
  const stop = await page.watch();
  assert.equal(page.window.open, open);
  page.window.open("/in-page-dialog");
  assert.deepEqual(plain(await stop()), []);
});

test("a page without window.open: its links are watched, and nothing stays behind", async () => {
  const page = makePage();
  page.window.open = undefined;
  const stop = await page.watch();
  page.happens("click", page.element("a", { href: "https://crm.test/b", target: "_blank" }));
  assert.deepEqual(plain(await stop()), [{ url: "https://crm.test/b", sure: false }]);
  assert.deepEqual([page.listeners, page.window.open], [[], undefined]);
});

test("a new watch begins when the last one has left the page, also when that takes a while", async () => {
  for (const told of [true, false]) {
    const page = makePage({ slowStop: 30 });
    const { open } = page.window;
    const first = await page.watch();
    if (told) void first();
    const second = await page.watch();
    page.window.open("/a");
    assert.equal((await second()).length, 1);
    await first();
    assert.equal(page.window.open, open, "window.open is still wrapped");
    assert.equal(page.listeners.length, 0);
  }
});

test("what was blocked before the page went on to another address is known", async () => {
  const page = makePage();
  const stop = await page.watch();
  page.window.open("/a");
  page.happens("click", page.element("a", { href: "https://crm.test/b", target: "_blank" }));
  page.leaves();
  assert.deepEqual(plain(await stop()), [{ url: "https://crm.test/a", sure: true }, { url: "https://crm.test/b", sure: false }]);
});

test("a page that tries very often is still reported", async () => {
  const page = makePage();
  const stop = await page.watch();
  for (let i = 0; i < 150; i++) page.window.open(`/${i}`);
  assert.equal((await stop())[0].url, "https://crm.test/0");
});

test("an error of window.open reaches the page and is no blocked window", async () => {
  const page = makePage({ opens: () => { throw new SyntaxError("bad address"); } });
  const stop = await page.watch();
  assert.throws(() => page.window.open("http://"), /bad address/);
  assert.deepEqual(plain(await stop()), []);
});

test("links and forms that ask for a new tab may have been blocked, others not", async () => {
  const page = makePage();
  const { element, happens } = page;
  const link = (path, more = { target: "_blank" }) => element("a", { href: `https://crm.test${path}`, ...more });
  const stop = await page.watch();
  happens("click", link("/new"));
  happens("click", link("/same", {}));
  happens("click", link("/named", { target: "help" })); // may be there already
  happens("click", link("/file", { target: "_blank", download: "" }));
  happens("click", element("a", { href: "mailto:a@b.test", target: "_blank" }));
  happens("click", link("/handled"), { prevented: true });
  happens("click", element("button", {}));
  happens("submit", element("form", { action: "/report", target: "_blank" }));
  happens("submit", element("form", { action: "/here" }));
  happens("submit", element("form", { target: "_blank", method: "dialog" }));
  assert.deepEqual(plain(await stop()), [
    { url: "https://crm.test/new", sure: false },
    { url: "https://crm.test/report", sure: false },
  ]);
});

test("a link without a target of its own follows <base target>", async () => {
  const page = makePage({ baseTarget: "_blank" });
  const stop = await page.watch();
  page.happens("click", page.element("a", { href: "https://crm.test/x" }));
  assert.deepEqual(plain(await stop()), [{ url: "https://crm.test/x", sure: false }]);
});

// ── In the reply ────────────────────────────────────────────

const act = async ({ tried = [], opened = false, gecko = false, params = {} } = {}) => {
  const target = event();
  let sw;
  sw = await ready({
    gecko,
    setup: (chrome) => (chrome.webNavigation.onCreatedNavigationTarget = target),
    scripts: {
      _pageStopWatchingOpens: () => ({ doc: "1", tried }),
      _pageWfRunAction: () => {
        if (opened) {
          setTimeout(() => {
            sw.chrome.tabs.onCreated.fire({ id: 9, windowId: 1 });
            target.fire({ tabId: 9, sourceTabId: 1, url: "https://crm.test/new" });
            sw.chrome.tabs.onRemoved.fire(9, {}); // a download: it closes at once
          }, 300);
        }
        return { ok: true, tag: "BUTTON" };
      },
    },
  });
  return { sw, ...(await sw.tool("click", { selector: "#open", ...params })) };
};

test("a click whose window was blocked says so, and what to do", async () => {
  const { result } = await act({ tried: [{ url: "https://crm.test/new", sure: true }] });
  assert.equal(result.success, true);
  assert.deepEqual(result.page_changes.popup_blocked, { url: "https://crm.test/new" });
  assert.match(result.hint, /blocked .*open_new_tab.*click_at_coordinates/);
});

test("Firefox is told of no real click, which it cannot give", async () => {
  const { result } = await act({ gecko: true, tried: [{ url: "https://crm.test/new", sure: true }] });
  assert.deepEqual(result.page_changes.popup_blocked, { url: "https://crm.test/new" });
  assert.match(result.hint, /open_new_tab/);
  assert.doesNotMatch(result.hint, /click_at_coordinates/);
});

test("no false alarm: nothing tried, or a tab that came late and closed again", async () => {
  assert.equal("page_changes" in (await act()).result, false);
  const { result } = await act({ tried: [{ url: "https://crm.test/new", sure: false }], opened: true });
  assert.equal(result.page_changes?.popup_blocked, undefined, JSON.stringify(result));
  assert.equal(result.hint, undefined);
});

test("a link that opened no tab within a second was blocked", async () => {
  const { result, ms } = await act({ tried: [{ url: "https://crm.test/new", sure: false }] });
  assert.deepEqual(result.page_changes.popup_blocked, { url: "https://crm.test/new" });
  assert.ok(ms >= 1000 && ms < 2000, `${ms} ms`);
});

test("observe:false watches nothing", async () => {
  const { sw, result } = await act({ tried: [{ url: "https://crm.test/new", sure: true }], params: { observe: false } });
  assert.equal("page_changes" in result, false);
  assert.equal(sw.calls.some((c) => /Opens$/.test(c.name)), false);
});

const BLOCKED = [{ url: "https://crm.test/new", sure: true }];

test("a hint of the tool itself stays, before that of the blocked window", async () => {
  const { sw } = await act();
  const { hint, page_changes } = plain(sw.run(`_withBlocked({ success: true, hint: "First this." }, { url: "https://crm.test/new" }, { waited_ms: 5 })`));
  assert.match(hint, /^First this\. The browser blocked/);
  assert.deepEqual(page_changes, { waited_ms: 5, popup_blocked: { url: "https://crm.test/new" } });
});

test("a page that is blocked before the action is not left with the watch", async () => {
  const { sw } = await act();
  sw.calls.length = 0;
  sw.run("_beforeDeadline = async () => _BLOCKED");
  assert.equal((await sw.tool("click", { selector: "#open" })).result.error, "PAGE_BLOCKED");
  await new Promise((r) => setTimeout(r, 20));
  const names = sw.calls.map((c) => c.name).filter((n) => /Opens$/.test(n));
  assert.equal(names.at(-1), "_pageStopWatchingOpens", names.join());
});

test("a window that is blocked after a dialog is in the reply to handle_dialog, however many dialogs came first", async () => {
  let tried = [];
  const opening = (sw, message) => sw.chrome.debugger.onEvent.fire({ tabId: 1 }, "Page.javascriptDialogOpening", { type: "confirm", message });
  const sw = await ready({
    local: { "autodom.features": { dialogWatch: "always" } },
    scripts: {
      _pageStopWatchingOpens: () => ({ doc: "1", tried }),
      _pageWfRunAction: () => (opening(sw, "Open it?"), new Promise(() => {})),
    },
  });
  const { result } = await sw.tool("click", { selector: "#open" });
  assert.equal(result.page_changes?.dialog?.message, "Open it?", JSON.stringify(result));
  assert.equal(sw.calls.some((c) => c.name === "_pageStopWatchingOpens"), false);
  const first = sw.tool("handle_dialog", { action: "accept" });
  setTimeout(() => opening(sw, "Sure?"), 20);
  assert.equal((await first).result.page_changes, undefined);
  assert.equal((await sw.tool("get_page_info")).result.dialog.message, "Sure?");
  tried = BLOCKED;
  const last = (await sw.tool("handle_dialog", { action: "accept" })).result;
  assert.deepEqual([last.success, last.page_changes.popup_blocked.url], [true, "https://crm.test/new"]);
  assert.match(last.hint, /open_new_tab/);
});

test("when the user answers the dialog, a later handle_dialog names no window of that action", async () => {
  let tried = [];
  const dialogs = (sw) => ({
    open: (message) => sw.chrome.debugger.onEvent.fire({ tabId: 1 }, "Page.javascriptDialogOpening", { type: "confirm", message }),
    userAnswers: () => sw.chrome.debugger.onEvent.fire({ tabId: 1 }, "Page.javascriptDialogClosed", { result: true }),
  });
  const sw = await ready({
    local: { "autodom.features": { dialogWatch: "always" } },
    scripts: {
      _pageStopWatchingOpens: () => ({ doc: "1", tried }),
      _pageWfRunAction: () => (dialogs(sw).open("Open it?"), new Promise(() => {})),
    },
  });
  await sw.tool("click", { selector: "#open" });
  tried = BLOCKED;
  dialogs(sw).userAnswers();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sw.calls.at(-1).name, "_pageStopWatchingOpens", "the watch goes on");
  dialogs(sw).open("Something else?");
  await sw.tool("get_page_info");
  const { result } = await sw.tool("handle_dialog", { action: "accept" });
  assert.deepEqual([result.success, result.page_changes, result.hint], [true, undefined, undefined]);
});

test("an answer that fails while the dialog stays open keeps the watch for the next try", async () => {
  let fails = true;
  const sw = await ready({
    local: { "autodom.features": { dialogWatch: "always" } },
    cdp: {
      "Page.handleJavaScriptDialog": (_params, chrome) => {
        if (fails) throw new Error("try again");
        chrome.debugger.onEvent.fire({ tabId: 1 }, "Page.javascriptDialogClosed", {});
      },
    },
    scripts: {
      _pageStopWatchingOpens: () => ({ doc: "1", tried: BLOCKED }),
      _pageWfRunAction: () => (sw.chrome.debugger.onEvent.fire({ tabId: 1 }, "Page.javascriptDialogOpening", { type: "confirm", message: "sure?" }), new Promise(() => {})),
    },
  });
  await sw.tool("click", { selector: "#open" });
  const { executeScript } = sw.chrome.scripting;
  sw.chrome.scripting.executeScript = async (call) => (/Opens$/.test(call.func.name) ? executeScript(call) : new Promise(() => {})); // blocked by the dialog
  assert.ok((await sw.tool("handle_dialog", { action: "accept" })).result.error);
  fails = false;
  const { result } = await sw.tool("handle_dialog", { action: "accept" });
  assert.equal(result.page_changes?.popup_blocked?.url, "https://crm.test/new", JSON.stringify(result));
});

test("what a page forges with the watch's key breaks neither this action nor the next ones", async () => {
  const good = { url: "https://crm.test/a", sure: true };
  const forged = ["null", "no JSON", ...[null, "x", {}, [null], [{ url: 5, sure: true }], [{ url: "https://crm.test/a", sure: "yes" }], Array(500).fill(good)].map((tried) => JSON.stringify({ doc: "x", tried }))];
  for (const told of forged) {
    let key;
    const sw = await ready({
      scripts: {
        _pageWatchOpens: (args) => void (key = args[0]),
        _pageWfRunAction: () => {
          sw.chrome.runtime.onMessage.fire({ type: "AUTODOM_BLOCKED_OPENS", key, told }, { id: sw.chrome.runtime.id, url: "https://crm.test/", tab: { id: 1 } }, () => {});
          return { ok: true, tag: "BUTTON" };
        },
      },
    });
    for (let n = 1; n <= 2; n++) {
      const { result } = await sw.tool("click", { selector: "#open" });
      assert.deepEqual([result.success, result.error, result.page_changes], [true, undefined, undefined], `${told.slice(0, 60)}, click ${n}`);
    }
  }
});

test("a page that changes the end of the watch breaks nothing either", async () => {
  const sw = await ready({ scripts: { _pageStopWatchingOpens: () => ({ doc: {}, tried: [null] }) } });
  for (let n = 1; n <= 2; n++) assert.equal((await sw.tool("click", { selector: "#open" })).result.success, true, `click ${n}`);
});

test("a watch that failed is not kept", async () => {
  const page = makePage();
  page.fail(true);
  await assert.rejects(page.watch());
  page.fail(false);
  const stop = await page.watch();
  page.window.open("/a");
  assert.equal((await stop()).length, 1);
});

test("what a page tried to open is taken from a page of the watched tab only", async () => {
  const tries = async (sender) => {
    const page = makePage({ sender });
    const stop = await page.watch();
    page.window.open("/next");
    page.happens("click", page.element("a", { href: "https://crm.test/b", target: "_blank" }));
    page.leaves();
    return plain(await stop()).length;
  };
  assert.ok((await tries(FROM_PAGE)) > 0);
  for (const [what, sender] of [
    ["another tab", { ...FROM_PAGE, tab: { id: 2 } }],
    ["another add-on", { ...FROM_PAGE, id: "other" }],
    ["a page of the extension in a tab", { ...FROM_PAGE, url: `${ROOT}popup/popup.html` }],
    ["the panel", { id: "autodom", url: `${ROOT}sidepanel/index.html` }],
    ["nobody", undefined],
  ]) assert.equal(await tries(sender ?? {}), 0, what);
});
