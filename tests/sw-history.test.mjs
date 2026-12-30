// Back and forward in the real worker: they go to the neighbouring entry of the tab's
// history, by the debugger session the tab already has or by the page's own history, and
// never open a session for it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { event, plain, ready } from "./helpers/sw-harness.mjs";

const EVENTS = ["onBeforeNavigate", "onCommitted", "onHistoryStateUpdated", "onReferenceFragmentUpdated"];

// goes(chrome, step): what the browser does when a page's own history is asked.
async function load({ goes, session = false, entries = 3, index = 1, ...page } = {}) {
  const asked = { go: [], attach: 0, goBack: 0, goForward: 0 };
  let chrome;
  const sw = await ready({
    local: { "autodom.features": { dialogWatch: "off" } },
    ...page,
    setup(c, ctx) {
      chrome = c;
      c.webNavigation = Object.fromEntries([...EVENTS, "onDOMContentLoaded", "onCompleted"].map((name) => [name, event()]));
      c.debugger && (c.debugger.attach = async () => void asked.attach++);
      c.tabs.goBack = async () => void asked.goBack++;
      c.tabs.goForward = async () => void asked.goForward++;
      page.setup?.(c, ctx, asked);
    },
    scripts: {
      _pageStepHistory: ([step]) => {
        asked.go.push(step);
        goes?.(chrome, step);
        return { entries };
      },
      ...page.scripts,
    },
    cdp: {
      "Page.getNavigationHistory": () => ({ currentIndex: index, entries: Array.from({ length: entries }, (_, id) => ({ id: 100 + id })) }),
      "Page.navigateToHistoryEntry": () => (setTimeout(() => goes?.(chrome, 0), 5), {}),
      ...page.cdp,
    },
  });
  if (session) {
    sw.run("_debuggerAttached.add(1); _dialogWatchTabs.add(1)");
  }
  return { ...sw, asked };
}
const begins = (chrome) => chrome.webNavigation.onBeforeNavigate.fire({ tabId: 1, frameId: 0, url: "https://crm.test/" });
const back = { action: "back" };

test("back and forward use the page's own history where there is no session, and open none", async () => {
  const sw = await load({ goes: begins });
  assert.deepEqual(plain((await sw.tool("navigate", back)).result), { success: true, action: "back" });
  assert.deepEqual(plain((await sw.tool("navigate", { action: "forward" })).result), { success: true, action: "forward" });
  assert.deepEqual(plain((await sw.tool("browser_navigate_back", {})).result), { success: true, action: "back" });
  assert.deepEqual(sw.asked, { go: [-1, 1, -1], attach: 0, goBack: 0, goForward: 0 });
  assert.equal(sw.calls.find((c) => c.name === "_pageStepHistory").world, "ISOLATED", "a page cannot replace what is called");
});

test("back and forward go by the session a tab already has", async () => {
  const sw = await load({ goes: begins, session: true });
  assert.equal((await sw.tool("navigate", back)).result.success, true);
  assert.equal((await sw.tool("navigate", { action: "forward" })).result.success, true);
  assert.deepEqual(plain(sw.cdp.filter((c) => c.method === "Page.navigateToHistoryEntry").map((c) => c.params)), [{ entryId: 100 }, { entryId: 102 }]);
  assert.deepEqual(sw.asked, { go: [], attach: 0, goBack: 0, goForward: 0 });
});

test("a tab whose debugging bar the user closed gets no new session", async () => {
  const always = { local: { "autodom.features": { dialogWatch: "always" } } };
  const closed = await load({ goes: begins, ...always });
  closed.run("_stepDisabledTabs.add(1)");
  assert.equal((await closed.tool("navigate", back)).result.success, true);
  assert.deepEqual([closed.asked.attach, closed.asked.go], [0, [-1]]);
  // The same tab without that: the setting opens one, as for every navigation.
  const open = await load({ goes: begins, ...always });
  assert.equal((await open.tool("navigate", back)).result.success, true);
  assert.deepEqual([open.asked.attach, open.asked.go], [1, []]);
});

