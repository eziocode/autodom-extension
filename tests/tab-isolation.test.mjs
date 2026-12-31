import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(
  resolve(here, "../extension/background/tab-isolation.js"),
  "utf8",
);
const swSrc = readFileSync(
  resolve(here, "../extension/background/service-worker.js"),
  "utf8",
);

const plain = (x) => JSON.parse(JSON.stringify(x));

// Minimal in-memory chrome.tabs / tabGroups / windows / storage.
function makeChrome({ withGroups = true, sessionSeed, firstTab = 100 } = {}) {
  let nextTab = firstTab;
  let nextGroup = 1;
  const tabs = new Map();
  const groups = new Map();
  const local = new Map();
  const session = new Map(Object.entries(sessionSeed || {}));
  const created = [];
  const removed = [];
  const listeners = { tabRemoved: [], tabCreated: [], groupRemoved: [], activated: [], target: [] };
  const windows = new Map(); // id -> { type }, for windows that are not normal ones
  const hears = (name) => ({ addListener: (fn) => listeners[name].push(fn) });

  const store = (m) => ({
    async get(key) {
      return { [key]: m.get(key) };
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj)) m.set(k, structuredClone(v));
    },
  });
  const dropEmptyGroups = () => {
    for (const gid of [...groups.keys()]) {
      if (![...tabs.values()].some((t) => t.groupId === gid)) groups.delete(gid);
    }
  };
  const addTab = (props) => {
    const windowId = props.windowId ?? 1;
    const tab = {
      id: props.id ?? nextTab++,
      windowId,
      index: [...tabs.values()].filter((t) => t.windowId === windowId).length,
      groupId: props.groupId ?? -1,
      pinned: !!props.pinned,
      active: !!props.active,
      url: props.url || "about:blank",
      openerTabId: props.openerTabId,
    };
    tabs.set(tab.id, tab);
    return tab;
  };

  const show = (id) => {
    const tab = tabs.get(id);
    for (const t of tabs.values()) if (t.windowId === tab.windowId) t.active = t === tab;
    listeners.activated.forEach((fn) => fn({ tabId: id, windowId: tab.windowId }));
  };
  // A page opens a tab, as both browsers tell it. Chromium names the tab in front as its
  // opener, whichever page it was, and shows the new tab at once.
  const pageOpens = (source, { windowId = tabs.get(source).windowId, url = "https://child.test/" } = {}) => {
    const inFront = [...tabs.values()].find((t) => t.windowId === windowId && t.active);
    const tab = addTab({ windowId, openerTabId: inFront?.id ?? source });
    listeners.tabCreated.forEach((fn) => fn({ ...tab }));
    show(tab.id);
    listeners.target.forEach((fn) => fn({ tabId: tab.id, sourceTabId: source, sourceFrameId: 0, url }));
    return tab.id;
  };
  // Cmd+T: the tab in front is named as its opener, and no page opened it.
  const userOpens = () => {
    const inFront = [...tabs.values()].find((t) => t.windowId === 1 && t.active);
    const tab = addTab({ openerTabId: inFront?.id, url: "chrome://newtab/" });
    listeners.tabCreated.forEach((fn) => fn({ ...tab }));
    show(tab.id);
    return tab.id;
  };

  const chrome = {
    storage: { local: store(local), session: store(session) },
    windows: {
      async getLastFocused() { return { id: 1 }; },
      async get(id) { return { id, type: "normal", ...windows.get(id) }; },
      async getAll({ windowTypes }) {
        const ids = new Set([...tabs.values()].map((t) => t.windowId));
        return [...ids].map((id) => ({ id, type: "normal", ...windows.get(id) })).filter((w) => windowTypes.includes(w.type));
      },
    },
    webNavigation: { onCreatedNavigationTarget: hears("target") },
    tabs: {
      async get(id) {
        if (!tabs.has(id)) throw new Error(`No tab with id: ${id}`);
        return { ...tabs.get(id) };
      },
      async create(props) {
        created.push(props);
        return { ...addTab(props) };
      },
      async remove(id) {
        if (!tabs.has(id)) throw new Error("No tab");
        tabs.delete(id);
        removed.push(id);
        dropEmptyGroups();
        listeners.tabRemoved.forEach((fn) => fn(id));
      },
      async query(q = {}) {
        return [...tabs.values()]
          .filter((t) => (q.windowId == null || t.windowId === q.windowId) && (q.active == null || t.active === q.active))
          .map((t) => ({ ...t }));
      },
      async update(id, { active }) {
        if (active) show(id);
      },
      async group({ tabIds, groupId }) {
        let gid = groupId;
        if (gid == null) {
          gid = nextGroup++;
          groups.set(gid, { id: gid, windowId: tabs.get(tabIds[0]).windowId });
        } else if (!groups.has(gid)) {
          throw new Error("No group");
        }
        for (const id of tabIds) {
          const t = tabs.get(id);
          if (t.pinned) throw new Error("Cannot group pinned tab");
          t.groupId = gid;
        }
        dropEmptyGroups();
        return gid;
      },
      async ungroup(ids) {
        for (const id of ids) tabs.get(id).groupId = -1;
        dropEmptyGroups();
      },
      async move(id, { windowId, index }) {
        const t = tabs.get(id);
        if (windowId != null) t.windowId = windowId;
        if (index != null) t.index = index;
      },
      onRemoved: { addListener: (fn) => listeners.tabRemoved.push(fn) },
      onCreated: { addListener: (fn) => listeners.tabCreated.push(fn) },
      onActivated: hears("activated"),
    },
  };
  if (withGroups) {
    chrome.tabGroups = {
      async get(id) {
        if (!groups.has(id)) throw new Error("No group");
        return { ...groups.get(id) };
      },
      async update(id, props) {
        Object.assign(groups.get(id), props);
      },
      onRemoved: { addListener: (fn) => listeners.groupRemoved.push(fn) },
    };
  }
  return { chrome, tabs, groups, local, session, created, removed, listeners, addTab, windows, show, pageOpens, userOpens };
}

