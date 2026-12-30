// A window that the page tried to open and the browser blocked (blocked-popups.js): what
// the page's side sees, and what an action's reply says of it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { event, ready } from "./helpers/sw-harness.mjs";

const source = readFileSync(new URL("../extension/background/blocked-popups.js", import.meta.url), "utf8");

// A page with its own globals. opens: what the browser's window.open gives.
function makePage({ opens = () => null, baseTarget } = {}) {
  const listeners = [];
  const window = {
    open: function open(...args) { return opens(...args); },
    addEventListener: (type, fn) => listeners.push([type, fn]),
    removeEventListener: (type, fn) => listeners.splice(listeners.findIndex((l) => l[0] === type && l[1] === fn), 1),
    setTimeout: () => 1,
    clearTimeout() {},
    URL,
    document: { baseURI: "https://crm.test/lead/7", querySelector: () => (baseTarget ? { target: baseTarget } : null) },
  };
  window.window = window;
  const page = vm.createContext(window);
  const worker = vm.createContext({ chrome: { scripting: { executeScript: async ({ func, args }) => [{ result: vm.runInContext(`(${func})(...${JSON.stringify(args)})`, page) }] } }, crypto, setTimeout, clearTimeout });
  vm.runInContext(source, worker);
  const element = (localName, attrs) => ({ localName, ...attrs, getAttribute: (name) => attrs[name] ?? null, hasAttribute: (name) => name in attrs });
  const happens = (type, on, { prevented = false, submitter } = {}) => {
    const e = { type, target: on, submitter, composedPath: () => [on], defaultPrevented: false };
    for (const [t, fn] of [...listeners]) if (t === type) fn(e);
    e.defaultPrevented = prevented;
  };
  return { window, listeners, element, happens, watch: () => worker.AutoDOMBlockedPopups.watch(1) };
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
      _pageStopWatchingOpens: () => tried,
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
