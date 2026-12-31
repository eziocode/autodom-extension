// Tabs and popups that pages open, as the tools see them. Which of them are AutoDOM's is
// decided in tab-isolation.js (tests/tab-isolation.test.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { event, plain, ready } from "./helpers/sw-harness.mjs";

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
        async remove(id) {
          if (!windows.has(id)) throw new Error(`No window with id: ${id}`);
          for (const tab of tabsIn(id)) await chrome.tabs.remove(tab.id);
        },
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
        Object.assign(tabs.get(id), { windowId: 1, groupId: groupId ?? 7 });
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
  const opens = (source, { url = "https://crm.test/child", type, frameId = 0 } = {}) => {
    const inFront = [...tabs.values()].find((t) => t.windowId === 1 && t.active);
    const windowId = type ? ids++ : 1;
    if (type) windows.set(windowId, { id: windowId, type, state: "normal", focused: true, width: 300, height: 200 });
    if (type) chrome.windows.onCreated.fire({ ...windows.get(windowId) });
    const tab = add({ id: ids++, windowId, openerTabId: type ? source : inFront.id, url: "", pendingUrl: url });
    chrome.tabs.onCreated.fire({ ...tab });
    show(tab.id);
    if (source) chrome.webNavigation.onCreatedNavigationTarget.fire({ tabId: tab.id, sourceTabId: source, sourceFrameId: frameId, url });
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

// ── Popup windows ───────────────────────────────────────────

const POPUP = { type: "popup" };
const popupsOf = async (sw) => (await sw.tool("list_popups", { popupsOnly: true })).result.windows.map((w) => w.windowId);

test("a popup of AutoDOM's page stays a popup and is the answer of wait_for_popup", async () => {
  const sw = await load();
  const waiting = sw.tool("wait_for_popup", { timeout: 1000 });
  await sleep(20);
  const { tabId, windowId } = sw.opens(sw.own, POPUP);
  const { result } = await waiting;
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual([result.window.windowId, result.window.type, result.activeTab.id, result.activeTab.url, result.hint], [windowId, "popup", tabId, "https://crm.test/child", undefined]);
  assert.deepEqual(await popupsOf(sw), [windowId]);
  assert.equal(sw.grouped.includes(tabId), false);
  assert.equal((await sw.tool("__get_pinned_tab")).result.tabId, tabId);
  assert.deepEqual(plain(sw.focused), [[1, { focused: true }]], "the user's window comes back to the front");
});

test("wait_for_popup: AutoDOM's own popup is the answer, also when another one came first", async () => {
  const sw = await load();
  const waiting = sw.tool("wait_for_popup", { timeout: 1500 });
  await sleep(20);
  sw.opens(2, POPUP);
  await sleep(400);
  const { windowId } = sw.opens(sw.own, POPUP);
  assert.equal((await waiting).result.window?.windowId, windowId);
});

test("wait_for_popup: another page's popup is no answer, and named at the end of the time", async () => {
  const sw = await load();
  const waiting = sw.tool("wait_for_popup", { timeout: 300 });
  await sleep(20);
  const { tabId, windowId } = sw.opens(2, POPUP);
  const { result, ms } = await waiting;
  assert.deepEqual([result.success, result.error, result.window], [false, "No new popup/window opened within 300ms", undefined]);
  assert.match(result.hint, new RegExp(`Window ${windowId} opened meanwhile, but not from AutoDOM's page.*pin_tab.*${tabId}`));
  assert.ok(ms >= 300 && ms < 800, `${ms} ms`);
  assert.equal((await sw.tool("__get_pinned_tab")).result.tabId, sw.own);
});

test("wait_for_popup answers in time whatever becomes of the popup", async () => {
  const sw = await load();
  const waiting = sw.tool("wait_for_popup", { timeout: 300 });
  await sleep(20);
  await sw.chrome.tabs.remove(sw.opens(sw.own, POPUP).tabId);
  await sw.chrome.tabs.remove(sw.opens(2, POPUP).tabId);
  const { result, ms } = await waiting;
  assert.deepEqual([result.success, result.error], [false, "No new popup/window opened within 300ms"]);
  assert.ok(ms < 800, `${ms} ms`);
});

test("wait_for_popup without isolation answers too when the popup closes at once", async () => {
  const sw = await load({ local: { isolationEnabled: false } });
  const waiting = sw.tool("wait_for_popup", { timeout: 600 });
  await sleep(20);
  await sw.chrome.tabs.remove(sw.opens(2, POPUP).tabId);
  assert.equal((await waiting).result.error, "No new popup/window opened within 600ms");
});

// What a session is told of a window of the user's (refuseWindow in tab-isolation.js).
const USERS = (windowId) => new RegExp(`^TAB_IN_USE: window ${windowId} is the user's\\. .*pin_tab \\{tabId\\}`);

test("switch_to_popup: AutoDOM's popup becomes the target; another page's is refused, and the way is named", async () => {
  const sw = await load();
  const mine = sw.opens(sw.own, POPUP);
  const theirs = sw.opens(2, POPUP);
  await sleep(20);
  const refused = (await sw.tool("switch_to_popup", { windowId: theirs.windowId })).result;
  assert.match(refused.error, USERS(theirs.windowId));
  assert.equal(refused.success, undefined);
  assert.equal((await sw.tool("__get_pinned_tab")).result.tabId, sw.own, "the target is what it was");
  const { result } = await sw.tool("switch_to_popup", { windowId: mine.windowId });
  assert.deepEqual([result.success, result.activeTab.id], [true, mine.tabId]);
  assert.equal((await sw.tool("__get_pinned_tab")).result.tabId, mine.tabId);
  assert.match((await sw.tool("switch_to_popup", { windowId: mine.windowId, tabId: 2 })).result.error, /^TAB_IN_USE: tab 2 is the user's/);
  assert.match((await sw.tool("switch_to_popup", { windowId: 12345 })).result.error, /^Failed to switch to window/);
});

test("pin_tab adopts another page's popup and leaves it a popup; finish_session does not close it", async () => {
  const sw = await load();
  const mine = sw.opens(sw.own, POPUP);
  const theirs = sw.opens(2, POPUP);
  await sleep(20);
  assert.equal((await sw.tool("pin_tab", { tabId: theirs.tabId })).result.adopted, true);
  assert.equal(sw.tabs.get(theirs.tabId).windowId, theirs.windowId);
  const before = [...sw.tabs.keys()];
  const { result } = await sw.tool("finish_session");
  assert.deepEqual(result.closed.sort(), [sw.own, mine.tabId].sort());
  assert.equal(sw.windows.has(mine.windowId), false);
  assert.equal(sw.windows.has(theirs.windowId), true);
  assert.deepEqual([...sw.tabs.keys()], before.filter((id) => ![sw.own, mine.tabId].includes(id)), "no blank tab is left for the popup");
});

test("closing AutoDOM's own popup takes the window along, by every tool that closes a tab", async () => {
  for (const close of [(sw, tabId) => sw.tool("close_tab", { tabId }), (sw, tabId) => sw.tool("browser_tabs", { action: "close", tabId }), (sw) => sw.tool("browser_close")]) {
    const sw = await load();
    const { tabId, windowId } = sw.opens(sw.own, POPUP);
    await sleep(20);
    await sw.tool("switch_to_popup", { windowId });
    const before = [...sw.tabs.keys()];
    const { result } = await close(sw, tabId);
    assert.equal(result.closedTabId, tabId, JSON.stringify(result));
    assert.deepEqual([...sw.tabs.keys()], before.filter((id) => id !== tabId));
    assert.equal(sw.windows.has(windowId), false);
  }
});

test("close_tab on the last tab of a normal window still leaves a blank one", async () => {
  const sw = await load();
  sw.tabs.delete(1);
  sw.tabs.delete(2);
  assert.equal((await sw.tool("close_tab", { tabId: sw.own })).result.success, true);
  assert.deepEqual([...sw.tabs.values()].map((t) => t.url), ["about:blank"]);
});

test("finish_session leaves a tab open that the user may have opened, and says so", async () => {
  const sw = await load();
  sw.show(sw.own);
  const waiting = sw.tool("wait_for_new_tab", { timeout: 1000 });
  await sleep(20);
  const { tabId } = sw.opens(sw.own);
  assert.equal((await waiting).result.newTab?.id, tabId);
  assert.equal((await sw.tool("__get_pinned_tab")).result.tabId, tabId);
  const { result } = await sw.tool("finish_session");
  assert.deepEqual([plain(result.closed), plain(result.leftOpen)], [[sw.own], [tabId]]);
  assert.match(result.note, new RegExp(`leftOpen stay open.*${tabId}`));
  assert.equal(sw.tabs.has(tabId), true);
});

test("a tab that a workflow step opens from the page in front is taken in", async () => {
  const sw = await load();
  sw.show(sw.own);
  const before = sw.opens(sw.own).tabId;
  sw.show(sw.own);
  sw.ctx.__tab = sw.own;
  sw.run(`workflowEngine.mayAct = () => ({ go: true })`);
  sw.chrome.runtime.onMessage.fire({ type: "AUTODOM_WF_ACT", token: "r:1" }, { id: sw.chrome.runtime.id, url: "https://crm.test/", tab: { id: sw.own } }, () => {});
  const { tabId } = sw.opens(sw.own);
  await sleep(20);
  // The page opened the first one by itself, with nobody touching it.
  assert.deepEqual(plain((await sw.tool("finish_session")).result.leftOpen), [before, tabId]);
  assert.deepEqual([before, tabId].map((id) => sw.tabs.has(id)), [true, true]);
});

test("the waits say DIALOG_OPEN, also for a dialog that opens meanwhile", async () => {
  for (const tool of ["wait_for_new_tab", "wait_for_popup"]) {
    const sw = await load();
    const open = () => sw.chrome.debugger.onEvent.fire({ tabId: sw.own }, "Page.javascriptDialogOpening", { type: "confirm", message: "sure?" });
    const waiting = sw.tool(tool, { timeout: 1500 });
    await sleep(30);
    open();
    const during = await waiting;
    assert.deepEqual([during.result.error, during.result.dialog?.message], ["DIALOG_OPEN", "sure?"], tool);
    assert.ok(during.ms < 1000);
    const after = await sw.tool(tool, { timeout: 1500 });
    assert.equal(after.result.error, "DIALOG_OPEN");
    assert.ok(after.ms < 1000);
  }
});

test("a wait that ends does not take the target from a tab chosen meanwhile, and says so", async () => {
  const sw = await load();
  const waiting = sw.tool("wait_for_new_tab", { timeout: 1500 });
  await sleep(20);
  const chosen = (await sw.tool("open_new_tab", { url: "https://crm.test/other" })).result.tabId;
  const { tabId } = sw.opens(sw.own);
  const { result } = await waiting;
  assert.equal(result.newTab.id, tabId);
  assert.match(result.hint, new RegExp(`switch_tab \\{tabId: ${tabId}\\}`));
  assert.equal((await sw.tool("__get_pinned_tab")).result.tabId, chosen);
});

// ── close_popup closes AutoDOM's own popups only ────────────

const NOT_OURS = (windowId, tabId) => new RegExp(`^Window ${windowId} was not opened by AutoDOM's page, so it is protected\\. .*pin_tab \\{tabId: ${tabId}\\}`);

test("close_popup closes a popup of AutoDOM's page", async () => {
  const sw = await load();
  const mine = sw.opens(sw.own, POPUP);
  await sleep(20);
  const { result } = await sw.tool("close_popup", { windowId: mine.windowId });
  assert.deepEqual(plain(result), { success: true, closedWindowId: mine.windowId });
  assert.equal(sw.windows.has(mine.windowId), false);
});

test("close_popup refuses the user's popup, one of an unknown page, and one that also holds a tab of the user's", async () => {
  const sw = await load();
  const theirs = sw.opens(2, POPUP);
  const unknown = sw.opens(null, POPUP);
  const mixed = sw.opens(sw.own, POPUP);
  sw.add({ id: 95, windowId: mixed.windowId });
  await sleep(20);
  for (const [{ windowId }, tabId, text] of [
    [theirs, theirs.tabId, USERS(theirs.windowId)],
    [unknown, unknown.tabId, USERS(unknown.windowId)],
    [mixed, 95, USERS(mixed.windowId)],
  ]) {
    const { result } = await sw.tool("close_popup", { windowId });
    assert.match(result.error, text);
    assert.equal(sw.windows.has(windowId), true);
    assert.equal(sw.tabs.has(tabId), true);
  }
});

test("close_popup gives a lent popup, or one the user may have opened, back to them and says so", async () => {
  const sw = await load();
  const lent = sw.opens(2, POPUP);
  assert.equal((await sw.tool("pin_tab", { tabId: lent.tabId })).result.adopted, true);
  await sw.tool("switch_tab", { tabId: sw.own });
  sw.show(sw.own); // the user looks at AutoDOM's page
  const waiting = sw.tool("wait_for_popup", { timeout: 1000 });
  await sleep(20);
  const maybe = sw.opens(sw.own, POPUP);
  assert.equal((await waiting).result.window?.windowId, maybe.windowId);
  for (const { tabId, windowId } of [lent, maybe]) {
    const { result } = await sw.tool("close_popup", { windowId });
    assert.deepEqual([result.success, result.released, result.restoredTabIds?.join(), result.closedWindowId], [true, true, String(tabId), undefined], JSON.stringify(result));
    assert.match(result.note, new RegExp(`Window ${windowId} was not closed`));
    assert.equal(sw.windows.has(windowId), true);
    assert.equal(sw.run(`AutoDOMTabGroup.clientOwning(${tabId})`), null);
  }
});

test("close_popup and switch_to_popup refuse another client's popup, without the way of pin_tab", async () => {
  const sw = await load();
  const { windowId } = sw.opens(sw.own, POPUP);
  await sleep(20);
  for (const tool of ["close_popup", "switch_to_popup"]) {
    const { error } = (await sw.tool(tool, { windowId }, "other")).result;
    assert.equal(error, `TAB_IN_USE: window ${windowId} is in use by another AutoDOM session.`, tool);
    assert.doesNotMatch(error, /pin_tab/);
  }
  assert.equal(sw.windows.has(windowId), true);
});

test("close_popup: a normal window and one that is not there are errors", async () => {
  const sw = await load();
  assert.match((await sw.tool("close_popup", { windowId: 1 })).result.error, USERS(1));
  for (const id of [...sw.tabs.keys()]) if (id !== sw.own) sw.tabs.delete(id); // now all of it is the session's
  assert.match((await sw.tool("close_popup", { windowId: 1 })).result.error, /^Refusing to close window 1: not a popup window/);
  assert.match((await sw.tool("close_popup", { windowId: 777 })).result.error, /^Failed to close window: No window with id: 777/);
});

// Isolation off. A click of the caller's opens a popup from the page in tab own. The page tells
// of input through input(), and when it is asked. from: the frame that opens the popup.
async function plainly({ from = 0 } = {}) {
  let popup;
  let during = () => {};
  const sw = await load({
    local: { isolationEnabled: false },
    scripts: {
      _pageWfRunAction: () => (during(), (popup = sw.opens(sw.own, { ...POPUP, frameId: from })), { ok: true, tag: "BUTTON" }),
      _pageTellOpens: () => void (since ??= Date.now()),
      _pageLastInputs: () => since && { began: 0, since, inputs },
    },
  });
  let since;
  const inputs = [];
  const { executeScript } = sw.chrome.scripting;
  sw.chrome.scripting.executeScript = async (call) => (await executeScript(call)).map((entry) => ({ frameId: 0, ...entry }));
  await sw.tool("unpin_tab");
  const click = async (client, what = () => {}) => {
    during = what;
    await sw.tool("pin_tab", { tabId: sw.own }, client);
    await sw.tool("click", { selector: "#open" }, client);
    return popup;
  };
  // What the script in the page says of a trusted event.
  const input = (kind, at = Date.now(), place = {}, id = Math.random()) =>
    inputs.push({ id, kind, at, ...place }) && sw.chrome.runtime.onMessage.fire({ type: "AUTODOM_PAGE_INPUT", id, kind, at, ...place }, { id: sw.chrome.runtime.id, url: "https://crm.test/", tab: { id: sw.own } }, () => {});
  // The user turns to a window: the browser then calls its tab the active one.
  const looksAt = (tabId) => {
    const { query } = sw.chrome.tabs;
    sw.chrome.tabs.query = async (q = {}) => (q.active && q.currentWindow ? [{ ...sw.tabs.get(tabId) }] : query(q));
  };
  const closes = async ({ windowId }) => (await sw.tool("close_popup", { windowId })).result.closedWindowId === windowId;
  return { ...sw, click, input, looksAt, closes };
}
// Each tool that can close a tab, told to close that popup.
const CLOSERS = ({ tabId, windowId }) => [["close_popup", { windowId }], ["close_tab", { tabId }], ["browser_tabs", { action: "close", tabId }], ["browser_close", {}]];

test("without isolation: the user's popup in front is no target of a client that chose none", async () => {
  const sw = await plainly();
  const theirs = sw.opens(2, POPUP);
  await sleep(20);
  sw.looksAt(theirs.tabId);
  for (const [tool, params] of CLOSERS(theirs)) {
    assert.match((await sw.tool(tool, params)).result.error || "", NOT_OURS(theirs.windowId, theirs.tabId), tool);
    assert.equal(sw.windows.has(theirs.windowId), true, tool);
  }
});

test("without isolation: a pin that navigate set on the tab in front does not count, one that was asked for does", async () => {
  const sw = await plainly();
  const theirs = sw.opens(2, POPUP);
  await sleep(20);
  sw.looksAt(theirs.tabId);
  sw.run(`TOOL_HANDLERS.set("navigate", async () => ({ success: true }))`);
  assert.equal((await sw.tool("navigate", { url: "https://crm.test/" })).result.pinnedTabId, theirs.tabId);
  for (const [tool, params] of CLOSERS(theirs)) {
    assert.match((await sw.tool(tool, params)).result.error || "", NOT_OURS(theirs.windowId, theirs.tabId), tool);
  }
  await sw.tool("pin_tab", { tabId: theirs.tabId }); // as the error says
  assert.equal((await sw.tool("close_popup", { windowId: theirs.windowId })).result.closedWindowId, theirs.windowId);
});

test("without isolation: a popup counts as the caller's when its call acted on the page as it opened", async () => {
  const sw = await plainly();
  const byUser = sw.opens(sw.own, POPUP);
  await sw.tool("pin_tab", { tabId: sw.own });
  assert.match((await sw.tool("close_popup", { windowId: byUser.windowId })).result.error || "", NOT_OURS(byUser.windowId, byUser.tabId));
  const mine = await sw.click();
  assert.ok((await sw.tool("close_popup", { windowId: mine.windowId }, "other")).result.error, "another client's click opened it");
  assert.equal((await sw.tool("close_popup", { windowId: mine.windowId })).result.closedWindowId, mine.windowId);
  await sleep(1050);
  const later = sw.opens(sw.own, POPUP);
  assert.ok((await sw.tool("close_popup", { windowId: later.windowId })).result.error, "so long after the click it may be the user's");
});

test("a popup lent before isolation was switched off goes back to the user, also with force", async () => {
  for (const [tool, args] of [["close_popup", ({ windowId }) => ({ windowId })], ["close_tab", ({ tabId }) => ({ tabId })], ["close_tab", ({ tabId }) => ({ tabId, force: true })]]) {
    const sw = await load();
    const lent = sw.opens(2, POPUP);
    await sw.tool("pin_tab", { tabId: lent.tabId });
    sw.run("AutoDOMTabGroup.isEnabled = async () => false");
    const { result } = await sw.tool(tool, args(lent));
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(result.released, true, tool);
    assert.equal(sw.windows.has(lent.windowId), true, tool);
    assert.equal(sw.run(`AutoDOMTabGroup.clientOwning(${lent.tabId})`), null);
  }
});

const panelSays = async (sw, tool, params) =>
  plain(await new Promise((resolve) => sw.chrome.runtime.onMessage.fire({ type: "CHAT_TOOL_CALL", tool, params, requestId: "r" }, { id: sw.chrome.runtime.id, url: "chrome-extension://test/sidepanel/index.html" }, resolve)));

test("the panel's chat: the hint of the refusal leads there", async () => {
  const sw = await plainly();
  const theirs = sw.opens(2, POPUP);
  await sleep(20);
  sw.looksAt(theirs.tabId);
  const { error } = await panelSays(sw, "close_popup", { windowId: theirs.windowId });
  assert.match(error, new RegExp(`^Window ${theirs.windowId} was not opened by AutoDOM's page, so it is protected\\. .*switch_tab \\{tabId: ${theirs.tabId}\\}`));
  assert.equal(sw.windows.has(theirs.windowId), true);
  sw.looksAt(2); // the panel is in the user's window
  assert.equal((await panelSays(sw, "switch_tab", { tabId: theirs.tabId })).success, true);
  sw.looksAt(2);
  assert.equal((await panelSays(sw, "close_popup", { windowId: theirs.windowId })).closedWindowId, theirs.windowId);
});

test("the chat agent: not the tab the chat began on, but the one it switches to", async () => {
  const sw = await plainly();
  const theirs = sw.opens(2, POPUP);
  await sleep(20);
  sw.run(`globalThis.__agent = _makeCallContext({ origin: "agent", tabId: ${theirs.tabId}, windowId: ${theirs.windowId} });
    globalThis.__says = async (tool, params) => { const r = await TOOL_HANDLERS.get(tool)(params, __agent); _maybeRepinAgentTab(tool, r, undefined, __agent); return r; };`);
  const says = async (tool, params) => plain(await sw.run(`__says(${JSON.stringify(tool)}, ${JSON.stringify(params)})`));
  const { error } = await says("close_popup", { windowId: theirs.windowId });
  assert.match(error, new RegExp(`switch_tab \\{tabId: ${theirs.tabId}\\}`));
  await says("switch_to_popup", { windowId: theirs.windowId });
  assert.ok((await says("close_popup", { windowId: theirs.windowId })).error);
  await says("switch_tab", { tabId: theirs.tabId });
  assert.equal((await says("close_popup", { windowId: theirs.windowId })).closedWindowId, theirs.windowId);
});

test("a scheduled prompt closes the popup of the page its run opened", async () => {
  const sw = await load();
  const tab = await sw.run("_openWorkflowRunTab()");
  const { windowId } = sw.opens(tab.id, POPUP);
  await sleep(20);
  const result = plain(await sw.run(`TOOL_HANDLERS.get("close_popup")({ windowId: ${windowId} }, _makeCallContext({ origin: "schedule", tabId: ${tab.id} }))`));
  assert.equal(result.closedWindowId, windowId, JSON.stringify(result));
});

test("close_tab with isolation takes no popup of the user's either, and without it still closes a plain tab", async () => {
  const sw = await load();
  const theirs = sw.opens(2, POPUP);
  await sleep(20);
  assert.match((await sw.tool("close_tab", { tabId: theirs.tabId })).result.error, /^TAB_IN_USE: tab \d+ is the user's/);
  const plainly = await load({ local: { isolationEnabled: false } });
  plainly.add({ id: 90 });
  assert.equal((await plainly.tool("close_tab", { tabId: 90 })).result.closedTabId, 90);
});

// ── The user's popup in the same moment ─────────────────────

test("a click of the user's while AutoDOM clicks: the popup is theirs; an old one says nothing", async () => {
  for (const kind of ["pointerdown", "keydown", "before"]) {
    const sw = await plainly();
    assert.equal(await sw.closes(await sw.click(undefined, () => sw.input(kind))), false, kind);
    const later = await plainly();
    assert.equal(await later.closes(await later.click(undefined, () => later.input(kind, Date.now() - 5100))), true, `${kind}, long ago`);
  }
});

test("a click of the user's right after AutoDOM's, and while it only waits", async () => {
  const sw = await plainly();
  await sw.click();
  await sleep(300);
  sw.input("pointerdown");
  assert.equal(await sw.closes(sw.opens(sw.own, POPUP)), false);
  const waiting = await plainly();
  await waiting.tool("pin_tab", { tabId: waiting.own });
  const wait = waiting.tool("wait_for_popup", { timeout: 1500 });
  await sleep(20);
  const popup = waiting.opens(waiting.own, POPUP);
  await wait;
  assert.equal(await waiting.closes(popup), false);
});

test("a popup that the page opens by itself after AutoDOM's click is AutoDOM's", async () => {
  const sw = await plainly();
  await sw.click();
  await sleep(300);
  assert.equal(await sw.closes(sw.opens(sw.own, POPUP)), true);
});

test("a click sent while wait_for_popup waits makes the popup AutoDOM's", async () => {
  const sw = await plainly();
  await sw.tool("pin_tab", { tabId: sw.own });
  sw.run(`AutoDOMTabGroup.actsOn(${sw.own}, AutoDOMTabGroup.WAITS)`);
  assert.equal(await sw.closes(await sw.click()), true);
});

test("a popup from a frame that takes no script: not known, so refused, and the refusal says so", async () => {
  const sw = await plainly({ from: 7 });
  const { windowId, tabId } = await sw.click();
  assert.match((await sw.tool("close_popup", { windowId })).result.error, new RegExp(`^It is not known who opened window ${windowId}, so it is protected\\. .*pin_tab \\{tabId: ${tabId}\\}`));
});

test("a page that did not answer when it was asked to listen: refused", async () => {
  const sw = await plainly();
  const { executeScript } = sw.chrome.scripting;
  sw.chrome.scripting.executeScript = (call) => (call.func.name === "_pageTellOpens" ? Promise.reject(new Error("busy")) : executeScript(call));
  assert.equal(await sw.closes(await sw.click()), false);
});

test("AutoDOM's own real input is told from the user's by kind, number and place", async () => {
  const press = (sw, x, y) => ["pointerdown", "pointerup", "click"].forEach((kind) => sw.input(kind, Date.now(), { x, y }));
  for (const [what, more, own] of [
    ["its own press", () => {}, true],
    ["and one of the user's elsewhere", (sw) => press(sw, 300, 200), false],
    ["and one of the user's at the same place", (sw) => press(sw, 10, 20), false],
    ["and one in a frame", (sw) => sw.input("pointerdown"), false],
    ["and a key", (sw) => sw.input("keydown"), false],
  ]) {
    const sw = await plainly();
    let popup;
    sw.chrome.debugger.sendCommand = async (_target, method, { type, x, y } = {}) => {
      if (type === "mousePressed") sw.input("pointerdown", Date.now(), { x, y });
      if (type !== "mouseReleased") return {};
      sw.input("pointerup", Date.now(), { x, y });
      sw.input("click", Date.now(), { x, y });
      more(sw);
      popup = sw.opens(sw.own, POPUP);
      return {};
    };
    const { executeScript } = sw.chrome.scripting;
    sw.chrome.scripting.executeScript = async (call) => (call.args?.[0] === 10 ? [{ frameId: 0, result: { x: 10, y: 20, tag: "BUTTON" } }] : executeScript(call));
    await sw.tool("pin_tab", { tabId: sw.own });
    const { result } = await sw.tool("click_at_coordinates", { x: 10, y: 20, trusted: true });
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(await sw.closes(popup), own, what);
  }
});

test("with isolation on nothing listens for input", async () => {
  const sw = await load();
  await sw.tool("click", { selector: "#open" });
  await sw.tool("evaluate_script", { script: "1" });
  assert.deepEqual(sw.calls.filter((c) => c.name === "_pageTellOpens").map((c) => c.args[1]), [0]);
});

test("a popup window that also holds a lent tab: close_tab is not said to close it", async () => {
  const sw = await load();
  const lent = sw.opens(2, POPUP);
  await sw.tool("pin_tab", { tabId: lent.tabId });
  sw.add({ id: 95, windowId: lent.windowId });
  sw.run("AutoDOMTabGroup.isEnabled = async () => false"); // with isolation on, refuseWindow says it
  const { error } = (await sw.tool("close_popup", { windowId: lent.windowId })).result;
  assert.match(error, new RegExp(`close_tab \\{tabId: ${lent.tabId}\\} gives the tab .* back to them`));
  assert.doesNotMatch(error, /closes only/);
});

test("without isolation, a window the browser says nothing of: close_tab closes nothing", async () => {
  const sw = await plainly();
  const { get } = sw.chrome.windows;
  for (const answer of [async () => { throw new Error("gone"); }, async () => undefined]) {
    sw.chrome.windows.get = answer;
    assert.match((await sw.tool("close_tab", { tabId: 2 })).result.error, /does not say what window 1 is/);
    assert.equal(sw.tabs.has(2), true);
  }
  sw.chrome.windows.get = get;
  assert.equal((await sw.tool("close_tab", { tabId: 2 })).result.success, true);
});

test("the refusal says that the popup may be the user's, because of their input, and names the way", async () => {
  const sw = await plainly();
  const { windowId, tabId } = await sw.click(undefined, () => sw.input("pointerdown"));
  for (const [tool, params] of [["close_popup", { windowId }], ["close_tab", { tabId }]]) {
    const { error } = (await sw.tool(tool, params)).result;
    assert.match(error, new RegExp(`^Window ${windowId} may be the user's: they clicked or typed on that page just before it opened.*pin_tab \\{tabId: ${tabId}\\}`), tool);
  }
  await sw.tool("pin_tab", { tabId });
  assert.equal(await sw.closes({ windowId }), true);
});