function load(opts) {
  const env = makeChrome(opts);
  const ctx = { chrome: env.chrome, Date, Promise, JSON, Math, Number, Map, Set, Array, Object, setTimeout, clearTimeout };
  ctx.globalThis = ctx;
  vm.runInNewContext(src, ctx);
  return { ...env, ctx, Tab: ctx.AutoDOMTabGroup };
}

test("tab groups unavailable → isolation disabled", async () => {
  const { Tab } = load({ withGroups: false });
  assert.equal(Tab.supported(), false);
  assert.equal(await Tab.isEnabled(), false);
});

test("isolation defaults on and follows the popup setting", async () => {
  const { Tab, chrome } = load();
  assert.equal(await Tab.isEnabled(), true);
  await chrome.storage.local.set({ isolationEnabled: false });
  assert.equal(await Tab.isEnabled(), false);
  await chrome.storage.local.set({ isolationEnabled: true });
  assert.equal(await Tab.isEnabled(), true);
});

test("createOwnedTab opens a background tab in a titled AutoDOM group", async () => {
  const { Tab, tabs, groups, created } = load();
  const a = await Tab.createOwnedTab("c1", { url: "https://example.com" });
  const b = await Tab.createOwnedTab("c1", { url: "https://example.org" });
  assert.equal(created[0].active, false, "must never activate");
  assert.equal(created[1].active, false);
  assert.equal(created[0].url, "https://example.com");
  assert.equal(a.groupId, b.groupId, "same client → same group");
  assert.notEqual(a.groupId, -1);
  const group = groups.get(a.groupId);
  assert.equal(group.title, "AutoDOM");
  assert.equal(group.collapsed, false);
  assert.deepEqual(plain(Tab.list("c1").owned), [a.id, b.id]);
  assert.equal(tabs.size, 2);
});

test("separate clients get separate groups", async () => {
  const { Tab } = load();
  const a = await Tab.createOwnedTab("c1", {});
  const b = await Tab.createOwnedTab("c2", {});
  assert.notEqual(a.groupId, b.groupId);
  assert.equal(Tab.clientOwning(a.id), "c1");
  assert.equal(Tab.clientOwning(b.id), "c2");
});

test("the last normal window: never a popup, whatever the browser makes of the filter", async () => {
  const { Tab, chrome, created } = load();
  const windows = [{ id: 1, type: "normal" }, { id: 9, type: "popup" }];
  chrome.windows.getLastFocused = async () => windows[1]; // Firefox ignores windowTypes here
  chrome.windows.getAll = async () => windows;
  assert.equal((await Tab.lastNormalWindow()).id, 1, "the only one");
  windows.push({ id: 2, type: "normal" });
  assert.equal(await Tab.lastNormalWindow(), null, "which of two was last is not known");
  await Tab.createOwnedTab("c1", {});
  assert.equal("windowId" in created[0], false, "the browser then takes its last normal window");
  chrome.windows.getLastFocused = async () => windows[2];
  assert.equal((await Tab.lastNormalWindow()).id, 2);
});

test("two tabs opened at the same time share one group", async () => {
  for (const apart of [0, 8]) {
    const { Tab, chrome, groups, tabs } = load();
    for (const name of ["group", "update"]) {
      const of = name === "group" ? chrome.tabs : chrome.tabGroups;
      const own = of[name];
      of[name] = async (...args) => (await new Promise((r) => setTimeout(r, 15)), own(...args));
    }
    const first = Tab.createOwnedTab("c1", {});
    await new Promise((r) => setTimeout(r, apart));
    await Promise.all([first, Tab.createOwnedTab("c1", {})]);
    assert.equal(groups.size, 1, `${apart} ms apart`);
    assert.equal(new Set([...tabs.values()].map((t) => t.groupId)).size, 1);
  }
});

