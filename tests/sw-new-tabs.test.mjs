// Tabs and popups that pages open, as the tools see them. Which of them are AutoDOM's is
// decided in tab-isolation.js (tests/tab-isolation.test.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { event, ready } from "./helpers/sw-harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The user's tab 2 is in front. AutoDOM works in tab 10, its own, in the background.
async function load(page = {}) {
  let ids = 50;
  const windows = new Map([[1, { id: 1, type: "normal", state: "normal", focused: true }]]);
  const sw = await ready({
    ...page,
    setup(chrome) {
      chrome.webNavigation.onCreatedNavigationTarget = event();
      Object.assign(chrome.windows, {
        onCreated: event(),
        onRemoved: event(),
        onFocusChanged: event(),
        async get(id, { populate } = {}) {
          if (!windows.has(id)) throw new Error(`No window with id: ${id}`);
          return { ...windows.get(id), ...(populate && { tabs: tabsIn(id) }) };
        },
        getAll: async ({ populate, windowTypes } = {}) =>
          [...windows.values()].filter((w) => !windowTypes || windowTypes.includes(w.type)).map((w) => ({ ...w, ...(populate && { tabs: tabsIn(w.id) }) })),
        getLastFocused: async () => ({ ...windows.get(1) }),
        update: async (id, props) => void focused.push([id, props]),
      });
      page.setup?.(chrome);
    },
  });
  const { chrome, tabs } = sw;
  const focused = [];
  const grouped = [];
  const tabsIn = (windowId) => [...tabs.values()].filter((t) => t.windowId === windowId).map((t) => ({ ...t }));
  const add = (tab) => tabs.set(tab.id, { windowId: 1, active: false, title: "", status: "complete", url: "about:blank", ...tab }).get(tab.id);
  const show = (id) => {
    for (const t of tabs.values()) if (t.windowId === tabs.get(id).windowId) t.active = t.id === id;
    chrome.tabs.onActivated.fire({ tabId: id, windowId: tabs.get(id).windowId });
  };
  Object.assign(chrome.tabs, {
    create: async (props) => ({ ...add({ id: ids++, ...props }) }),
    update: async (id, props) => (props.active && show(id), { ...tabs.get(id) }),
    remove: async (id) => {
      const { windowId } = tabs.get(id);
      tabs.delete(id);
      if (!tabsIn(windowId).length) windows.delete(windowId);
      chrome.tabs.onRemoved.fire(id, {});
    },
    query: async (q = {}) => [...tabs.values()].filter((t) => (q.windowId == null || t.windowId === q.windowId) && (q.active == null || t.active === q.active)).map((t) => ({ ...t })),
    // Grouping a tab of another window moves it there, and an empty window closes.
    group: async ({ tabIds, groupId }) => {
      for (const id of tabIds) {
        const from = tabs.get(id).windowId;
        grouped.push(id);
        tabs.get(id).windowId = 1;
        if (!tabsIn(from).length) windows.delete(from);
      }
      return groupId ?? 7;
    },
  });
  chrome.tabGroups = { get: async (id) => ({ id, windowId: 1 }), update: async () => {}, onRemoved: event() };
  add({ id: 2, url: "https://user.test/" });
  show(2);
  await sw.tool("unpin_tab");
  const { result } = await sw.tool("open_new_tab", { url: "https://crm.test/own" });
  const own = result.tabId;
  // What the browser tells when the page in `source` opens a tab, or a window.
  const opens = (source, { url = "https://crm.test/child", type } = {}) => {
    const inFront = [...tabs.values()].find((t) => t.windowId === 1 && t.active);
    const windowId = type ? ids++ : 1;
    if (type) windows.set(windowId, { id: windowId, type, state: "normal", focused: true, width: 300, height: 200 });
    if (type) chrome.windows.onCreated.fire({ ...windows.get(windowId) });
    const tab = add({ id: ids++, windowId, openerTabId: type ? source : inFront.id, url: "", pendingUrl: url });
    chrome.tabs.onCreated.fire({ ...tab });
    show(tab.id);
    if (source) chrome.webNavigation.onCreatedNavigationTarget.fire({ tabId: tab.id, sourceTabId: source, sourceFrameId: 0, url });
    return { tabId: tab.id, windowId };
  };
  return { ...sw, own, add, show, opens, windows, focused, grouped, front: () => [...tabs.values()].find((t) => t.windowId === 1 && t.active).id };
}

test("wait_for_new_tab: a tab that AutoDOM's page opens in the background, with its address", async () => {
  const sw = await load();
  const waiting = sw.tool("wait_for_new_tab", { timeout: 1000 });
  await sleep(20);
  const { tabId } = sw.opens(sw.own);
  const { result } = await waiting;
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual([result.newTab.id, result.newTab.url], [tabId, "https://crm.test/child"]);
  assert.equal(sw.front(), 2, "the user's tab is not in front");
  assert.equal((await sw.tool("__get_pinned_tab")).result.tabId, tabId);
});

test("wait_for_new_tab: tabs the user opens meanwhile are not taken for it", async () => {
  const sw = await load();
  const waiting = sw.tool("wait_for_new_tab", { timeout: 300 });
  await sleep(20);
  const theirs = sw.opens(2).tabId;
  sw.add({ id: 90, openerTabId: 2 });
  sw.chrome.tabs.onCreated.fire({ ...sw.tabs.get(90) });
  const { result, ms } = await waiting;
  assert.deepEqual([result.success, result.error], [false, "No new tab opened within 300ms"]);
  assert.ok(ms < 800, `it took ${ms} ms`);
  assert.deepEqual([theirs, 90].map((id) => sw.run(`AutoDOMTabGroup.clientOwning(${id})`)), [null, null]);
});

test("a tab that opens and closes at once does not end the wait", async () => {
  const sw = await load();
  const waiting = sw.tool("wait_for_new_tab", { timeout: 1000 });
  await sleep(20);
  await sw.chrome.tabs.remove(sw.opens(sw.own).tabId);
  await sleep(50);
  const { tabId } = sw.opens(sw.own);
  assert.equal((await waiting).result.newTab?.id, tabId);
});

test("page_changes.new_tabs names what the page opened in the background, and no tab of the user's", async () => {
  const sw = await load({
    scripts: {
      _pageWfRunAction: () => {
        sw.opens(2);
        opened = sw.opens(sw.own).tabId;
        return { ok: true };
      },
    },
  });
  let opened;
  const { result } = await sw.tool("click", { selector: "#open" });
  assert.deepEqual(result.page_changes?.new_tabs?.map((t) => t.tabId), [opened], JSON.stringify(result));
});

test("a click sent while wait_for_new_tab waits runs at once, and its tab is the answer", async () => {
  const sw = await load({ scripts: { _pageWfRunAction: () => (sw.opens(sw.own), { ok: true }) } });
  const waiting = sw.tool("wait_for_new_tab", { timeout: 1000 });
  await sleep(20);
  const click = await sw.tool("click", { selector: "#open" });
  assert.ok(click.ms < 500, `the click took ${click.ms} ms`);
  assert.equal((await waiting).result.newTab?.id, click.result.page_changes.new_tabs[0].tabId);
});