test("entries of the same document count, and other tabs' navigations do not", async () => {
  for (const name of ["onHistoryStateUpdated", "onReferenceFragmentUpdated"]) {
    const sw = await load({ goes: (c) => c.webNavigation[name].fire({ tabId: 1, frameId: 0, transitionQualifiers: ["forward_back"] }) });
    assert.equal((await sw.tool("navigate", back)).result.success, true, name);
  }
  const sw = await load({
    goes: (c) => {
      c.webNavigation.onBeforeNavigate.fire({ tabId: 2, frameId: 0 });
      c.webNavigation.onBeforeNavigate.fire({ tabId: 1, frameId: 7 });
      c.webNavigation.onHistoryStateUpdated.fire({ tabId: 1, frameId: 0, transitionQualifiers: [] });
    },
  });
  assert.match((await sw.tool("navigate", back)).result.error, /no previous page/i);
});

test("the first and the last entry: a clear error", async () => {
  const first = await load({ session: true, index: 0 });
  assert.match((await first.tool("navigate", back)).result.error, /no previous page/i);
  const last = await load({ session: true, index: 2 });
  assert.match((await last.tool("navigate", { action: "forward" })).result.error, /no next page/i);
  assert.equal(last.cdp.some((c) => c.method === "Page.navigateToHistoryEntry"), false);

  const only = await load({ entries: 1 });
  const { result, ms } = await only.tool("navigate", back);
  assert.match(result.error, /no previous page/i);
  assert.ok(ms < 1000, `a history of one page needs no wait, it took ${ms} ms`);
  const end = await load({ entries: 3 }); // the page cannot say where in its history it is
  assert.match((await end.tool("navigate", { action: "forward" })).result.error, /no next page/i);
  // Nothing is left behind.
  for (const name of EVENTS) assert.equal(end.chrome.webNavigation[name].listeners.length, only.chrome.webNavigation[name].listeners.length, name);
});

test("a page that asks before it is left: the reply names the dialog", async () => {
  const sw = await load({ session: true, goes: (c) => c.debugger.onEvent.fire({ tabId: 1 }, "Page.javascriptDialogOpening", { type: "beforeunload", message: "" }) });
  const { result } = await sw.tool("navigate", back);
  assert.equal(result.interrupted, "dialog");
  assert.equal(result.page_changes.dialog.type, "beforeunload");
  assert.match(result.hint, /handle_dialog/);
});

test("a page that asks, in a tab without a session: an error that says the page is blocked", async () => {
  const sw = await load({ goes: (c) => (c.scripting.executeScript = () => new Promise(() => {})) });
  const { result } = await sw.tool("navigate", back);
  assert.equal(result.error, "PAGE_BLOCKED");
  assert.match(result.hint, /leave|dialog/);
});

test("a session that is gone falls back on the page's history", async () => {
  const sw = await load({ session: true, goes: begins, cdp: { "Page.getNavigationHistory": () => { throw new Error("Debugger is not attached to the tab with id: 1."); } } });
  assert.equal((await sw.tool("navigate", back)).result.success, true);
  assert.deepEqual(sw.asked.go, [-1]);
});

test("a page AutoDOM may not touch: the browser's own back, and its refusal is explained", async () => {
  const refuse = { scripts: { _pageStepHistory: () => { throw new Error("Cannot access a chrome:// URL"); } } };
  const works = await load({ ...refuse, setup: (c, _, asked) => (c.tabs.goBack = async () => (asked.goBack++, begins(c))) });
  assert.equal((await works.tool("navigate", back)).result.success, true);
  assert.equal(works.asked.goBack, 1);
  const fails = await load({ ...refuse, setup: (c) => (c.tabs.goBack = async () => { throw new Error("Cannot find a next page in history."); }) });
  assert.match((await fails.tool("navigate", back)).result.error, /navigate \{url\}/);
});

test("Firefox has no history commands: a session there makes no difference", async () => {
  const sw = await load({ gecko: true, goes: begins });
  sw.run("_debuggerAttached.add(1)");
  assert.equal((await sw.tool("navigate", back)).result.success, true);
  assert.deepEqual(sw.asked.go, [-1]);
});