test("a group that is in a popup window takes no new tab", async () => {
  const { Tab, chrome, groups, tabs, created } = load();
  const first = await Tab.createOwnedTab("c1", {});
  const types = { 1: "normal", 9: "popup" };
  chrome.windows.get = async (id) => ({ id, type: types[id] });
  groups.get(first.groupId).windowId = 9;
  tabs.get(first.id).windowId = 9;
  const second = await Tab.createOwnedTab("c1", {});
  assert.equal(created.at(-1).windowId, 1);
  assert.notEqual(second.groupId, first.groupId, "or it would go to the popup with it");
  assert.equal(groups.get(second.groupId).windowId, 1);
});

test("a page in a window made for its size: its new tab is AutoDOM's, unless the user is in that window", async () => {
  for (const isAway of [true, false]) {
    const { Tab, ctx, tabs, addTab, show, pageOpens } = load();
    ctx.AutoDOMBrowser = { userIsAway: (windowId) => windowId === 9 && isAway };
    addTab({ id: 2 });
    show(2);
    const own = await Tab.createOwnedTab("c1", {});
    tabs.get(own.id).windowId = 9;
    show(own.id);
    await new Promise((r) => setTimeout(r, 5));
    const done = Tab.actsOn(own.id);
    const child = pageOpens(own.id, { windowId: 1 });
    done();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(tabs.get(2).active, isAway, "the user's tab is in front again");
    assert.equal(Tab.staysPut(child), !isAway);
    const { closed, leftOpen } = plain(await Tab.release("c1", "finish_session"));
    assert.equal(closed.includes(child), isAway);
    assert.deepEqual(leftOpen, isAway ? undefined : [child]);
  }
});

test("release closes owned tabs and restores adopted tabs to their original spot", async () => {
  const { Tab, tabs, groups, addTab } = load();
  // The user's window: [u0, u1(in user group 50), u2]
  addTab({ id: 1 });
  groups.set(50, { id: 50, windowId: 1, title: "Reading", color: "red", collapsed: false });
  addTab({ id: 2, groupId: 50 });
  addTab({ id: 3 });
  const before = { ...tabs.get(2) };

  const owned = await Tab.createOwnedTab("c1", { url: "https://a.test" });
  const res = await Tab.adoptTab("c1", 2);
  assert.equal(res.adopted, true);
  assert.notEqual(tabs.get(2).groupId, 50, "adopted tab moves to AutoDOM group");
  assert.equal(tabs.get(2).groupId, owned.groupId);

  const out = await Tab.release("c1", "finish_session");
  assert.deepEqual(plain(out.closed), [owned.id]);
  assert.deepEqual(plain(out.restored), [2]);
  assert.equal(tabs.has(owned.id), false, "owned tab closed");
  const restoredGroup = tabs.get(2).groupId;
  assert.notEqual(restoredGroup, -1, "back in a group");
  assert.equal(groups.get(restoredGroup).title, "Reading", "user's group rebuilt with its title");
  assert.equal(tabs.get(2).index, before.index);
  assert.equal(tabs.get(2).windowId, before.windowId);
  assert.equal(tabs.has(1) && tabs.has(3), true, "other user tabs untouched");
  assert.equal(Tab.snapshot().length, 0);
});

test("adopted tab that was ungrouped ends ungrouped", async () => {
  const { Tab, tabs, addTab } = load();
  addTab({ id: 1 });
  addTab({ id: 2 });
  await Tab.adoptTab("c1", 2);
  assert.notEqual(tabs.get(2).groupId, -1);
  await Tab.release("c1");
  assert.equal(tabs.get(2).groupId, -1);
});

test("pinned user tabs are adopted without being grouped, and never closed", async () => {
  const { Tab, tabs, addTab } = load();
  addTab({ id: 1, pinned: true });
  addTab({ id: 2 });
  const res = await Tab.adoptTab("c1", 1);
  assert.equal(res.adopted, true);
  assert.equal(tabs.get(1).groupId, -1);
  await Tab.release("c1");
  assert.equal(tabs.has(1), true);
});

test("adopting an already-owned tab is a no-op", async () => {
  const { Tab } = load();
  const t = await Tab.createOwnedTab("c1", {});
  const res = await Tab.adoptTab("c1", t.id);
  assert.equal(res.adopted, false);
  assert.deepEqual(plain(Tab.list("c1").adopted), []);
});

test("release never empties a window: opens a background about:blank first", async () => {
  const { Tab, tabs, created } = load();
  // No user tabs at all; the only tab in window 1 is AutoDOM's.
  const t = await Tab.createOwnedTab("c1", {});
  created.length = 0;
  await Tab.release("c1");
  assert.equal(tabs.has(t.id), false);
  assert.equal(created.length, 1);
  assert.equal(created[0].url, "about:blank");
  assert.equal(created[0].active, false);
  assert.equal(tabs.size, 1, "replacement keeps the window alive");
});

test("release is idempotent and tolerates tabs the user already closed", async () => {
  const { Tab, tabs } = load();
  const a = await Tab.createOwnedTab("c1", {});
  await Tab.createOwnedTab("c1", {});
  tabs.delete(a.id); // user closed it by hand
  const first = await Tab.release("c1");
  const second = await Tab.release("c1");
  assert.equal(first.closed.length, 1);
  assert.deepEqual(plain(second), { closed: [], restored: [] });
});

test("closing a tab prunes it; a client with no tabs left is forgotten", async () => {
  const { Tab, tabs, listeners } = load();
  const a = await Tab.createOwnedTab("c1", {});
  tabs.delete(a.id);
  listeners.tabRemoved.forEach((fn) => fn(a.id));
  assert.equal(Tab.snapshot().length, 0);
});

test("a tab that closes while a session opens its first one does not lose that one", async () => {
  const { Tab, chrome, addTab } = load();
  addTab({ id: 1 });
  addTab({ id: 2 });
  const { create } = chrome.tabs;
  chrome.tabs.create = async (props) => (await chrome.tabs.remove(2), create(props));
  const { id } = await Tab.createOwnedTab("c1", {});
  assert.equal(Tab.ownsTab("c1", id), true);
});

test("user ungrouping the group by hand → next tab recreates it", async () => {
  const { Tab, tabs, listeners } = load();
  const a = await Tab.createOwnedTab("c1", {});
  const oldGroup = a.groupId;
  tabs.get(a.id).groupId = -1;
  listeners.groupRemoved.forEach((fn) => fn({ id: oldGroup }));
  const b = await Tab.createOwnedTab("c1", {});
  assert.notEqual(b.groupId, -1);
  assert.deepEqual(plain(Tab.list("c1").owned), [a.id, b.id], "still owned");
});

// ── Tabs that pages open ────────────────────────────────────

// The user's tab 1 is in front, AutoDOM's own one in the background.
async function withPages() {
  const env = load();
  env.addTab({ id: 1, url: "https://user.test/" });
  env.show(1);
  env.own = (await env.Tab.createOwnedTab("c1", {})).id;
  env.isActive = (id) => env.tabs.get(id).active;
  return env;
}
const settle = () => new Promise((r) => setTimeout(r, 10));

test("a tab that AutoDOM's page opens in the background joins the session, and the user's tab stays in front", async () => {
  const { Tab, tabs, own, pageOpens, isActive } = await withPages();
  const told = [];
  Tab.onChildTab((...args) => told.push(args));
  const child = pageOpens(own, { url: "https://child.test/a" });
  await settle();
  assert.equal(Tab.ownsTab("c1", child), true);
  assert.equal(tabs.get(child).groupId, tabs.get(own).groupId);
  assert.deepEqual(plain(told), [["c1", { tabId: child, url: "https://child.test/a" }]]);
  assert.equal(isActive(1), true, "the user's tab is no longer in front");
  await Tab.release("c1");
  assert.equal(tabs.has(child), false);
  assert.equal(tabs.has(1), true);
});

test("a tab the user opens is never AutoDOM's, whatever the browser names as its opener", async () => {
  const { Tab, own, show, pageOpens, userOpens, isActive } = await withPages();
  const theirs = [pageOpens(1), userOpens()]; // from their page, and with Cmd+T from there
  show(own); // now they look at AutoDOM's tab
  theirs.push(userOpens());
  show(own);
  const done = Tab.actsOn(own); // also while AutoDOM is busy there
  theirs.push(userOpens());
  await settle();
  done();
  assert.deepEqual(theirs.map((id) => Tab.clientOwning(id)), [null, null, null, null]);
  assert.equal(isActive(theirs[3]), true, "it stays in front");
});

test("a tab opened from AutoDOM's page while it is in front is the user's, unless AutoDOM is acting there", async () => {
  const { Tab, own, show, pageOpens, isActive } = await withPages();
  show(own);
  const byUser = pageOpens(own);
  await settle();
  assert.equal(Tab.clientOwning(byUser), null);
  assert.equal(isActive(byUser), true);
  show(own);
  const done = Tab.actsOn(own);
  const byClick = pageOpens(own);
  done();
  show(own);
  const justAfter = pageOpens(own);
  await settle();
  assert.deepEqual([Tab.clientOwning(byClick), Tab.clientOwning(justAfter)], ["c1", "c1"]);
  assert.equal(isActive(justAfter), true, "the user was looking at that page");
});

test("a tab the user may have opened is worked in, but never moved, grouped or closed", async () => {
  for (const lent of [false, true]) {
    const { Tab, tabs, own, addTab, show, pageOpens } = await withPages();
    let source = own;
    if (lent) {
      addTab({ id: 2 });
      await Tab.adoptTab("c1", 2);
      source = 2;
    }
    const told = [];
    Tab.onChildTab((clientId, tab) => told.push(tab.tabId));
    show(source);
    const done = Tab.actsOn(source);
    const child = pageOpens(source);
    await settle();
    done();
    const { index, windowId } = tabs.get(child);
    assert.deepEqual(told, [child], "it is still the answer");
    assert.equal(Tab.ownsTab("c1", child), true);
    assert.equal(Tab.isOwnedByAnyClient(child), false);
    assert.equal(tabs.get(child).groupId, -1);
    assert.deepEqual(plain(await Tab.release("c1")), { closed: [own], restored: lent ? [2] : [], leftOpen: [child] });
    assert.deepEqual([tabs.get(child).index, tabs.get(child).windowId, tabs.get(child).groupId], [index, windowId, -1]);
  }
});

test("a late word of who opened a tab: the user has moved on since", async () => {
  for (const late of ["a new tab in front", "a new tab behind"]) {
    const { Tab, own, addTab, tabs, show, listeners, isActive } = await withPages();
    addTab({ id: 3 });
    show(own);
    const { id } = addTab({ openerTabId: own });
    listeners.tabCreated.forEach((fn) => fn({ ...tabs.get(id) }));
    if (late === "a new tab in front") show(id);
    show(3);
    const done = Tab.actsOn(own);
    listeners.target.forEach((fn) => fn({ tabId: id, sourceTabId: own, url: "https://child.test/" }));
    await settle();
    done();
    assert.equal(Tab.isOwnedByAnyClient(id), false, late);
    assert.equal(isActive(3), true, late);
  }
});

test("a page the user left a moment ago may still open what they clicked", async () => {
  const { ctx, Tab, own, show, pageOpens } = await withPages();
  let now = 100000;
  ctx.Date = { now: () => now };
  show(own);
  show(1);
  now += Tab.USER_CLICK_MS - 1;
  const theirs = pageOpens(own);
  await settle();
  now += 2;
  const ours = pageOpens(own);
  await settle();
  assert.deepEqual([theirs, ours].map((id) => Tab.clientOwning(id)), [null, "c1"]);
});

test("a session whose only tab closes while the next one opens keeps the next one", async () => {
  const { Tab, chrome } = load();
  const first = await Tab.createOwnedTab("c1", {});
  const { create } = chrome.tabs;
  chrome.tabs.create = async (props) => (await chrome.tabs.remove(first.id), create(props));
  const { id } = await Tab.createOwnedTab("c1", {});
  assert.equal(Tab.ownsTab("c1", id), true);
});

test("no empty session stays behind: after close_tab on the last tab, or when no tab could be opened", async () => {
  const { Tab, chrome } = load();
  Tab.configure({ idleMs: 0 });
  const { id } = await Tab.createOwnedTab("c1", {});
  await Tab.closeManagedTab("c1", id, {});
  await chrome.tabs.remove(id);
  assert.deepEqual(plain(Tab.snapshot()), []);
  chrome.tabs.create = async () => { throw new Error("no window"); };
  await assert.rejects(Tab.createOwnedTab("c1", {}));
  assert.deepEqual(plain(Tab.snapshot()), []);
});

test("keepWindow opens a blank tab only for a window that would close and must stay", async () => {
  const { Tab, addTab, windows, created } = load();
  windows.set(5, { type: "popup" });
  addTab({ id: 50, windowId: 5 });
  assert.equal(typeof (await Tab.keepWindow(5)), "number", "the browser's only window");
  addTab({ id: 1 });
  created.length = 0;
  windows.set(6, { type: "popup" });
  addTab({ id: 60, windowId: 6 });
  assert.equal(await Tab.keepWindow(6), null, "a popup may go");
  assert.equal(typeof (await Tab.keepWindow(1)), "number");
  assert.equal(await Tab.keepWindow(1), null, "it has two tabs now");
  assert.deepEqual(plain(created), [{ windowId: 1, url: "about:blank", active: false }]);
});

test("whose call a tab was opened for: only the one caller that was acting on that page", async () => {
  const { ctx, Tab, own, show, pageOpens } = await withPages();
  const touched = false; // had the user done something there? user-input.js says
  ctx.AutoDOMUserInput = { touched: async (tabId, at, frameId) => (assert.deepEqual([tabId, typeof at, frameId], [own, "number", 0]), touched) };
  show(own);
  const byNobody = pageOpens(own);
  const a = Tab.actsOn(own, "a");
  const forA = pageOpens(own);
  const b = Tab.actsOn(own, "b");
  const forBoth = pageOpens(own);
  a();
  b();
  await settle();
  const whileWaiting = await withPages();
  whileWaiting.ctx.AutoDOMUserInput = ctx.AutoDOMUserInput;
  whileWaiting.Tab.actsOn(whileWaiting.own, whileWaiting.Tab.WAITS);
  const waited = whileWaiting.pageOpens(whileWaiting.own);
  await settle();
  assert.equal(await whileWaiting.Tab.openedFor(waited), null, "waiting is not acting");
  assert.deepEqual(plain(await Promise.all([byNobody, forA, forBoth, 999].map((id) => Tab.openedFor(id)))), [null, { caller: "a", touched: false }, null, null]);
  for (const what of [true, null]) {
    const w = await withPages();
    w.ctx.AutoDOMUserInput = { touched: async () => what };
    w.Tab.actsOn(w.own, "a");
    const id = w.pageOpens(w.own);
    await settle();
    assert.deepEqual(plain(await w.Tab.openedFor(id)), { caller: "a", touched: what });
  }
});

test("so long after the action a tab in front is the user's again", async () => {
  const { ctx, Tab, own, show, pageOpens } = await withPages();
  let now = 1000;
  ctx.Date = { now: () => now };
  show(own);
  Tab.actsOn(own)();
  now += Tab.ACTED_MS + 1;
  const late = pageOpens(own);
  await settle();
  assert.equal(Tab.clientOwning(late), null);
});

test("a page the user lent opens tabs for the session only when it acts there", async () => {
  const { Tab, addTab, pageOpens } = await withPages();
  addTab({ id: 2 });
  await Tab.adoptTab("c1", 2);
  const byPage = pageOpens(2);
  const done = Tab.actsOn(2);
  const byClick = pageOpens(2);
  done();
  await settle();
  assert.deepEqual([Tab.clientOwning(byPage), Tab.clientOwning(byClick)], [null, "c1"]);
  assert.equal(Tab.isOwnedByAnyClient(byClick), true, "nobody but AutoDOM can have clicked there");
});

test("a worker that has just started does not know who was in front, and takes nothing", async () => {
  const first = await withPages();
  const second = makeChrome({ firstTab: 500, sessionSeed: { __autodom_tab_groups: first.session.get("__autodom_tab_groups") } });
  for (const t of first.tabs.values()) second.addTab({ ...t });
  const ctx = { chrome: second.chrome, Date, Promise, JSON, Math, Number, Map, Set, Array, Object };
  ctx.globalThis = ctx;
  vm.runInNewContext(src, ctx);
  const early = second.pageOpens(first.own); // the event that woke it
  await settle();
  second.show(1);
  const later = second.pageOpens(first.own);
  await settle();
  assert.deepEqual([early, later].map((id) => ctx.AutoDOMTabGroup.clientOwning(id)), [null, "c1"]);
});

test("without onCreatedNavigationTarget the opener decides", async () => {
  const env = makeChrome();
  delete env.chrome.webNavigation;
  const ctx = { chrome: env.chrome, Date, Promise, JSON, Math, Number, Map, Set, Array, Object };
  ctx.globalThis = ctx;
  vm.runInNewContext(src, ctx);
  const own = await ctx.AutoDOMTabGroup.createOwnedTab("c1", {});
  const child = env.addTab({ openerTabId: own.id });
  env.listeners.tabCreated.forEach((fn) => fn({ ...child }));
  await settle();
  assert.equal(ctx.AutoDOMTabGroup.ownsTab("c1", child.id), true);
});

test("idle sweep releases idle sessions but not ones mid-call", async () => {
  const { Tab, tabs } = load();
  Tab.configure({ idleMs: 1000 });
  const idle = await Tab.createOwnedTab("idle", {});
  const busy = await Tab.createOwnedTab("busy", {});
  Tab.beginCall("busy");
  const released = await Tab.sweepIdle(Date.now() + 5000);
  assert.deepEqual(plain(released), ["idle"]);
  assert.equal(tabs.has(idle.id), false);
  assert.equal(tabs.has(busy.id), true);
  Tab.endCall("busy");
  assert.deepEqual(plain(await Tab.sweepIdle(Date.now() + 5000)), ["busy"]);
});

test("idle timeout of 0 disables the sweep", async () => {
  const { Tab } = load();
  Tab.configure({ idleMs: 0 });
  await Tab.createOwnedTab("c1", {});
  assert.deepEqual(plain(await Tab.sweepIdle(Date.now() + 1e9)), []);
});

test("state survives a service-worker restart; dead tabs are dropped", async () => {
  const first = load();
  const a = await first.Tab.createOwnedTab("c1", {});
  const b = await first.Tab.createOwnedTab("c1", {});
  first.addTab({ id: 7 });
  await first.Tab.adoptTab("c1", 7);

  // New worker: same browser tabs, same session storage, b was closed.
  const second = makeChrome({
    sessionSeed: { __autodom_tab_groups: first.session.get("__autodom_tab_groups") },
  });
  for (const t of first.tabs.values()) {
    if (t.id !== b.id) second.addTab({ ...t });
  }
  second.groups.set(a.groupId, { id: a.groupId, windowId: 1 });
  const ctx = { chrome: second.chrome, Date, Promise, JSON, Math, Number, Map, Set, Array, Object, setTimeout, clearTimeout };
  ctx.globalThis = ctx;
  vm.runInNewContext(src, ctx);
  await ctx.AutoDOMTabGroup.ready();
  const list = plain(ctx.AutoDOMTabGroup.list("c1"));
  assert.deepEqual(list.owned, [a.id]);
  assert.deepEqual(list.adopted, [7]);
  const out = await ctx.AutoDOMTabGroup.release("c1");
  assert.deepEqual(plain(out.closed), [a.id]);
  assert.deepEqual(plain(out.restored), [7]);
});

test("closeManagedTab on an adopted tab restores instead of closing", async () => {
  const { Tab, tabs, addTab } = load();
  addTab({ id: 1 });
  addTab({ id: 2 });
  await Tab.adoptTab("c1", 2);
  const r = await Tab.closeManagedTab("c1", 2, {});
  assert.equal(r.restored, true);
  assert.equal(tabs.has(2), true);
  assert.equal(tabs.get(2).groupId, -1);
  assert.equal(Tab.ownsTab("c1", 2), false);
});

// ── Source-level guards on the service worker ───────────────────────────

test("a tab of the user's is reported as given back, however that happens", async () => {
  const { Tab, addTab } = load();
  const back = [];
  Tab.onTabReleased((id) => back.push([id, Tab.clientOwning(id)]));
  for (const id of [2, 3, 4]) {
    addTab({ id });
    await Tab.adoptTab("c1", id);
  }
  const own = await Tab.createOwnedTab("c1", {});
  await Tab.releaseAdopted("c1", 2);
  await Tab.closeManagedTab("c1", 3, {});
  await Tab.release("c1", "finish_session");
  assert.deepEqual(back, [[2, null], [3, null], [4, null]], `not ${own.id}, which was never the user's`);
});

test("a release hook that never ends or fails: the session ends all the same, and says so", async () => {
  const timers = [];
  const { Tab, addTab, ctx } = load();
  Object.assign(ctx, { setTimeout: (fn, _ms, ...args) => timers.push(() => fn(...args)), clearTimeout() {} });
  for (const id of [2, 3]) {
    addTab({ id });
    await Tab.adoptTab("c1", id);
  }
  const own = await Tab.createOwnedTab("c1", {});
  Tab.onGiveBack((id) => (id === 2 ? new Promise(() => {}) : Promise.reject(new Error("boom"))));
  Tab.onRelease(async () => "The session's own word.");
  const ended = Tab.release("c1", "finish_session");
  for (let i = 0; i < 200 && !timers.length; i++) await new Promise((r) => setTimeout(r, 1));
  const run = setInterval(() => timers.splice(0).forEach((fn) => fn()), 1);
  const out = plain(await ended);
  clearInterval(run);
  assert.deepEqual([out.closed, out.restored], [[own.id], [2, 3]]);
  assert.equal(out.problems.length, 3);
  assert.match(out.problems.join(" "), /own word.*Tab 2.*too long.*Tab 3.*boom/);
});

test("a tab that would not close stays what it was: adopted with its old place, or AutoDOM's", async () => {
  const { Tab, addTab, removed } = load();
  addTab({ id: 2 });
  await Tab.adoptTab("c1", 2);
  const own = await Tab.createOwnedTab("c1", {});
  for (const id of [2, own.id]) {
    const { origin } = await Tab.closeManagedTab("c1", id, { force: true });
    await Tab.keepManagedTab("c1", id, origin);
  }
  assert.deepEqual(plain(Tab.list("c1")).adopted, [2]);
  assert.deepEqual(plain(Tab.list("c1")).owned, [own.id]);
  const { closed, restored } = plain(await Tab.release("c1", "finish_session"));
  assert.deepEqual([closed, restored], [[own.id], [2]]);
  assert.equal(removed.includes(2), false);
});

test("release leaves no blank tab behind when the last tab of a window refuses to close", async () => {
  const { ctx, Tab, tabs } = load();
  const own = await Tab.createOwnedTab("c1", {});
  ctx.AutoDOMBrowser = { leavePage: async () => ({ error: "asks first" }) };
  const out = plain(await Tab.release("c1", "finish_session"));
  assert.deepEqual([out.closed, out.refused], [[], { error: "asks first" }]);
  assert.deepEqual([...tabs.keys()], [own.id]);
});

test("service worker loads the isolation module and grants tabGroups", () => {
  assert.match(swSrc, /importScripts\("tab-isolation\.js"\)/);
  const manifest = JSON.parse(
    readFileSync(resolve(here, "../extension/manifest.json"), "utf8"),
  );
  assert.ok(manifest.permissions.includes("tabGroups"));
});

test("tab tools never activate or focus without an explicit opt-in under isolation", () => {
  const body = (name) => {
    const start = swSrc.indexOf(`async function ${name}(`);
    assert.ok(start > 0, `${name} exists`);
    const next = swSrc.indexOf("\nasync function ", start + 10);
    return swSrc.slice(start, next > 0 ? next : start + 6000);
  };
  // Every activate/focus call inside these tools must sit behind an
  // isolation check (or be the legacy branch after the isolated return).
  for (const name of [
    "toolSwitchTab",
    "toolWaitForNewTab",
    "toolSwitchToPopup",
    "toolWaitForPopup",
  ]) {
    const b = body(name);
    assert.match(b, /_isolatedClientId\(ctx\)|isoClient/, `${name} is isolation-aware`);
  }
  // open_new_tab creates through the group helper, in the background.
  assert.match(body("toolOpenNewTab"), /createOwnedTab\(isoClient/);
  // Last-tab replacement must not steal focus under isolation.
  assert.match(body("toolCloseTab"), /active: !isoClient/);
});

test("getActiveTab never falls back to the user's tab for isolated calls", () => {
  const start = swSrc.indexOf("async function getActiveTab(ctx)");
  assert.ok(start > 0, "getActiveTab takes the call context");
  const body = swSrc.slice(start, start + 1800);
  assert.match(body, /ctx\?\.isolated/);
  assert.match(body, /throw new Error\(NO_AUTODOM_TAB_MESSAGE\)/);
  assert.ok(
    body.indexOf("throw new Error(NO_AUTODOM_TAB_MESSAGE)") <
      body.indexOf("chrome.tabs.query"),
    "isolated branch throws before the active-tab query",
  );
  // A call without a context fails closed under isolation, before any
  // active-tab query.
  const ctxless = body.indexOf("if (!ctx)");
  assert.ok(ctxless > 0, "ctx-less branch exists");
  assert.ok(
    body.indexOf("throw new Error(NO_AUTODOM_TAB_MESSAGE)", ctxless) <
      body.indexOf("chrome.tabs.query"),
    "ctx-less branch throws before the active-tab query",
  );
});

test("no tool resolves its tab without the call context", () => {
  const media = readFileSync(
    resolve(here, "../extension/background/media-tools.js"),
    "utf8",
  );
  const engine = readFileSync(
    resolve(here, "../extension/background/workflow-engine.js"),
    "utf8",
  );
  for (const [name, text] of [
    ["service-worker.js", swSrc],
    ["media-tools.js", media],
    ["workflow-engine.js", engine],
  ]) {
    const bare = text.match(/getActiveTab\(\s*\)/g) || [];
    assert.equal(bare.length, 0, `${name} has bare getActiveTab() calls`);
  }
  assert.ok(
    !/_agentRunContext|_withAgentTabContext|_agentBatchDepth/.test(swSrc),
    "no shared global tab context is left in the service worker",
  );
});

test("adopted tab rejoins its original group when that group still exists", async () => {
  const { Tab, tabs, groups, addTab } = load();
  groups.set(50, { id: 50, windowId: 1, title: "Work", color: "green", collapsed: false });
  addTab({ id: 1, groupId: 50 });
  addTab({ id: 2, groupId: 50 });
  await Tab.adoptTab("c1", 2);
  assert.notEqual(tabs.get(2).groupId, 50);
  await Tab.release("c1");
  assert.equal(tabs.get(2).groupId, 50);
  assert.equal(groups.size, 1, "no duplicate group created");
});

// ── onRelease: one place that sees every way a session ends ──────────────

test("onRelease fires for release(), with the reason", async () => {
  const { Tab } = load();
  const seen = [];
  Tab.onRelease((id, reason) => seen.push([id, reason]));
  await Tab.createOwnedTab("c1", {});
  await Tab.release("c1", "finish_session");
  assert.deepEqual(plain(seen), [["c1", "finish_session"]]);
});

test("onRelease fires for a client the module no longer knows (its last tab was closed)", async () => {
  const { Tab, tabs } = load();
  const seen = [];
  Tab.onRelease((id, reason) => seen.push([id, reason]));
  const t = await Tab.createOwnedTab("c1", {});
  tabs.delete(t.id);
  // onTabRemoved forgets the client without a release; a later finish_session
  // still has to reach the hook so that client's state is dropped.
  Tab.onTabRemoved(t.id);
  assert.equal(Tab.list("c1").owned.length, 0);
  await Tab.release("c1", "CLIENT_GONE");
  await Tab.release("never-seen", "CLIENT_GONE");
  assert.deepEqual(plain(seen), [["c1", "CLIENT_GONE"], ["never-seen", "CLIENT_GONE"]]);
});

test("onRelease fires for releaseAll and for the idle sweep", async () => {
  const { Tab } = load();
  const seen = [];
  Tab.onRelease((id, reason) => seen.push([id, reason]));
  await Tab.createOwnedTab("c1", {});
  await Tab.createOwnedTab("c2", {});
  await Tab.releaseAll("bridge_disconnected");
  assert.deepEqual(plain(seen.sort()), [["c1", "bridge_disconnected"], ["c2", "bridge_disconnected"]]);
  seen.length = 0;
  await Tab.createOwnedTab("c3", {});
  const idleFor = Tab.DEFAULT_IDLE_MS + 1000;
  const released = await Tab.sweepIdle(Date.now() + idleFor);
  assert.deepEqual(plain(released), ["c3"]);
  assert.deepEqual(plain(seen), [["c3", "idle"]]);
});

test("a throwing or rejecting onRelease hook never blocks the release", async () => {
  const { Tab, tabs } = load();
  const seen = [];
  Tab.onRelease(() => {
    throw new Error("boom");
  });
  Tab.onRelease(() => Promise.reject(new Error("async boom")));
  Tab.onRelease((id) => seen.push(id));
  const t = await Tab.createOwnedTab("c1", {});
  const out = await Tab.release("c1", "x");
  assert.deepEqual(plain(out.closed), [t.id]);
  assert.deepEqual(plain(seen), ["c1"], "later hooks still run");
  assert.equal(tabs.has(t.id), false, "tab closed anyway");
});

test("onRelease returns an unsubscribe, ignores non-functions", async () => {
  const { Tab } = load();
  const seen = [];
  const off = Tab.onRelease((id) => seen.push(id));
  assert.equal(typeof Tab.onRelease("nope"), "function");
  await Tab.release("a", "x");
  off();
  await Tab.release("b", "x");
  assert.deepEqual(plain(seen), ["a"]);
});
