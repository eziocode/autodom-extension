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
function makeChrome({ withGroups = true, sessionSeed, firstTab = 100, tellsSource = false } = {}) {
  let nextTab = firstTab;
  let nextGroup = 1;
  const tabs = new Map();
  const groups = new Map();
  const local = new Map();
  const session = new Map(Object.entries(sessionSeed || {}));
  const created = [];
  const removed = [];
  const listeners = { tabRemoved: [], tabReplaced: [], tabCreated: [], tabUpdated: [], groupRemoved: [], startup: [], activated: [], target: [], focus: [], windowRemoved: [] };
  const windows = new Map(); // id -> { type }, for windows that are not normal ones
  const hears = (name) => ({ addListener: (fn) => listeners[name].push(fn) });

  const store = (m) => ({
    async get(keys) {
      return Object.fromEntries([].concat(keys).map((k) => [k, m.get(k)]));
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj)) m.set(k, structuredClone(v));
    },
    async remove(keys) {
      for (const k of [].concat(keys)) m.delete(k);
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
    runtime: { onStartup: hears("startup") },
    windows: {
      onFocusChanged: hears("focus"),
      onRemoved: hears("windowRemoved"),
      async getLastFocused() { return { id: 1 }; },
      async get(id) { return { id, type: "normal", ...windows.get(id) }; },
      async getAll({ windowTypes }) {
        const ids = new Set([...tabs.values()].map((t) => t.windowId));
        return [...ids].map((id) => ({ id, type: "normal", ...windows.get(id) })).filter((w) => windowTypes.includes(w.type));
      },
    },
    ...(tellsSource && { webNavigation: { onCreatedNavigationTarget: hears("target") } }),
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
      onReplaced: { addListener: (fn) => listeners.tabReplaced.push(fn) },
      onCreated: { addListener: (fn) => listeners.tabCreated.push(fn) },
      onActivated: hears("activated"),
      onUpdated: hears("tabUpdated"),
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
  } else {
    delete chrome.tabs.group;
    delete chrome.tabs.ungroup;
  }
  return { chrome, tabs, groups, local, session, created, removed, listeners, addTab, windows, show, pageOpens, userOpens };
}

function start(env, globals) {
  const ctx = {
    console: { warn() {} }, chrome: env.chrome, Date, Promise, JSON, Math, Number, Map, Set, Array, Object,
    URL, setTimeout, clearTimeout, ...globals,
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(src, ctx);
  return { ...env, ctx, Tab: ctx.AutoDOMTabGroup };
}

function load({ globals, ...opts } = {}) {
  return start(makeChrome(opts), globals);
}

// The service worker restarts: same browser and session storage, new module.
function restart(env) {
  for (const list of Object.values(env.listeners)) list.length = 0;
  return start(env);
}

// The extension is reloaded, or the browser started: storage.session is empty.
function reload(env) {
  env.session.clear();
  return restart(env);
}

function startBrowser(env) {
  const next = reload(env);
  next.listeners.startup.forEach((fn) => fn());
  return next;
}

const stored = (env) => env.local.get("__autodom_sessions");

const tick = () => new Promise((r) => setTimeout(r, 5));

// Holds the next call of a chrome method until open() is called.
function gate(target, method) {
  const real = target[method];
  let open;
  const opened = new Promise((r) => (open = r));
  let reached;
  const waiting = new Promise((r) => (reached = r));
  target[method] = async (...args) => {
    target[method] = real;
    reached();
    await opened;
    return real(...args);
  };
  return { open, waiting };
}

test("isolation stays on without tab groups; ownership still works", async () => {
  const { Tab, tabs, addTab, listeners } = load({ withGroups: false });
  assert.equal(Tab.supported(), false);
  assert.equal(await Tab.isEnabled(), true);
  const t = await Tab.createOwnedTab("c1", { url: "https://a.test" });
  assert.equal(Tab.ownsTab("c1", t.id), true);
  assert.equal(Tab.list("c1").groupId, null);
  addTab({ id: 7 });
  await Tab.adoptTab("c1", 7);
  await assert.rejects(Tab.adoptTab("c2", 7), { code: "TAB_IN_USE" });
  const child = addTab({ openerTabId: t.id });
  listeners.tabCreated.forEach((fn) => fn({ ...child }));
  assert.equal(Tab.ownsTab("c1", child.id), true, "opened tabs join here too");
  await Tab.release("c1", "finish_session");
  assert.deepEqual([...tabs.keys()], [7], "created tabs closed, the user's tab kept");
});

test("a tab the user's page opened leaves the group the browser put it in", async () => {
  const { Tab, tabs, addTab, listeners } = load();
  const t = await Tab.createOwnedTab("c1", { url: "https://a.test" });
  addTab({ id: 7 });
  const { groupId } = tabs.get(t.id);
  assert.notEqual(groupId, -1);
  const child = addTab({ openerTabId: 7, groupId });
  listeners.tabCreated.forEach((fn) => fn({ ...child }));
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.deepEqual([Tab.clientOwning(child.id), tabs.get(child.id).groupId, tabs.get(t.id).groupId], [null, -1, groupId]);
});

test("without tab groups the popup setting and the server flag still turn isolation off", async () => {
  const { Tab, chrome } = load({ withGroups: false });
  await chrome.storage.local.set({ isolationEnabled: false });
  assert.equal(await Tab.isEnabled(), false);
  await chrome.storage.local.set({ isolationEnabled: true });
  Tab.configure({ enabled: false });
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

// ── private windows ─────────────────────────────────────────

// Windows by id: { incognito, type, shownAt }, each with a tab in front. `last`: the one used
// last. state: allowed, and what windows.create answers in place of the window.
function withWindows(list, last, env = makeChrome()) {
  const { chrome, tabs } = env;
  const windows = new Map(Object.entries(list).map(([id, w]) => [Number(id), { id: Number(id), type: "normal", incognito: false, ...w }]));
  for (const { id, incognito, shownAt } of windows.values()) tabs.set(id * 1000, { id: id * 1000, windowId: id, active: true, incognito, lastAccessed: shownAt, url: incognito ? "https://secret.test/page" : "https://user.test/", title: incognito ? "Secret page" : "User", groupId: -1 });
  const state = { allowed: true, last, made: [], focused: [] };
  const create = chrome.tabs.create;
  const kindOf = (tab) => ({ ...tab, incognito: windows.get(tab.windowId)?.incognito === true });
  chrome.tabs.create = async (props) => {
    const tab = await create({ windowId: state.last, ...props });
    tabs.get(tab.id).incognito = windows.get(tab.windowId)?.incognito === true;
    return kindOf(tab);
  };
  // As both browsers: a group stays in one kind of window.
  const group = chrome.tabs.group;
  chrome.tabs.group = async (props) => {
    const of = props.groupId == null ? props.createProperties?.windowId : env.groups.get(props.groupId)?.windowId;
    if (of != null && windows.get(of)?.incognito !== windows.get(tabs.get(props.tabIds[0]).windowId)?.incognito) throw new Error("Tabs can only be moved between windows in the same profile.");
    return group(props);
  };
  chrome.extension = { isAllowedIncognitoAccess: async () => state.allowed };
  Object.assign(chrome.windows, {
    getLastFocused: async () => ({ ...windows.get(state.last), focused: true }),
    get: async (id) => {
      if (!windows.has(id)) throw new Error("No window");
      return { ...windows.get(id) };
    },
    getAll: async ({ windowTypes } = {}) => [...windows.values()].filter((w) => (!windowTypes || windowTypes.includes(w.type)) && [...tabs.values()].some((t) => t.windowId === w.id)),
    create: async (props) => {
      state.made.push(props);
      if ("answer" in state) return state.answer;
      const id = 70 + state.made.length;
      windows.set(id, { id, type: "normal", incognito: props.incognito === true });
      const tab = { id: id * 100, windowId: id, active: true, incognito: props.incognito === true, url: props.url, groupId: -1 };
      tabs.set(tab.id, tab);
      return { id, incognito: props.incognito === true, tabs: [{ ...tab }] };
    },
    update: async (id, props) => void state.focused.push([id, props]),
  });
  const focus = (id) => {
    state.last = id;
    env.listeners.focus.forEach((fn) => fn(id));
  };
  return Object.assign(start(env), { state, focus });
}
const USER = { reason: "user asked" };

test("which window a new session opens in: what the call says, else the one used last", async () => {
  const both = { 1: { shownAt: 5 }, 2: { incognito: true, shownAt: 9 }, 3: { shownAt: 7 } };
  for (const [last, opts, expected] of [
    [1, {}, 1],
    [2, {}, 2],
    [2, { incognito: false }, 3], // the normal one used last
    [1, { incognito: true, ...USER }, 2],
  ]) {
    const { Tab, tabs } = withWindows(both, last);
    const tab = await Tab.createOwnedTab("c1", opts);
    assert.equal(tab.windowId, expected, `${last} ${JSON.stringify(opts)}`);
    assert.equal(tabs.get(tab.id).active, false);
  }
  // Firefox may name a popup.
  const { Tab } = withWindows({ 1: { shownAt: 8 }, 2: { incognito: true, shownAt: 9 }, 3: { shownAt: 7 }, 4: { type: "popup" } }, 4);
  assert.equal((await Tab.createOwnedTab("c1", {})).windowId, 1);
});

test("the kind of window is decided once, by the window used last as the session started", async () => {
  const { Tab, state } = withWindows({ 1: {}, 2: { incognito: true } }, 1);
  await Tab.startSession("s1", {});
  state.last = 2;
  assert.equal((await Tab.createOwnedTab("s1", {})).windowId, 1, "the user went to incognito only later");
  assert.deepEqual(plain(await Tab.chooseMode("s1")), { incognito: false, changed: false, reason: null });
});

test("a change needs the other value and a reason; incognito needs one from the start", async () => {
  const { Tab, created } = withWindows({ 1: {}, 2: { incognito: true } }, 1);
  await assert.rejects(Tab.createOwnedTab("c1", { incognito: true }), { code: "INCOGNITO_REASON" });
  await assert.rejects(Tab.createOwnedTab("c1", { incognito: true, reason: "  " }), { code: "INCOGNITO_REASON" });
  assert.equal(created.length, 0);
  await Tab.createOwnedTab("c1", {});
  await assert.rejects(Tab.createOwnedTab("c1", { incognito: true }), /works in a normal window/);
  assert.deepEqual(plain(await Tab.chooseMode("c1", { incognito: true, reason: "a second account" })), { incognito: true, changed: true, reason: "a second account" });
  assert.equal((await Tab.createOwnedTab("c1", {})).windowId, 2, "and it stays");
  await assert.rejects(Tab.createOwnedTab("c1", { incognito: false }), /works in an incognito window/);
  assert.equal((await Tab.createOwnedTab("c1", { incognito: false, ...USER })).windowId, 1);
});

test("access off: an error with the setting's name, no tab and no window; asked for at every use", async () => {
  const { Tab, created, state, ctx } = withWindows({ 1: {}, 2: { incognito: true } }, 1);
  ctx.AutoDOMBrowser = { incognitoSetting: 'turn on "Allow in Incognito".' };
  await Tab.createOwnedTab("c1", { incognito: true, ...USER });
  state.allowed = false;
  await assert.rejects(Tab.createOwnedTab("c1", {}), (err) => err.code === "INCOGNITO_OFF" && /Allow in Incognito/.test(err.message));
  await assert.rejects(Tab.createOwnedTab("c2", { incognito: true, ...USER }), { code: "INCOGNITO_OFF" });
  assert.deepEqual([created.length, state.made.length], [1, 0]);
  assert.equal((await Tab.createOwnedTab("c2", {})).windowId, 1, "the refused wish has left nothing behind");
});

test("no incognito window is open: one is made in the background, and what is not one is a failure", async () => {
  const { Tab, tabs, state } = withWindows({ 1: {} }, 1);
  const tab = await Tab.createOwnedTab("c1", { url: "https://a.test/", incognito: true, ...USER });
  assert.deepEqual(plain(state.made), [{ url: "https://a.test/", incognito: true, focused: false }]);
  assert.deepEqual(plain(state.focused), [[1, { focused: true }]], "Firefox brings it to the front");
  assert.equal(tab.incognito, true);
  const [a, b] = await Promise.all([Tab.createOwnedTab("c1", {}), Tab.createOwnedTab("c2", { incognito: true, ...USER })]);
  assert.deepEqual([a.windowId, b.windowId, state.made.length], [tab.windowId, tab.windowId, 1], "used again");
  await Tab.release("c1", "finish_session");
  assert.equal(tabs.has(b.id), true, "another session's stays");

  for (const answer of [null, undefined]) {
    const none = withWindows({ 1: {} }, 1);
    none.state.answer = answer; // Chromium, when it may not show the window
    await assert.rejects(none.Tab.createOwnedTab("c1", { incognito: true, ...USER }), { code: "INCOGNITO_FAILED" });
    assert.equal(none.tabs.size, 1);
  }
  const wrong = withWindows({ 1: {}, 2: { incognito: true } }, 1);
  const create = wrong.chrome.tabs.create;
  wrong.chrome.tabs.create = (props) => create({ ...props, windowId: 1 }); // the browser's own pages
  await assert.rejects(wrong.Tab.createOwnedTab("c1", { incognito: true, ...USER }), { code: "INCOGNITO_FAILED" });
  assert.equal(wrong.tabs.size, 2, "the tab in the normal window is closed again");
});

test("a window AutoDOM made in the background is not the one the user was in last", async () => {
  const { Tab, state } = withWindows({ 1: {} }, 1);
  const { windowId } = await Tab.createOwnedTab("c1", { incognito: true, ...USER });
  state.last = windowId; // what Chromium says now
  assert.equal(Tab.userIsAway(windowId), true);
  assert.equal((await Tab.createOwnedTab("c2", {})).windowId, 1);
  assert.equal((await Tab.lastNormalWindow()).id, 1);
});

test("only private windows are open: false gets a normal one behind the user's", async () => {
  const { Tab, created, state } = withWindows({ 2: { incognito: true } }, 2);
  const tab = await Tab.createOwnedTab("c1", { url: "https://a.test/", incognito: false });
  assert.equal(created.length, 0, "no tab in the private window");
  assert.deepEqual(plain(state.made), [{ url: "https://a.test/", incognito: false, focused: false }]);
  assert.deepEqual(plain(state.focused), [[2, { focused: true }]]);
  assert.deepEqual(plain(Tab.list("c1").owned), [tab.id]);
});

test("a window made for a session goes with it, unless the user has a tab there or it is the last", async () => {
  for (const [users, last, stays] of [[false, false, false], [true, false, true], [false, true, true]]) {
    const { Tab, tabs, addTab, created } = withWindows({ 1: {} }, 1);
    const { id, windowId } = await Tab.createOwnedTab("c1", { incognito: true, ...USER });
    if (users) addTab({ windowId, url: "https://mine.test/" });
    if (last) tabs.delete(1000);
    await Tab.release("c1", "idle"); // the tab is in front there, but the user has not been
    assert.equal(tabs.has(id), false);
    assert.equal([...tabs.values()].some((t) => t.windowId === windowId), stays, `${users} ${last}`);
    assert.equal(created.length, last ? 1 : 0);
  }
});

test("such a window: also after the worker restarts; the user is not in it until they turn to it, then it stays", async () => {
  const first = withWindows({ 2: { incognito: true } }, 2);
  const { id } = await first.Tab.createOwnedTab("c1", { incognito: false });
  const env = restart(first);
  await env.Tab.ready();
  await env.Tab.release("c1", "finish_session");
  assert.deepEqual([env.removed.includes(id), env.created.length], [true, 0]);

  for (const visited of [false, true]) {
    const { Tab, tabs, focus } = withWindows({ 1: {} }, 1);
    const { id, windowId } = await Tab.createOwnedTab("c1", { incognito: true, ...USER });
    assert.deepEqual([Tab.userIsAway(windowId), Tab.userIsAway(1)], [true, false]);
    focus(windowId); // as it is made
    focus(1);
    assert.equal(Tab.userIsAway(windowId), true);
    if (visited) {
      await new Promise((r) => setTimeout(r, 1700));
      focus(windowId);
      focus(1);
    }
    assert.equal(Tab.userIsAway(windowId), !visited);
    await Tab.release("c1", "finish_session");
    assert.equal(tabs.has(id), false);
    assert.equal([...tabs.values()].some((t) => t.windowId === windowId), visited, "a blank tab keeps a window the user has used");
  }
});

test("two such windows that close together leave the browser one", async () => {
  const { Tab, tabs } = withWindows({ 1: {} }, 1);
  const a = await Tab.createOwnedTab("c1", { incognito: true, ...USER });
  tabs.delete(1000);
  const b = await Tab.createOwnedTab("c1", { incognito: false, ...USER });
  await Tab.release("c1", "finish_session");
  assert.deepEqual([a, b].map(({ id }) => tabs.has(id)), [false, false]);
  assert.equal(tabs.size, 1, "a blank tab");
});

test("the next tab opens where the user's private tab is, also when that is in no group", async () => {
  const list = { 1: {}, 2: { incognito: true, shownAt: 9 }, 3: { incognito: true, shownAt: 1 } };
  for (const [name, opts, prepare] of [["simple", {}], ["pinned in the strip", {}, (env) => (env.tabs.get(3000).pinned = true)], ["no groups", { withGroups: false }]]) {
    const env = withWindows(list, 1, makeChrome(opts));
    prepare?.(env);
    await env.Tab.adoptTab("c1", 3000);
    assert.equal((await env.Tab.createOwnedTab("c1", {})).windowId, 3, name);
  }
  // A popup takes no other tab: an incognito window of its own then, never a normal one.
  const popup = withWindows({ 1: {}, 2: { incognito: true, type: "popup" } }, 1);
  await popup.Tab.adoptTab("c1", 2000);
  assert.equal((await popup.Tab.createOwnedTab("c1", {})).incognito, true);
  // Its private tab has closed, and with it all that is known of a client without a session.
  for (const id of ["plain", "ses_1"]) {
    const env = withWindows({ 1: {}, 2: { incognito: true } }, 1);
    if (id === "ses_1") await env.Tab.startSession(id, {});
    await env.Tab.adoptTab(id, 2000);
    await env.chrome.tabs.remove(2000);
    assert.equal((await env.Tab.createOwnedTab(id, {})).incognito, true, id);
  }
});

test("where every window is private, a new session gets a tab in the last one", async () => {
  const env = makeChrome();
  const { Tab, created, state, chrome } = withWindows({ 2: { incognito: true }, 3: { incognito: true } }, 3, env);
  chrome.extension.inIncognitoContext = true;
  for (const opts of [{}, { incognito: false }]) {
    const tab = await Tab.createOwnedTab(`c${created.length}`, opts);
    assert.deepEqual([tab.windowId, state.made.length], [3, 0]);
  }
  assert.match(Tab.reasonOf("c0"), /every window/);
});

test("a session that has the user's private tab goes on in that window; groups per kind of window", async () => {
  const { Tab, tabs, groups } = withWindows({ 1: {}, 2: { incognito: true } }, 1);
  const normal = await Tab.createOwnedTab("c1", {});
  await Tab.adoptTab("c1", 2000);
  const second = await Tab.createOwnedTab("c1", {});
  assert.equal(second.windowId, 2);
  const group = (id) => tabs.get(id).groupId;
  assert.equal(group(second.id), group(2000));
  assert.notEqual(group(normal.id), group(2000));
  assert.deepEqual([groups.get(group(normal.id)).windowId, groups.get(group(2000)).windowId], [1, 2]);
  assert.equal(Tab.groupFor("c1", normal.id), group(normal.id));
  await Tab.release("c1", "finish_session");
  assert.deepEqual([tabs.has(normal.id), tabs.has(second.id), tabs.get(2000)?.groupId], [false, false, -1]);
});

test("of an incognito session only the id is stored, and after a restart it is told so", async () => {
  const env = withWindows({ 1: {}, 2: { incognito: true } }, 1);
  const { Tab, state } = env;
  await Tab.startSession("ses_0123456789abcdef", { task: "secret work" });
  await Tab.createOwnedTab("ses_0123456789abcdef", { url: "https://a.test/", incognito: true, ...USER });
  await Tab.createOwnedTab("plain", { incognito: true, ...USER });
  await Tab.saved();
  assert.deepEqual(plain(stored(env)).incognito, [{ id: "ses_0123456789abcdef", incognito: true }, { id: "plain", incognito: true }]);
  assert.deepEqual(plain(stored(env)).sessions, {});
  assert.doesNotMatch(JSON.stringify([...env.local, ...env.session]), /secret|a\.test/);

  const next = reload(env);
  next.ctx.AutoDOMBrowser = { incognitoSetting: "THE SETTING" };
  await next.Tab.ready();
  await next.Tab.explainEnd("ses_0123456789abcdef");
  assert.throws(() => next.Tab.assertLive("ses_0123456789abcdef"), (err) => err.code === "SESSION_UNKNOWN" && /keeps nothing/.test(err.message));
  state.allowed = false;
  await next.Tab.explainEnd("ses_0123456789abcdef");
  assert.throws(() => next.Tab.assertLive("ses_0123456789abcdef"), /INCOGNITO_OFF.*THE SETTING/);
  // A client without a session id may come back, but not into another tab without a word.
  await assert.rejects(next.Tab.createOwnedTab("plain", {}), { code: "INCOGNITO_LOST" });
  assert.equal((await next.Tab.createOwnedTab("plain", { incognito: false })).windowId, 1);
});

test("after an update or a restart: a session without a mode is a normal one, and one from an older build that had an incognito tab is private", async () => {
  for (const [isPrivate, expected] of [[false, 1], [true, 2]]) {
    const env = withWindows({ 1: {}, 2: { incognito: true } }, 2); // the user is in incognito just now
    const tab = isPrivate ? 2000 : 1000;
    env.session.set("__autodom_sessions_run", "r1");
    env.local.set("__autodom_sessions", { v: 1, run: "r1", sessions: { ses_1: { started: true, task: "secret work", isPrivate, owned: [{ id: tab, site: null }], adopted: [], grouped: [], pin: tab } } });
    const next = restart(env);
    await next.Tab.ready();
    await next.Tab.saved();
    assert.equal(next.Tab.isPrivateSession("ses_1"), isPrivate);
    assert.equal((await next.Tab.createOwnedTab("ses_1", {})).windowId, expected);
    await next.Tab.saved();
    if (isPrivate) assert.doesNotMatch(JSON.stringify([...next.local]), /secret work|2000/);
  }
});

test("the server is told why a session in incognito is over", async () => {
  const env = withWindows({ 1: {}, 2: { incognito: true } }, 2);
  await env.Tab.startSession("ses_1", {});
  await env.Tab.createOwnedTab("ses_1", {});
  await env.Tab.saved();
  env.chrome.extension.isAllowedIncognitoAccess = async () => false;
  const { over, why } = plain(await restart(env).Tab.announced());
  assert.deepEqual(over, ["ses_1"]);
  assert.match(why.ses_1, /INCOGNITO_OFF/);
});

test("a session that began while the user was in incognito is not taken for a normal one after a restart", async () => {
  const env = withWindows({ 1: {}, 2: { incognito: true } }, 2);
  await env.Tab.startSession("ses_1", { task: "secret work" });
  await env.Tab.saved();
  assert.deepEqual(plain(stored(env)).incognito, [{ id: "ses_1", incognito: true }]);
  assert.doesNotMatch(JSON.stringify([...env.local]), /secret work/);
});

test("an incognito window left behind by a session from before the restart is not where the user is", async () => {
  const env = withWindows({ 1: {}, 2: { incognito: true } }, 2);
  env.local.set("__autodom_sessions", { v: 1, sessions: {}, incognito: [{ id: "ses_1", incognito: true }] });
  const getLast = env.chrome.windows.getLastFocused;
  env.chrome.windows.getLastFocused = async () => ({ ...(await getLast()), focused: false }); // another application is in front
  const { Tab } = restart(env);
  assert.equal((await Tab.createOwnedTab("c1", {})).windowId, 1);
});

test("a window left behind is not where the user is, also after a second restart; the user going there ends that", async () => {
  const env = withWindows({ 1: {}, 2: { incognito: true } }, 2);
  env.local.set("__autodom_sessions", { v: 1, sessions: {}, incognito: [{ id: "ses_1", incognito: true }] });
  const getLast = env.chrome.windows.getLastFocused;
  env.chrome.windows.getLastFocused = async () => ({ ...(await getLast()), focused: false });
  const first = restart(env);
  await first.Tab.ready();
  await first.Tab.saved();
  assert.doesNotMatch(JSON.stringify(stored(first).incognito ?? []), /ses_1/);
  const { Tab } = restart(first);
  assert.equal((await Tab.createOwnedTab("c1", {})).windowId, 1);
});

test("a window left behind counts only while there is one", async () => {
  const env = withWindows({ 1: {}, 2: { incognito: true } }, 2);
  env.local.set("__autodom_sessions", { v: 1, sessions: {}, leftWindows: true });
  const getLast = env.chrome.windows.getLastFocused;
  env.chrome.windows.getLastFocused = async () => ({ ...(await getLast()), focused: false });
  const { Tab, local, listeners } = restart(env);
  await Tab.ready();
  const left = env.chrome.windows.getAll;
  env.chrome.windows.getAll = async (...a) => (await left(...a)).filter((x) => x.id !== 2);
  listeners.windowRemoved.forEach((fn) => fn(2));
  await new Promise((r) => setTimeout(r, 20));
  await Tab.saved();
  assert.equal(local.get("__autodom_sessions").leftWindows, undefined);
  // An incognito window that the user opens later is where they are.
  env.chrome.windows.getLastFocused = async () => ({ id: 3, incognito: true, focused: false });
  assert.equal((await Tab.chooseMode("c1")).incognito, true);
});

test("a normal session that worked in no incognito window leaves no such mark", async () => {
  const env = withWindows({ 1: {}, 2: { incognito: true } }, 1);
  await env.Tab.createOwnedTab("c1", { incognito: true, reason: "user asked" }); // in the user's window, none is made
  await env.Tab.saved();
  assert.equal(stored(env).leftWindows, undefined);
});

test("the stored sessions are not taken up before somebody asks: the worker has not said yet what to do with their tabs", async () => {
  const env = withWindows({ 1: {} }, 1);
  await env.Tab.startSession("ses_1", {});
  await env.Tab.createOwnedTab("ses_1", {});
  await env.Tab.saved();
  const next = restart(env);
  await new Promise((r) => setTimeout(r, 50));
  const restored = [];
  next.Tab.configure({ onRestored: (tabId) => restored.push(tabId) });
  await next.Tab.ready();
  assert.equal(restored.length, 1);
});

test("the mode is looked at again after the wait for the browser's answer", async () => {
  const { Tab, chrome } = withWindows({ 1: {}, 2: { incognito: true } }, 1);
  const access = gate(chrome.extension, "isAllowedIncognitoAccess");
  const incognito = Tab.chooseMode("c1", { incognito: true, ...USER });
  await access.waiting;
  await Tab.chooseMode("c1", { incognito: false });
  access.open();
  assert.equal((await incognito).changed, true, "the other call had decided it meanwhile");
});

test("a link the user opens in an incognito window from a session's page is theirs", async () => {
  const env = makeChrome({ tellsSource: true });
  const { Tab, tabs, listeners, addTab } = withWindows({ 1: {}, 2: { incognito: true } }, 1, env);
  await Tab.ready();
  await tick();
  const own = await Tab.createOwnedTab("c1", {});
  const child = addTab({ windowId: 2 });
  tabs.get(child.id).incognito = true;
  listeners.tabCreated.forEach((fn) => fn({ ...tabs.get(child.id) }));
  listeners.target.forEach((fn) => fn({ tabId: child.id, sourceTabId: own.id, sourceFrameId: 0, url: "https://child.test/" }));
  await tick();
  assert.equal(Tab.clientOwning(child.id), null);
  assert.equal(Tab.isPrivateSession("c1"), false);
});

test("a client without a session id begins anew after it has finished", async () => {
  const { Tab } = withWindows({ 1: {}, 2: { incognito: true } }, 1);
  for (const [id, stays] of [["plain", false], ["ses_1", true]]) {
    if (stays) await Tab.startSession(id, {});
    await Tab.createOwnedTab(id, { incognito: true, ...USER });
    await Tab.release(id, "finish_session");
    assert.equal(Tab.isPrivateSession(id), stays, id);
  }
});

test("mayStore: not for an incognito tab or session, nor for what a session was shown of one", async () => {
  const { Tab } = withWindows({ 1: {}, 2: { incognito: true } }, 1);
  await Tab.createOwnedTab("normal", {});
  await Tab.createOwnedTab("private", { incognito: true, ...USER });
  assert.equal(Tab.mayStore({ tabId: 2000 }), false);
  assert.equal(Tab.mayStore({ clientId: "private" }), false);
  assert.equal(Tab.mayStore({ tabId: 1000, clientId: "normal", data: { url: "https://secret.test/page" } }), true, "it opened that page itself");
  assert.equal(Tab.shows("normal", [{ id: 2000, incognito: true, url: "https://secret.test/page", title: 'Say "hi"' }, { id: 2002, incognito: true, url: "https://secret.test/2", title: "Secret page" }]), true);
  for (const data of [{ url: "https://secret.test/page" }, ["x Secret page x"], 'Say "hi"', { t: 'Say "hi"' }]) assert.equal(Tab.mayStore({ clientId: "normal", data }), false, JSON.stringify(data));
  assert.equal(Tab.mayStore({ clientId: "normal", data: { url: "https://other.test/" } }), true);
  Tab.shows(null, [{ id: 2001, incognito: true, url: "https://unseen.test/", title: "Unseen" }]);
  assert.equal(Tab.mayStore({ clientId: "normal", data: "https://unseen.test/" }), true, "a tab this session was not shown");
  assert.equal(Tab.mayStore({ data: "Secret page" }), false, "nobody's: looked at in any case");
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
    const { Tab, ctx, tabs, addTab, show, pageOpens } = load({ tellsSource: true });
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

test("a release leaves the user every tab they took out of its group or pinned", async () => {
  for (const reason of ["idle", "finish_session", "client_gone"]) {
    const { Tab, tabs } = load();
    const [out, elsewhere, pinned, kept] = await Promise.all([1, 2, 3, 4].map(() => Tab.createOwnedTab("c1", {})));
    tabs.get(out.id).groupId = -1;
    tabs.get(elsewhere.id).groupId = 77;
    tabs.get(pinned.id).pinned = true;
    const { closed } = await Tab.release("c1", reason);
    assert.deepEqual(plain(closed), [kept.id], reason);
    assert.deepEqual([out, elsewhere, pinned].map((t) => tabs.has(t.id)), [true, true, true]);
    assert.equal(tabs.get(elsewhere.id).groupId, 77, "and where they put it");
  }
});

test("tabs opened by an owned tab join the session; user-opened tabs do not", async () => {
  const { Tab, tabs, addTab, listeners } = load();
  const owner = await Tab.createOwnedTab("c1", {});
  const child = addTab({ openerTabId: owner.id });
  const userTab = addTab({});
  listeners.tabCreated.forEach((fn) => fn({ ...tabs.get(child.id) }));
  listeners.tabCreated.forEach((fn) => fn({ ...tabs.get(userTab.id) }));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(Tab.ownsTab("c1", child.id), true);
  assert.equal(Tab.ownsTab("c1", userTab.id), false);
  await Tab.release("c1");
  assert.equal(tabs.has(child.id), false);
  assert.equal(tabs.has(userTab.id), true);
});

// ── Tabs that pages open ────────────────────────────────────

// The user's tab 1 is in front, AutoDOM's own one in the background. env.byUser: what the tab
// guard finds out about the next tabs that AutoDOM's page opens.
async function withPages() {
  const env = load({ tellsSource: true });
  const { Tab } = env;
  Tab.configure({ childIsUsers: async (tab) => env.byUser === true && (await Tab.giveToUser(tab.id), true) });
  env.addTab({ id: 1, url: "https://user.test/" });
  env.show(1);
  env.own = (await Tab.createOwnedTab("c1", {})).id;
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

test("a tab opened from AutoDOM's page while it is in front is the user's when the guard says so", async () => {
  const env = await withPages();
  const { Tab, own, show, pageOpens, isActive } = env;
  show(own);
  env.byUser = true;
  const told = [];
  Tab.onChildTab((_clientId, { tabId }) => told.push(tabId));
  const byUser = pageOpens(own);
  await settle();
  assert.equal(Tab.clientOwning(byUser), null);
  assert.equal(isActive(byUser), true);
  assert.deepEqual(told, [], "no tool is given it");
  env.byUser = false;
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

test("a tab in a window that AutoDOM made for it, once it is in another, is the user's, also after a restart", async () => {
  const first = load();
  const { Tab, tabs } = first;
  const [a, b] = [await Tab.createOwnedTab("c1", {}), await Tab.createOwnedTab("c1", {})];
  for (const { id } of [a, b]) {
    Tab.movedOut(id);
    Object.assign(tabs.get(id), { windowId: 9, groupId: -1 });
    Tab.movedOut(id, 9);
  }
  assert.equal(Tab.leftWindow({ id: a.id, windowId: 9 }), false);
  await Tab.save();
  tabs.get(a.id).windowId = 1;
  const next = restart(first).Tab;
  assert.deepEqual(plain((await next.release("c1")).closed), [b.id]);
  assert.equal(tabs.has(a.id), true);
});

test("a tab the page opened itself counts as created for the guard: a page the user opens there makes it theirs", async () => {
  const first = await withPages();
  const { Tab, own, show, pageOpens } = first;
  show(own);
  const [taken, open] = [pageOpens(own), pageOpens(own)];
  await settle();
  assert.deepEqual([taken, open].map((id) => [Tab.staysPut(id), Tab.isCreated(id)]), [[true, true], [true, true]]);
  Tab.mark(open, "takeover");
  assert.equal(Tab.markOf(open), "takeover");
  let handOver;
  Tab.onGiveBack(() => new Promise((resolve) => (handOver = resolve)));
  void Tab.giveToUser(taken);
  assert.equal(Tab.ownsTab("c1", taken), false, "no call gets it from now on");
  await Tab.saved();
  // The worker stops before it was handed over.
  const { Tab: next, tabs } = restart(first);
  await next.ready();
  await settle();
  assert.deepEqual([next.ownsTab("c1", taken), next.clientOwning(taken), tabs.has(taken)], [false, null, true]);
  assert.deepEqual([next.markOf(open), next.staysPut(open)], ["takeover", true]);
  handOver?.();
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
  await settle();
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
  assert.deepEqual([theirs, ours].map((id) => Tab.staysPut(id)), [true, false]);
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
  const { ctx, Tab, addTab, show, pageOpens } = await withPages();
  addTab({ id: 2 }); // one they lent: only what AutoDOM did there counts
  await Tab.adoptTab("c1", 2);
  let now = 1000;
  ctx.Date = { now: () => now };
  show(2);
  Tab.actsOn(2)();
  now += Tab.ACTED_MS + 1;
  const late = pageOpens(2);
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

test("a worker that has just started does not know who was in front, so the tab is never closed", async () => {
  const first = await withPages();
  await first.Tab.saved();
  const { Tab, pageOpens, show } = restart(first);
  const early = pageOpens(first.own); // the event that woke it
  await settle();
  show(1);
  const later = pageOpens(first.own);
  await settle();
  assert.deepEqual([early, later].map((id) => [Tab.ownsTab("c1", id), Tab.staysPut(id)]), [[true, true], [true, false]]);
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

  first.tabs.delete(b.id); // while no worker ran
  const { Tab } = restart(first);
  await Tab.ready();
  const list = plain(Tab.list("c1"));
  assert.deepEqual(list.owned, [a.id]);
  assert.deepEqual(list.adopted, [7]);
  const out = await Tab.release("c1");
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

test("a tab that would not close stays what it was", async () => {
  const { Tab, addTab, removed } = load();
  addTab({ id: 2 });
  await Tab.adoptTab("c1", 2);
  const own = await Tab.createOwnedTab("c1", {});
  assert.deepEqual(plain(await Tab.closeManagedTab("c1", own.id)), { handled: false });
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

for (const answer of ["stay", "leave", "stay, and is on the blank tab"]) {
  test(`a window's last tab asks at the end of its session: its blank tab waits for the answer (${answer})`, async () => {
    const { ctx, Tab, tabs } = load();
    const own = await Tab.createOwnedTab("c1", {});
    let said;
    const page = new Promise((r) => (said = r));
    Tab.configure({ pageStays: () => page });
    ctx.AutoDOMBrowser = { leavePage: async () => ({ error: "asks first" }) };
    await Tab.release("c1", "finish_session");
    const blank = [...tabs.values()].find((t) => t.id !== own.id);
    assert.ok(blank, "the window keeps a tab whatever the user says");
    if (answer === "leave") tabs.delete(own.id);
    if (answer.endsWith("blank tab")) blank.active = true;
    said(answer !== "leave");
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual([...tabs.keys()], { stay: [own.id], leave: [blank.id] }[answer] ?? [own.id, blank.id]);
  });
}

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

test("onRelease fires for each session the sweep ends, with the reason", async () => {
  const { Tab } = load();
  const seen = [];
  Tab.onRelease((id, reason) => seen.push([id, reason]));
  await Tab.createOwnedTab("c1", {});
  await Tab.createOwnedTab("c2", {});
  await Tab.serverGone(["c1", "c2"]);
  await Tab.sweepIdle(Date.now() + Tab.DISCONNECT_MS);
  assert.deepEqual(plain(seen.sort()), [["c1", "disconnect"], ["c2", "disconnect"]]);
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

// ── sessions ────────────────────────────────────────────────────────────

const A = "ses_00000000000a7f3a";
const B = "ses_00000000000b9c1d";

test("a started session is live with no tabs, until it is released", async () => {
  const { Tab, tabs, listeners } = load();
  assert.equal(Tab.sessionState(A).status, "unknown");
  assert.equal(typeof Tab.sessionState(A).reason, "string");
  await Tab.startSession(A, { task: "Docs dashboard" });
  await Tab.startSession(A, { task: "something else" });
  assert.deepEqual(plain(Tab.sessionState(A)), { status: "live" });
  const t = await Tab.createOwnedTab(A, {});
  tabs.delete(t.id);
  listeners.tabRemoved.forEach((fn) => fn(t.id));
  assert.deepEqual(plain(Tab.sessionState(A)), { status: "live" }, "its last tab closing does not end it");
  await Tab.release(A, "finish_session");
  assert.deepEqual(plain(Tab.sessionState(A)), { status: "ended", reason: "finished" });
});

test("an ended session stays ended: it can start, claim, adopt and open nothing", async () => {
  const { Tab, addTab, tabs } = load();
  addTab({ id: 7 });
  await Tab.startSession(A);
  await Tab.release(A, "finish_session");
  await Tab.startSession(A);
  assert.equal(Tab.sessionState(A).status, "ended");
  assert.equal(Tab.claim(A, 7, "owned"), false);
  await assert.rejects(Tab.adoptTab(A, 7), { code: "SESSION_UNKNOWN" });
  await assert.rejects(Tab.createOwnedTab(A, {}), { code: "SESSION_UNKNOWN" });
  await Tab.claimTab(A, 7);
  assert.equal(Tab.clientOwning(7), null);
  assert.deepEqual([...tabs.keys()], [7]);
});

test("ended sessions answer with their reason", async () => {
  const { Tab } = load();
  Tab.configure({ idleMs: 1800000 });
  const end = async (id, fn) => {
    await Tab.startSession(id);
    await fn();
    assert.equal(Tab.sessionState(id).status, "ended");
    return Tab.sessionState(id).reason;
  };
  assert.equal(await end("s1", () => Tab.release("s1", "finish_session")), "finished");
  assert.equal(await end("s2", () => Tab.sweepIdle(Date.now() + 1800000)), "idle for 30 minutes");
  assert.equal(await end("s3", () => Tab.release("s3", "client_gone")), "disconnected");
  assert.equal(await end("s4", () => Tab.release("s4", "disconnect")), "disconnected");
  assert.equal(await end("s5", () => Tab.endSession("s5", "the browser was restarted")), "the browser was restarted");
  assert.equal(await end("s6", () => Tab.endSession("s6", "could not be restored")), "could not be restored");
  await Tab.startSession("s7", { idleMs: 60000 });
  assert.equal(await end("s7", () => Tab.sweepIdle(Date.now() + 60000)), "idle for 1 minute", "the session's own limit");
});

test("the newest 200 ended sessions are kept", async () => {
  const { Tab } = load();
  for (let i = 0; i <= 200; i++) {
    await Tab.startSession(`s${i}`);
    await Tab.release(`s${i}`, "finish_session");
  }
  assert.equal(Tab.sessionState("s0").status, "unknown");
  assert.equal(Tab.sessionState("s1").status, "ended");
  assert.equal(Tab.sessionState("s200").status, "ended");
});

test("ending a session right after a worker restart loses nothing stored", async () => {
  const first = load();
  await first.Tab.startSession(A);
  await first.Tab.startSession("s1");
  const t = await first.Tab.createOwnedTab(A, {});
  await restart(first).Tab.endSession("s1", "could not be restored");
  const { Tab } = restart(first);
  await Tab.ready();
  assert.equal(Tab.ownsTab(A, t.id), true);
  assert.equal(Tab.sessionState("s1").reason, "could not be restored");
});

test("endSession leaves a client that never started a session alone", async () => {
  const { Tab } = load();
  const t = await Tab.createOwnedTab("mcp_1", {});
  await Tab.endSession("mcp_1", "the browser was restarted");
  await Tab.endSession("mcp_2", "the browser was restarted");
  assert.equal(Tab.ownsTab("mcp_1", t.id), true);
  assert.equal(Tab.sessionState("mcp_2").status, "unknown");
  await Tab.createOwnedTab("mcp_2", {}); // it may still come
});

test("a client that never started a session leaves no ended record", async () => {
  const { Tab } = load();
  await Tab.createOwnedTab("mcp_1", {});
  assert.equal(Tab.sessionState("mcp_1").status, "live");
  await Tab.release("mcp_1", "idle");
  assert.equal(Tab.sessionState("mcp_1").status, "unknown");
  await Tab.createOwnedTab("mcp_1", {});
  assert.equal(Tab.sessionState("mcp_1").status, "live", "and may come back");
});

test("a worker restart keeps sessions, their titles and the ended list", async () => {
  const first = load();
  await first.Tab.startSession(A, { task: "Docs dashboard" });
  await first.Tab.startSession(B);
  const t = await first.Tab.createOwnedTab(A, {});
  await first.Tab.startSession("s1");
  await first.Tab.release("s1", "finish_session");
  const { Tab, groups } = restart(first);
  await Tab.ready();
  assert.deepEqual(plain(Tab.sessionState(A)), { status: "live" });
  assert.deepEqual(plain(Tab.sessionState(B)), { status: "live" }, "a session without tabs too");
  assert.deepEqual(plain(Tab.sessionState("s1")), { status: "ended", reason: "finished" });
  assert.equal(Tab.expectedGroupId(A, t.id), t.groupId);
  await Tab.startSession("s2", { task: "Docs dashboard" });
  const u = await Tab.createOwnedTab("s2", {});
  assert.equal(groups.get(u.groupId).title, "Docs dashboard (2)", "the restored title is still taken");
});

// ── ownership ───────────────────────────────────────────────────────────

test("claim is decided on the spot and has one holder", async () => {
  const { Tab } = load();
  await Tab.ready();
  assert.equal(Tab.claim(A, 7, "owned"), true);
  assert.equal(Tab.claim(B, 7, "adopted"), false);
  assert.equal(Tab.claim(A, 7, "adopted"), true, "the holder may ask again");
  assert.deepEqual(plain(Tab.list(A).owned), [7]);
  assert.deepEqual(plain(Tab.list(A).adopted), [], "and the kind stays");
  assert.equal(Tab.clientOwning(7), A);
  assert.equal(Tab.isOwnedByAnyClient(7), true);
  assert.equal(Tab.ownsTab(B, 7), false);
});

test("two sessions adopting one tab at the same moment: one wins", async () => {
  const { Tab, addTab } = load();
  addTab({ id: 7 });
  await Tab.startSession(A);
  await Tab.startSession(B);
  const results = await Promise.allSettled([Tab.adoptTab(A, 7), Tab.adoptTab(B, 7)]);
  assert.deepEqual(results.map((r) => r.status), ["fulfilled", "rejected"]);
  assert.equal(results[1].reason.code, "TAB_IN_USE");
  assert.equal(results[1].reason.message, "TAB_IN_USE: tab 7 is in use by another AutoDOM session.");
  assert.equal(Tab.clientOwning(7), A);
  assert.deepEqual(plain(Tab.list(B).adopted), []);
});

test("adopting a tab that is gone, or closes midway, leaves no claim", async () => {
  const { Tab, chrome, addTab } = load();
  await assert.rejects(Tab.adoptTab("c1", 99), /No tab with id: 99/);
  assert.equal(Tab.clientOwning(99), null);
  assert.equal(Tab.snapshot().length, 0, "the client it was for is forgotten");

  addTab({ id: 7 });
  const held = gate(chrome.tabs, "group");
  const adopting = Tab.adoptTab("c1", 7);
  await held.waiting;
  await chrome.tabs.remove(7);
  held.open();
  await assert.rejects(adopting, /No tab with id: 7/);
  assert.equal(Tab.clientOwning(7), null);
  assert.equal(Tab.snapshot().length, 0);
});

test("a tab being handed back is still in use until it is back", async () => {
  const { Tab, chrome, tabs, addTab } = load();
  addTab({ id: 1 });
  addTab({ id: 7 });
  await Tab.adoptTab(A, 7);
  const held = gate(chrome.tabs, "ungroup");
  const releasing = Tab.release(A, "finish_session");
  await held.waiting;
  assert.equal(Tab.ownsTab(A, 7), false, "the released session cannot act on it");
  await assert.rejects(Tab.adoptTab(B, 7), { code: "TAB_IN_USE" });
  await assert.rejects(Tab.adoptTab(A, 7), { code: "TAB_IN_USE" }, "nor take it again halfway");
  held.open();
  await releasing;
  await Tab.adoptTab(B, 7);
  assert.equal(Tab.ownsTab(B, 7), true);
  assert.notEqual(tabs.get(7).groupId, -1, "nothing undoes the new adoption");
});

test("releasing while a tab is being adopted puts the tab back", async () => {
  const { Tab, chrome, tabs, addTab } = load();
  addTab({ id: 1 });
  addTab({ id: 7 });
  await Tab.startSession(A);
  const held = gate(chrome.tabs, "group");
  const adopting = Tab.adoptTab(A, 7);
  await held.waiting;
  const releasing = Tab.release(A, "finish_session");
  held.open();
  await assert.rejects(adopting, { code: "SESSION_UNKNOWN" });
  assert.deepEqual(plain((await releasing).restored), [7]);
  assert.equal(tabs.get(7).groupId, -1);
  assert.equal(Tab.clientOwning(7), null);
});

test("releasing while a tab is being opened closes that tab", async () => {
  const { Tab, chrome, tabs, addTab } = load();
  addTab({ id: 1 });
  for (const id of [A, "mcp_1"]) {
    if (id === A) await Tab.startSession(A);
    const held = gate(chrome.tabs, "create");
    const opening = Tab.createOwnedTab(id, {});
    await held.waiting;
    const releasing = Tab.release(id, "finish_session");
    held.open();
    await assert.rejects(opening, { code: "SESSION_UNKNOWN" });
    assert.equal((await releasing).closed.length, 1);
    assert.deepEqual([...tabs.keys()], [1]);
    assert.equal(Tab.sessionState(id).status, id === A ? "ended" : "unknown");
  }
});

test("another tab closing while a client's first tab opens does not lose that tab", async () => {
  const { Tab, chrome } = load();
  const other = await Tab.createOwnedTab("c1", {});
  const held = gate(chrome.tabs, "create");
  const opening = Tab.createOwnedTab("c2", {});
  await held.waiting;
  await chrome.tabs.remove(other.id);
  held.open();
  const t = await opening;
  assert.equal(Tab.ownsTab("c2", t.id), true);
});

test("a restart restores every claim before anyone can take a tab", async () => {
  const first = load();
  first.addTab({ id: 7 });
  await first.Tab.adoptTab(A, 7);
  const owned = await first.Tab.createOwnedTab(A, {});
  const { Tab, chrome, listeners, addTab } = restart(first);
  const held = gate(chrome.tabs, "get"); // hydrate is checking that the tabs exist
  const hydrated = Tab.ready();
  await held.waiting;
  assert.equal(Tab.claim(B, 7, "adopted"), false);
  const child = addTab({ openerTabId: owned.id });
  listeners.tabCreated.forEach((fn) => fn({ ...child })); // the event that woke the worker
  held.open();
  await hydrated;
  await tick();
  assert.equal(Tab.ownsTab(A, 7), true);
  assert.equal(Tab.ownsTab(A, child.id), true);
});

test("stored claims on one tab by two clients: only one is restored", async () => {
  const record = { groupId: null, owned: [], adopted: [[7, null]], lastActivity: 0 }; // as older versions wrote it
  const { Tab, addTab, tabs } = load({ sessionSeed: { __autodom_tab_groups: { c1: record, c2: record } } });
  addTab({ id: 7 });
  await Tab.ready();
  assert.equal(Tab.clientOwning(7), "c1");
  assert.equal(Tab.ownsTab("c2", 7), false);
  assert.equal(Tab.snapshot().length, 1);
  await Tab.release("c1");
  assert.equal(tabs.has(7), true);
});

test("disown makes the tab the user's: out of the group, free, never closed", async () => {
  const { Tab, tabs, addTab } = load();
  addTab({ id: 1 });
  await Tab.startSession(A);
  const t = await Tab.createOwnedTab(A, {});
  const kept = await Tab.createOwnedTab(A, {});
  await Tab.disown(B, t.id); // not B's: nothing happens
  assert.equal(Tab.ownsTab(A, t.id), true);
  await Tab.disown(A, t.id);
  assert.equal(Tab.ownsTab(A, t.id), false);
  assert.equal(Tab.clientOwning(t.id), null);
  assert.equal(tabs.get(t.id).groupId, -1);
  await Tab.release(A, "finish_session");
  assert.equal(tabs.has(t.id), true);
  assert.equal(tabs.has(kept.id), false);
});

test("unpinning or disowning a tab that is still being adopted waits for it", async () => {
  for (const giveUp of ["releaseAdopted", "disown"]) {
    const { Tab, chrome, tabs, addTab } = load();
    addTab({ id: 1 });
    addTab({ id: 7 });
    const held = gate(chrome.tabs, "group");
    const adopting = Tab.adoptTab(A, 7);
    await held.waiting;
    const done = Tab[giveUp](A, 7);
    held.open();
    await Promise.all([adopting, done]);
    assert.equal(tabs.get(7).groupId, -1, giveUp);
    assert.equal(Tab.clientOwning(7), null);
  }
});

test("closing a managed tab keeps it taken until it is closed", async () => {
  const { Tab, chrome, addTab } = load();
  addTab({ id: 1 });
  const { id } = await Tab.createOwnedTab(A, {});
  assert.equal((await Tab.closeManagedTab(A, id)).handled, false, "the caller closes it");
  await assert.rejects(Tab.adoptTab(B, id), { code: "TAB_IN_USE" });
  await chrome.tabs.remove(id);
  assert.equal(Tab.clientOwning(id), null);
  assert.equal(Tab.snapshot().length, 0);
});

test("disown leaves a tab in the group the user dragged it to", async () => {
  const { Tab, tabs, groups } = load();
  const t = await Tab.createOwnedTab(A, {});
  groups.set(50, { id: 50, windowId: 1, title: "Mine" });
  tabs.get(t.id).groupId = 50;
  await Tab.disown(A, t.id);
  assert.equal(tabs.get(t.id).groupId, 50);
});

test("giving up its only tab forgets a client that never started a session", async () => {
  for (const giveUp of ["releaseAdopted", "disown"]) {
    const { Tab, addTab } = load();
    addTab({ id: 1 });
    addTab({ id: 7 });
    await Tab.adoptTab("mcp_1", 7);
    await Tab[giveUp]("mcp_1", 7);
    assert.equal(Tab.snapshot().length, 0, giveUp);
  }
});

test("a new tab another session took before the browser answered is not taken back", async () => {
  const { Tab, chrome, addTab } = load();
  const held = gate(chrome.tabs, "create");
  const opening = Tab.createOwnedTab(A, {});
  await held.waiting;
  addTab({ id: 1 });
  assert.equal(Tab.claim(B, 100, "adopted"), true); // the id the new tab gets
  held.open();
  await assert.rejects(opening, { code: "TAB_IN_USE" });
  assert.equal(Tab.ownsTab(A, 100), false);
  assert.equal(Tab.ownsTab(B, 100), true);
  assert.equal(Tab.clientOwning(100), B);
});

test("a direct claim is stored without waiting for it", async () => {
  const env = load();
  await env.Tab.ready();
  await env.Tab.saved();
  env.Tab.claim(A, 7, "owned");
  assert.deepEqual(stored(env).sessions[A].owned, [{ id: 7, site: null }]);
});

test("a call or claim before the stored sessions are back does not lose them", async () => {
  const first = load();
  first.addTab({ id: 7 });
  await first.Tab.startSession(A);
  const t = await first.Tab.createOwnedTab(A, {});
  const { Tab } = restart(first);
  const call = Tab.beginCall(A);
  Tab.claim(A, 7, "owned");
  assert.deepEqual(stored(first).sessions[A].owned, [{ id: t.id, site: null }], "nothing stored is overwritten yet");
  await Tab.ready();
  Tab.endCall(A, call);
  assert.deepEqual(plain(Tab.list(A).owned).sort(), [7, t.id].sort());
  assert.equal(Tab.expectedGroupId(A, t.id), t.groupId);
});

test("a child tab that opened and closed before a restart finished is not claimed", async () => {
  const first = load();
  const owned = await first.Tab.createOwnedTab(A, {});
  const { Tab, chrome, listeners, addTab } = restart(first);
  const held = gate(chrome.tabs, "get");
  const hydrated = Tab.ready();
  await held.waiting;
  const child = addTab({ openerTabId: owned.id });
  listeners.tabCreated.forEach((fn) => fn({ ...child }));
  await chrome.tabs.remove(child.id);
  held.open();
  await hydrated;
  await tick();
  assert.equal(Tab.clientOwning(child.id), null);
  assert.deepEqual(plain(Tab.list(A).owned), [owned.id]);
});

test("expectedGroupId: the group the tab was put in, null when it never was", async () => {
  const { Tab, tabs, addTab, listeners } = load();
  const t = await Tab.createOwnedTab(A, {});
  assert.equal(Tab.expectedGroupId(A, t.id), t.groupId);
  assert.equal(Tab.expectedGroupId(B, t.id), null);
  addTab({ id: 7, pinned: true });
  await Tab.adoptTab(A, 7);
  assert.equal(Tab.expectedGroupId(A, 7), null, "a pinned tab is not grouped");
  tabs.get(t.id).groupId = -1;
  listeners.groupRemoved.forEach((fn) => fn({ id: t.groupId }));
  assert.equal(Tab.expectedGroupId(A, t.id), t.groupId, "the user ungrouping it is what the caller must notice");
  const bare = load({ withGroups: false });
  const u = await bare.Tab.createOwnedTab(A, {});
  assert.equal(bare.Tab.expectedGroupId(A, u.id), null);
});

test("a tab opened by an owned or adopted tab during the session's action joins it; one the user opens from an adopted tab does not", async () => {
  const { Tab, addTab, listeners } = load();
  const open = (openerTabId) => {
    const t = addTab({ openerTabId });
    listeners.tabCreated.forEach((fn) => fn({ ...t }));
    return t.id;
  };
  const acted = new Set();
  addTab({ id: 7 });
  await Tab.adoptTab(A, 7);
  const owned = await Tab.createOwnedTab(A, {});
  assert.equal(Tab.ownsTab(A, open(owned.id)), true);
  assert.equal(Tab.ownsTab(A, open(7)), false, "nothing reports actions yet");
  Tab.configure({ actedRecently: (tabId) => acted.has(tabId) });
  assert.equal(Tab.ownsTab(A, open(7)), false, "the user's own click");
  acted.add(7);
  const child = open(7);
  assert.equal(Tab.ownsTab(A, child), true);
  assert.deepEqual(plain(Tab.list(A).owned), [owned.id, owned.id + 1, child], "it is AutoDOM's to close");
});

// ── group titles ────────────────────────────────────────────────────────

test('same task twice gives two groups titled "Docs dashboard" and "Docs dashboard (2)"', async () => {
  const { Tab, groups } = load();
  await Tab.startSession(A, { task: "Docs dashboard" });
  await Tab.startSession(B, { task: "Docs dashboard" });
  const [a, b] = await Promise.all([Tab.createOwnedTab(A, {}), Tab.createOwnedTab(B, {})]);
  assert.notEqual(a.groupId, b.groupId);
  assert.deepEqual([a, b].map((t) => groups.get(t.groupId).title), ["Docs dashboard", "Docs dashboard (2)"]);
  assert.deepEqual(plain([Tab.list(A).owned, Tab.list(B).owned]), [[a.id], [b.id]]);
});

test("two tabs opened at once by one session share one group", async () => {
  const { Tab, groups } = load();
  const [a, b] = await Promise.all([Tab.createOwnedTab(A, {}), Tab.createOwnedTab(A, {})]);
  assert.equal(a.groupId, b.groupId);
  assert.equal(groups.size, 1);
});

test("no task: titled by site and last 4 of the id once the first page is known", async () => {
  const { Tab, groups, listeners, addTab } = load();
  const title = (id) => groups.get(Tab.list(id).groupId).title;
  const update = (tabId, url) => listeners.tabUpdated.forEach((fn) => fn(tabId, { url }));
  await Tab.startSession(A);
  const t = await Tab.createOwnedTab(A, {});
  assert.equal(title(A), "AutoDOM · 7f3a", "no page yet");
  update(t.id, "about:blank");
  assert.equal(title(A), "AutoDOM · 7f3a");
  update(t.id, "https://app.example.com/items/list");
  await tick();
  assert.equal(title(A), "app.example.com · 7f3a");
  update(t.id, "https://other.test/");
  await tick();
  assert.equal(title(A), "app.example.com · 7f3a", "the first page names it");
  addTab({ id: 7, url: "https://reports.test/report" });
  await Tab.startSession(B);
  await Tab.adoptTab(B, 7);
  assert.equal(title(B), "reports.test · 9c1d", "an adopted tab has its page already");
  await Tab.startSession("ses_later");
  await Tab.createOwnedTab("ses_later", {});
  assert.equal(title("ses_later"), "AutoDOM · ater");
  await Tab.createOwnedTab("ses_later", { url: "https://later.test/" });
  assert.equal(title("ses_later"), "later.test · ater", "a group that is already there is renamed");
});

test("long or multi-line task is cut to one line of 40 characters", async () => {
  const { Tab, groups } = load();
  const titleFor = async (id, task) => {
    await Tab.startSession(id, { task });
    return groups.get((await Tab.createOwnedTab(id, { url: "https://a.test" })).groupId).title;
  };
  assert.equal(await titleFor("s1", "  Check the\n\tdashboard  "), "Check the dashboard");
  assert.equal(await titleFor("s2", "x".repeat(60)), "x".repeat(40));
  assert.equal(await titleFor("s3", "x".repeat(60)), "x".repeat(40) + " (2)");
  assert.equal(await titleFor("s4", "🙂".repeat(41)), "🙂".repeat(40), "no half characters");
  assert.equal(await titleFor("s5", " \n "), "a.test · s5", "an empty task is no task");
});

// ── release ─────────────────────────────────────────────────────────────

test("release awaits onBeforeRelease before closing or restoring", async () => {
  const { Tab, tabs, addTab } = load();
  addTab({ id: 1 });
  addTab({ id: 7 });
  await Tab.startSession(A);
  const t = await Tab.createOwnedTab(A, {});
  await Tab.adoptTab(A, 7);
  const seen = [];
  let finish;
  Tab.onRelease(() => seen.push("onRelease"));
  const off = Tab.onBeforeRelease(async (info) => {
    seen.push(plain(info));
    await new Promise((r) => (finish = r));
    seen.push([tabs.has(t.id), tabs.get(7).groupId === t.groupId]);
  });
  const releasing = Tab.release(A, "finish_session");
  assert.deepEqual(seen, ["onRelease"], "onRelease fires at once, and first");
  await tick();
  assert.equal(Tab.sessionState(A).status, "ended", "no call gets in meanwhile");
  assert.equal(tabs.has(t.id), true);
  finish();
  await releasing;
  assert.deepEqual(seen, [
    "onRelease",
    { sessionId: A, tabIds: [t.id, 7], reason: "finish_session" },
    [true, true],
  ]);
  assert.equal(tabs.has(t.id), false);
  off();
  await Tab.createOwnedTab("c1", {});
  await Tab.release("c1");
  assert.equal(seen.length, 4, "unsubscribed");
});

test("an onBeforeRelease hook that hangs or throws does not block the release past 2 s", async () => {
  const timers = [];
  const { Tab, tabs } = load({
    globals: fakeTimers(timers),
  });
  Tab.onBeforeRelease(() => { throw new Error("boom"); });
  Tab.onBeforeRelease(() => Promise.reject(new Error("async boom")));
  const a = await Tab.createOwnedTab("c1", {});
  await Tab.release("c1");
  assert.equal(tabs.has(a.id), false);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].cleared, true, "no timer left behind");
  Tab.onBeforeRelease(() => new Promise(() => {}));
  Tab.onBeforeRelease(() => new Promise(() => {}));
  const b = await Tab.createOwnedTab("c1", {});
  const releasing = Tab.release("c1");
  await tick();
  assert.equal(tabs.has(b.id), true);
  assert.deepEqual(timers.slice(1).map((t) => t.ms), [2000], "one limit for all hooks");
  timers[1].fn();
  await releasing;
  assert.equal(tabs.has(b.id), false);
});

test("a timed release leaves an owned tab open and ungrouped when it is the active tab of its window", async () => {
  for (const reason of ["idle", "client_gone", "disconnect"]) {
    const { Tab, tabs, addTab } = load();
    addTab({ id: 1 });
    const seen = await Tab.createOwnedTab(A, {});
    const other = await Tab.createOwnedTab(A, {});
    tabs.get(seen.id).active = true;
    const out = await Tab.release(A, reason);
    assert.deepEqual(plain(out.closed), [other.id], reason);
    assert.equal(tabs.get(seen.id).groupId, -1);
    assert.equal(Tab.clientOwning(seen.id), null, "it is the user's now");
    await Tab.adoptTab(B, seen.id);
    await Tab.release(B);
    assert.equal(tabs.has(seen.id), true);
  }
});

test("finish_session closes the active tab too when AutoDOM opened it", async () => {
  const { Tab, tabs, addTab } = load();
  addTab({ id: 1 });
  const t = await Tab.createOwnedTab(A, {});
  tabs.get(t.id).active = true;
  await Tab.release(A, "finish_session");
  assert.equal(tabs.has(t.id), false);
});

test("two sessions ending at once never empty their window", async () => {
  const { Tab, tabs } = load();
  await Tab.createOwnedTab(A, {});
  await Tab.createOwnedTab(B, {});
  await Promise.all([Tab.release(A), Tab.release(B)]);
  assert.equal(tabs.size, 1, "one blank tab keeps the window open");
});

test("a tab another session holds is never closed or listed by this one", async () => {
  const { Tab, tabs, addTab } = load();
  addTab({ id: 7 });
  await Tab.adoptTab(A, 7);
  await Tab.claimTab(B, 7);
  assert.deepEqual(plain(Tab.list(B)), { groupId: null, owned: [], adopted: [] });
  assert.equal(Tab.snapshot().length, 1);
  await Tab.release(B);
  assert.equal(tabs.has(7), true);
  assert.equal(Tab.ownsTab(A, 7), true);
});

// ── release and running calls ───────────────────────────────────────────

test("release waits for the session's running call before anything happens to its tabs", async () => {
  const { Tab, tabs, addTab } = load();
  addTab({ id: 1 });
  addTab({ id: 7 });
  await Tab.adoptTab(A, 7);
  const { groupId } = tabs.get(7);
  let hooks = 0;
  Tab.onBeforeRelease(async () => { hooks++; });
  Tab.beginCall(A);
  Tab.beginCall(A);
  const releasing = Tab.release(A, "client_gone");
  await tick();
  Tab.endCall(A);
  await tick();
  assert.equal(tabs.get(7).groupId, groupId, "one call is still running");
  assert.equal(hooks, 0);
  await assert.rejects(Tab.adoptTab(B, 7), { code: "TAB_IN_USE" });
  Tab.endCall(A);
  await releasing;
  assert.equal(hooks, 1);
  assert.equal(tabs.get(7).groupId, -1);
  await Tab.adoptTab(B, 7);
});

test("a call that never ends holds a release up for 35 s at most", async () => {
  const timers = [];
  const { Tab, tabs } = load({
    globals: fakeTimers(timers),
  });
  const t = await Tab.createOwnedTab(A, {});
  Tab.beginCall(A);
  const releasing = Tab.release(A, "client_gone");
  await tick();
  assert.deepEqual(timers.map((x) => x.ms), [35000]);
  assert.equal(tabs.has(t.id), true);
  timers[0].fn();
  await releasing;
  assert.equal(tabs.has(t.id), false);
  Tab.endCall(A); // late: nothing to end
  assert.equal(Tab.snapshot().length, 0);
});

test("a client's first call counts before it has a tab, and leaves nothing behind when it gets none", async () => {
  const { Tab } = load();
  Tab.beginCall("mcp_1");
  const t = await Tab.createOwnedTab("mcp_1", {});
  assert.deepEqual(plain(await Tab.sweepIdle(Date.now() + 1e9)), [], "its call is running");
  Tab.endCall("mcp_1");
  assert.equal(Tab.ownsTab("mcp_1", t.id), true);
  Tab.beginCall("mcp_2");
  Tab.endCall("mcp_2");
  assert.deepEqual(plain(Tab.snapshot().map((c) => c.clientId)), ["mcp_1"]);
});

test("a client that comes back during its release does not end the old call", async () => {
  const { Tab, tabs } = load();
  const t = await Tab.createOwnedTab("mcp_1", {});
  const old = Tab.beginCall("mcp_1");
  const releasing = Tab.release("mcp_1", "client_gone");
  const next = Tab.beginCall("mcp_1");
  Tab.endCall("mcp_1", next);
  await tick();
  assert.equal(tabs.has(t.id), true, "the old call is still running");
  Tab.endCall("mcp_1", old);
  await releasing;
  assert.equal(tabs.has(t.id), false);
});

test("a call on an ended session is not counted as the call its release waits for", async () => {
  const { Tab, tabs } = load();
  await Tab.startSession(A);
  const t = await Tab.createOwnedTab(A, {});
  const running = Tab.beginCall(A);
  const releasing = Tab.release(A, "client_gone");
  Tab.endCall(A, Tab.beginCall(A));
  await tick();
  assert.equal(tabs.has(t.id), true);
  Tab.endCall(A, running);
  await releasing;
});

test("a tab opened by an owned tab while its session is released is closed too", async () => {
  const { Tab, tabs, addTab, listeners } = load();
  addTab({ id: 1 });
  const t = await Tab.createOwnedTab(A, {});
  let children = 0;
  const openChild = (active) => {
    const child = addTab({ openerTabId: t.id, groupId: t.groupId, active }); // the browser groups it with its opener
    listeners.tabCreated.forEach((fn) => fn({ ...child }));
    children++;
    return child.id;
  };
  Tab.onBeforeRelease(async () => { openChild(false); });
  Tab.beginCall(A);
  const releasing = Tab.release(A, "finish_session");
  const early = openChild(false);
  assert.equal(Tab.clientOwning(early), A, "held, so nobody takes it");
  Tab.endCall(A);
  assert.equal((await releasing).closed.length, 3);
  assert.equal(children, 2);
  assert.deepEqual([...tabs.keys()], [1]);
});

test("a timed release hands over a child tab the user is looking at", async () => {
  const { Tab, tabs, addTab, listeners } = load();
  addTab({ id: 1 });
  const t = await Tab.createOwnedTab(A, {});
  let child;
  Tab.onBeforeRelease(async () => {
    child = addTab({ openerTabId: t.id, groupId: t.groupId, active: true });
    listeners.tabCreated.forEach((fn) => fn({ ...child }));
  });
  await Tab.release(A, "idle");
  assert.equal(tabs.has(t.id), false);
  assert.equal(tabs.get(child.id).groupId, -1);
  assert.equal(Tab.clientOwning(child.id), null);
});

test("a tab the user turns to while a timed release closes the others is handed over", async () => {
  const { Tab, chrome, tabs, addTab } = load();
  addTab({ id: 1 });
  const first = await Tab.createOwnedTab(A, {});
  const second = await Tab.createOwnedTab(A, {});
  const remove = chrome.tabs.remove;
  chrome.tabs.remove = async (id) => {
    await remove(id);
    if (id === first.id) tabs.get(second.id).active = true;
  };
  const out = await Tab.release(A, "idle");
  assert.deepEqual(plain(out.closed), [first.id]);
  assert.equal(tabs.get(second.id).groupId, -1);
  assert.equal(Tab.clientOwning(second.id), null);
});

test("a session released during the last step of opening or adopting a tab does not report success", async () => {
  for (const [target, method] of [["storage", "set"], ["tabs", "get"]]) {
    const { Tab, chrome, tabs, addTab } = load();
    addTab({ id: 1 });
    await Tab.startSession(A);
    const held = gate(target === "tabs" ? chrome.tabs : chrome.storage.local, method);
    const opening = Tab.createOwnedTab(A, {});
    await held.waiting;
    const releasing = Tab.release(A, "finish_session");
    held.open();
    await assert.rejects(opening, { code: "SESSION_UNKNOWN" }, `${target}.${method}`);
    await releasing;
    assert.deepEqual([...tabs.keys()], [1]);
  }
  const { Tab, chrome, tabs, addTab } = load();
  addTab({ id: 1 });
  addTab({ id: 7 });
  await Tab.startSession(A);
  const held = gate(chrome.storage.local, "set");
  const adopting = Tab.adoptTab(A, 7);
  await held.waiting;
  const releasing = Tab.release(A, "finish_session");
  held.open();
  await assert.rejects(adopting, { code: "SESSION_UNKNOWN" });
  await releasing;
  assert.equal(tabs.get(7).groupId, -1);
});

test("the sweep ends all that are due at once and skips one with a running call", async () => {
  const { Tab, tabs, addTab } = load();
  addTab({ id: 1 });
  const a = await Tab.createOwnedTab(A, {});
  const b = await Tab.createOwnedTab(B, {});
  const slow = await Tab.createOwnedTab("ses_slow", {});
  Tab.onBeforeRelease(({ sessionId }) => sessionId === "ses_slow" && new Promise(() => {}));
  Tab.beginCall(A);
  const later = Date.now() + Tab.DEFAULT_IDLE_MS + Tab.DISCONNECT_MS;
  const sweeping = Tab.sweepIdle(later);
  assert.deepEqual(plain(Tab.snapshot().map((s) => s.clientId)), [A], "the others end now");
  await tick();
  assert.equal(tabs.has(b.id), false, "B does not wait for the slow one");
  assert.equal(tabs.has(slow.id), true);
  assert.deepEqual(plain(await sweeping), [B, "ses_slow"]);
  assert.deepEqual([tabs.has(slow.id), tabs.has(a.id)], [false, true]);
  await Tab.serverGone([A]);
  assert.deepEqual(plain(await Tab.sweepIdle(later)), [], "gone for long, but its call still runs");
});

test("a tab that cannot be closed without losing the window is handed to the user", async () => {
  const { Tab, chrome, tabs } = load();
  const t = await Tab.createOwnedTab(A, {});
  chrome.tabs.create = async () => { throw new Error("no"); };
  assert.deepEqual(plain((await Tab.release(A)).closed), []);
  assert.equal(tabs.get(t.id).groupId, -1);
  assert.equal(Tab.clientOwning(t.id), null);
});

// ── who may use a tab or a window ───────────────────────────────────────

test("refuseTab: null for the session's own, else the error an agent gets", async () => {
  const { Tab, addTab } = load();
  addTab({ id: 7 });
  await Tab.startSession(A);
  await Tab.adoptTab(A, 7);
  assert.equal(Tab.refuseTab(A, 7), null);
  assert.equal(Tab.refuseTab(B, 7).message, "TAB_IN_USE: tab 7 is in use by another AutoDOM session.");
  assert.equal(Tab.refuseTab(A, 1).message, "TAB_IN_USE: tab 1 is the user's. If the user asked for it, take it with pin_tab {tabId:1} first.");
  assert.equal(Tab.refuseTab(A, 1).code, "TAB_IN_USE");
  await Tab.release(A, "finish_session");
  assert.equal(Tab.refuseTab(A, 7).code, "SESSION_UNKNOWN", "a session that is over is told that");
});

test("refuseWindow: a window needs a tab of the session's, and nobody else's to be closed or raised", async () => {
  const { Tab, addTab } = load();
  addTab({ id: 7 });
  await Tab.startSession(A);
  await Tab.adoptTab(A, 7);
  Tab.claim(B, 8);
  const win = (...ids) => ({ id: 3, tabs: ids.map((id) => ({ id })) });
  const refused = (session, w, whole) => Tab.refuseWindow(session, w, whole)?.message ?? null;
  assert.equal(refused(A, win(7), true), null);
  assert.equal(refused(A, win(7, 1), false), null);
  assert.equal(refused(A, win(7, 8), false), null);
  assert.match(refused(A, win(7, 1), true), /^TAB_IN_USE: window 3 is the user's\. .*pin_tab/);
  assert.match(refused(A, win(1), false), /^TAB_IN_USE: window 3 is the user's\. /);
  assert.equal(refused(A, win(7, 1, 8), true), "TAB_IN_USE: window 3 is in use by another AutoDOM session.");
});

test("a released popup leaves no blank tab behind", async () => {
  const { Tab, chrome, addTab, created, tabs } = load();
  addTab({ id: 1, active: true });
  chrome.windows.get = async (id) => ({ id, type: id === 5 ? "popup" : "normal" });
  await Tab.startSession(A);
  addTab({ id: 7, windowId: 5 });
  Tab.claim(A, 7);
  assert.deepEqual(plain((await Tab.release(A, "finish_session")).closed), [7]);
  assert.deepEqual(created, []);
  assert.deepEqual([...tabs.keys()], [1]);
});

test("onBeforeRelease also runs before one tab is handed back", async () => {
  const { Tab, addTab } = load();
  addTab({ id: 7 });
  addTab({ id: 8 });
  await Tab.startSession(A);
  const seen = [];
  Tab.onBeforeRelease(async ({ sessionId, tabIds, reason }) => {
    await tick();
    seen.push([sessionId, plain(tabIds), reason, Tab.ownsTab(A, tabIds[0])]);
  });
  await Tab.adoptTab(A, 7);
  await Tab.adoptTab(A, 8);
  await Tab.releaseAdopted(A, 7);
  await Tab.disown(A, 8);
  assert.deepEqual(seen, [[A, [7], "handed_back", true], [A, [8], "handed_back", true]]);
});

test("a popup of the session's keeps its window: its tab joins without being grouped", async () => {
  const { Tab, chrome, addTab, listeners } = load();
  chrome.windows.get = async (id) => ({ id, type: id === 5 ? "popup" : "normal" });
  await Tab.startSession(A, { task: "report" });
  const page = await Tab.createOwnedTab(A, { url: "https://a.test/" });
  const popup = addTab({ windowId: 5, openerTabId: page.id });
  listeners.tabCreated.forEach((fn) => fn({ ...popup }));
  await tick();
  assert.equal(Tab.ownsTab(A, popup.id), true);
  assert.equal(popup.windowId, 5);
  assert.equal(popup.groupId, -1, "grouping would move it out of its window");
  assert.equal(Tab.expectedGroupId(A, popup.id), null);
  assert.deepEqual(plain((await Tab.release(A, "finish_session")).closed.sort()), [page.id, popup.id].sort());
});

// ── onGiveBack ──────────────────────────────────────────────────────────

test("onGiveBack runs once, before the tab moves, on every way a tab leaves a session and stays open", async () => {
  const adopted = (s) => s.Tab.adoptTab(A, 7).then(() => 7);
  const owned = (over) => async (s) => {
    const { id } = await s.Tab.createOwnedTab(A, {});
    Object.assign(s.tabs.get(id), over);
    return id;
  };
  const ways = {
    "finish_session, adopted": [adopted, (s) => s.Tab.release(A, "finish_session")],
    unpin_tab: [adopted, (s, id) => s.Tab.releaseAdopted(A, id)],
    "close_tab, adopted": [adopted, (s, id) => s.Tab.closeManagedTab(A, id)],
    "disown, adopted": [adopted, (s, id) => s.Tab.disown(A, id)],
    "disown, owned": [owned(), (s, id) => s.Tab.disown(A, id)],
    "an idle release, visible owned tab": [owned({ active: true }), (s) => s.Tab.release(A, "idle")],
    "a tab that will not close": [owned(), (s) => {
      s.chrome.tabs.remove = async () => { throw new Error("no"); };
      return s.Tab.release(A, "finish_session");
    }],
    "a window that cannot be kept open": [owned({ windowId: 2 }), (s) => {
      s.chrome.tabs.create = async () => { throw new Error("no"); };
      return s.Tab.release(A, "finish_session");
    }],
  };
  for (const [way, [setUp, leave]] of Object.entries(ways)) {
    const s = load();
    s.addTab({ id: 1 });
    s.addTab({ id: 7 });
    await s.Tab.startSession(A);
    const id = await setUp(s);
    const { groupId } = s.tabs.get(id);
    const seen = [];
    s.Tab.onGiveBack(async (tabId) => {
      await tick();
      seen.push([tabId, s.tabs.get(tabId).groupId === groupId, s.Tab.clientOwning(tabId), s.Tab.ownsTab(A, tabId)]);
    });
    await leave(s, id);
    assert.deepEqual(seen, [[id, true, A, false]], `${way}: still in place and taken, but no call of the session's gets it`);
    assert.equal(s.tabs.get(id).groupId, -1, way);
    assert.equal(s.Tab.clientOwning(id), null, way);
  }
});

test("a tab that closes is not given back", async () => {
  const { Tab, tabs, addTab } = load();
  addTab({ id: 1 });
  const t = await Tab.createOwnedTab(A, {});
  const seen = [];
  Tab.onGiveBack((id) => seen.push(id));
  await Tab.release(A, "finish_session");
  assert.equal(tabs.has(t.id), false);
  assert.deepEqual(seen, []);
});

test("an onGiveBack hook that hangs or throws does not block the hand-back past 2 s", async () => {
  const timers = [];
  const { Tab, tabs, addTab } = load({
    globals: fakeTimers(timers),
  });
  addTab({ id: 1 });
  addTab({ id: 7 });
  Tab.onGiveBack(() => { throw new Error("boom"); });
  Tab.onGiveBack(() => Promise.reject(new Error("async boom")));
  await Tab.adoptTab(A, 7);
  assert.equal(await Tab.releaseAdopted(A, 7), true);
  assert.equal(tabs.get(7).groupId, -1);
  assert.deepEqual(timers.map((t) => [t.ms, t.cleared]), [[2000, true]], "no timer left behind");
  const off = Tab.onGiveBack(() => new Promise(() => {}));
  await Tab.adoptTab(A, 7);
  const { groupId } = tabs.get(7);
  const releasing = Tab.release(A, "finish_session");
  await tick();
  assert.equal(tabs.get(7).groupId, groupId, "it waits for the hook");
  await assert.rejects(Tab.adoptTab(B, 7), { code: "TAB_IN_USE" });
  assert.equal(timers[1].ms, 2000);
  timers[1].fn();
  assert.deepEqual(plain((await releasing).restored), [7]);
  assert.equal(tabs.get(7).groupId, -1);
  await Tab.adoptTab(B, 7);
  off();
  assert.equal(await Tab.releaseAdopted(B, 7), true, "unsubscribed");
  assert.deepEqual(Tab.onGiveBack("not a function")(), undefined);
});

// Timers run by hand. Each close has one of its own (CLOSE_MS), which these tests are not about.
function fakeTimers(timers) {
  return {
    setTimeout: (fn, ms) => (ms === 5000 ? 0 : timers.push({ fn, ms })),
    clearTimeout: (n) => { if (n) timers[n - 1].cleared = true; },
  };
}

// ── a page that will not let its tab close ──────────────────────────────

for (const reason of ["finish_session", "idle", "disconnect"]) {
  test(`a tab whose close never answers holds up neither the session's other tabs nor another session (${reason})`, async () => {
    const limits = [];
    const s = load({
      globals: {
        setTimeout: (fn, ms) => (ms === 5000 ? limits.push(fn) : setTimeout(fn, ms)),
        clearTimeout: (n) => clearTimeout(n),
      },
    });
    const { Tab, chrome, tabs, addTab } = s;
    addTab({ id: 1 });
    const asks = await Tab.createOwnedTab(A, {});
    const other = await Tab.createOwnedTab(A, {});
    const b = await Tab.createOwnedTab(B, {});
    const { remove } = chrome.tabs;
    chrome.tabs.remove = (id) => (id === asks.id ? new Promise(() => {}) : remove(id));
    const first = Tab.release(A, reason);
    const second = Tab.release(B, reason);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(tabs.has(other.id), false, "the other tab did not wait");
    assert.equal(limits.length, 2, "each close has a time limit");
    limits.forEach((end) => end());
    const out = plain(await first);
    assert.deepEqual([out.closed, out.left], [[other.id], [asks.id]]);
    assert.ok(out.refused.error);
    assert.deepEqual(plain(await second).closed, [b.id]);
    assert.deepEqual([...tabs.keys()], [1, asks.id]);
    assert.equal(tabs.get(asks.id).groupId, -1);
    assert.equal(Tab.clientOwning(asks.id), null, "it is the user's now");
  });
}

test("a tab that closes while it is handed back counts as closed, and its window keeps the blank one", async () => {
  const { ctx, Tab, tabs } = load();
  const own = await Tab.createOwnedTab(A, {});
  ctx.AutoDOMBrowser = { leavePage: async () => ({ error: "asks first" }) };
  Tab.onGiveBack(() => void tabs.delete(own.id)); // the user said "Leave"
  const out = plain(await Tab.release(A, "finish_session"));
  assert.deepEqual(out, { closed: [own.id], restored: [] });
  assert.equal(tabs.size, 1);
});

test("a tab the browser refuses to close is reported as left", async () => {
  const { Tab, chrome, tabs, addTab } = load();
  addTab({ id: 1 });
  const own = await Tab.createOwnedTab(A, {});
  chrome.tabs.remove = async () => { throw new Error("Tabs cannot be edited right now"); };
  const out = plain(await Tab.release(A, "finish_session"));
  assert.deepEqual([out.closed, out.left, out.refused], [[], [own.id], { error: "Tabs cannot be edited right now" }]);
  assert.ok(tabs.has(own.id));
  assert.equal(Tab.clientOwning(own.id), null);
});

test("tabs that ask are waited for together, not one after another", async () => {
  const { ctx, Tab, addTab } = load({ globals: { setTimeout, clearTimeout } });
  addTab({ id: 1 });
  const own = [];
  for (let i = 0; i < 10; i++) own.push((await Tab.createOwnedTab(A, {})).id);
  let asking = 0;
  let most = 0;
  ctx.AutoDOMBrowser = { leavePage: async () => {
    most = Math.max(most, ++asking);
    await new Promise((r) => setTimeout(r, 50));
    asking--;
    return { error: "asks first" };
  } };
  assert.deepEqual(plain(await Tab.release(A, "finish_session")).left, own);
  assert.equal(most, 10);
});

test("a tab that closed while its answer got lost counts as closed", async () => {
  const s = load({ globals: { setTimeout: (fn, ms) => (ms === 5000 ? void setTimeout(fn, 5) : setTimeout(fn, ms)), clearTimeout } });
  s.addTab({ id: 1 });
  const t = await s.Tab.createOwnedTab(A, {});
  const { remove } = s.chrome.tabs;
  s.chrome.tabs.remove = (id) => remove(id).then(() => new Promise(() => {}));
  const out = plain(await s.Tab.release(A, "finish_session"));
  assert.deepEqual(out, { closed: [t.id], restored: [] });
});

// ── a session outlives the worker, the extension and its server ─────────

const MIN = 60000;
const over = (Tab, id) => plain(Tab.sessionState(id));

test("reload: a session is restored when its tab exists with the same group and site; the pin points to it again", async () => {
  const first = load();
  const pins = new Map();
  first.Tab.configure({ pins: { get: (id) => pins.get(id), set() {} } });
  await first.Tab.startSession(A, { task: "alpha", idleMs: 5 * MIN });
  await first.Tab.startSession(B);
  const t = await first.Tab.createOwnedTab(A, { url: "https://a.test/x?key=1" });
  const u = await first.Tab.createOwnedTab(A, { url: "https://b.test/" });
  first.addTab({ id: 7, url: "https://user.test/" });
  await first.Tab.adoptTab(A, 7);
  pins.set(A, t.id);
  first.Tab.save();
  await first.Tab.saved();

  const { Tab, tabs } = reload(first);
  const restored = new Map();
  Tab.configure({ pins: { get: (id) => restored.get(id), set: (id, tabId) => restored.set(id, tabId) } });
  await Tab.ready();
  assert.deepEqual(over(Tab, A), { status: "live" });
  assert.deepEqual(over(Tab, B), { status: "live" }, "without tabs there is nothing to compare");
  assert.deepEqual([plain(Tab.list(A).owned), plain(Tab.list(A).adopted)], [[t.id, u.id], [7]]);
  assert.deepEqual([...restored], [[A, t.id]]);
  assert.equal(Tab.expectedGroupId(A, t.id), t.groupId);
  assert.equal(Tab.restoredPage(t.id), "https://a.test/x?key=1");
  // It keeps its own limit and gives the user's tab back to its place.
  Tab.linkChanged(true);
  assert.deepEqual(plain(await Tab.sweepIdle(Date.now() + 5 * MIN)), [A]);
  assert.deepEqual([...tabs.keys()], [7]);
  assert.equal(tabs.get(7).groupId, -1);
});

test("reload: a tab that shows another site is restored, and the page its session expects there is the old site", async () => {
  const first = load();
  await first.Tab.startSession(A);
  const t = await first.Tab.createOwnedTab(A, { url: "https://a.test/x" });
  first.tabs.get(t.id).url = "https://elsewhere.test/";
  const { Tab } = reload(first);
  await Tab.ready();
  assert.equal(Tab.ownsTab(A, t.id), true);
  assert.equal(Tab.restoredPage(t.id), "https://a.test");
  await Tab.disown(A, t.id);
  assert.equal(Tab.restoredPage(t.id), null);
});

test("reload: the tab id exists but group and site both differ: not attached, and the session could not be restored", async () => {
  const first = load();
  await first.Tab.startSession(A);
  await first.Tab.startSession(B);
  const t = await first.Tab.createOwnedTab(A, { url: "https://a.test/" });
  const mine = await first.Tab.createOwnedTab(B, { url: "https://b.test/" });
  const strange = await first.Tab.createOwnedTab(B, { url: "https://b.test/" });
  for (const id of [t.id, strange.id]) Object.assign(first.tabs.get(id), { url: "https://user.test/", groupId: -1 });
  const { Tab, tabs } = reload(first);
  await Tab.ready();
  assert.equal(over(Tab, A).status, "ended");
  assert.match(over(Tab, A).reason, /could not be restored/);
  assert.throws(() => Tab.assertLive(A), { code: "SESSION_UNKNOWN", message: /could not be restored/ });
  assert.equal(Tab.clientOwning(t.id), null);
  assert.deepEqual(plain(Tab.list(B).owned), [mine.id], "B goes on with the tab that is still its own");
  await Tab.release(B, "finish_session");
  assert.deepEqual([...tabs.keys()], [t.id, strange.id], "they stay open");
});

test("without tab groups a tab is known by its site only", async () => {
  const first = load({ withGroups: false });
  await first.Tab.startSession(A);
  const t = await first.Tab.createOwnedTab(A, { url: "https://a.test/" });
  const again = reload(first);
  await again.Tab.ready();
  assert.equal(again.Tab.ownsTab(A, t.id), true);
  await again.Tab.saved();
  first.tabs.get(t.id).url = "https://user.test/";
  const { Tab } = reload(first);
  await Tab.ready();
  assert.equal(over(Tab, A).status, "ended");
});

test("a session whose tabs were all closed while no worker ran is live, with a pin that says so; after a reload it is over", async () => {
  const first = load();
  await first.Tab.startSession(A);
  const t = await first.Tab.createOwnedTab(A, { url: "https://a.test/" });
  first.Tab.configure({ pins: { get: () => t.id, set() {} } });
  first.Tab.save();
  await first.Tab.saved();
  first.tabs.delete(t.id);
  const { Tab } = restart(first);
  const pins = [];
  Tab.configure({ pins: { get() {}, set: (...pin) => pins.push(pin) } });
  await Tab.ready();
  assert.equal(over(Tab, A).status, "live");
  assert.deepEqual(pins, [[A, null]]);

  first.local.set("__autodom_sessions", { ...stored(first), sessions: { [A]: { started: true, owned: [{ id: t.id, site: "https://a.test" }] } } });
  const again = reload(first);
  await again.Tab.ready();
  assert.match(over(again.Tab, A).reason, /could not be restored/);
});

test("browser start clears the map; the old id says that the browser was restarted, and no tab is touched", async () => {
  const first = load();
  await first.Tab.startSession(A);
  await first.Tab.createOwnedTab("mcp_1", { url: "https://a.test/" });
  const t = await first.Tab.createOwnedTab(A, { url: "https://a.test/" });
  const { Tab, tabs } = startBrowser(first); // the same tab ids, groups and sites
  await Tab.ready();
  assert.deepEqual(over(Tab, A), { status: "ended", reason: "the browser was restarted" });
  assert.equal(over(Tab, "mcp_1").status, "unknown");
  assert.equal(Tab.clientOwning(t.id), null);
  assert.equal(tabs.size, 2);
  await Tab.saved();
  assert.deepEqual(stored(first).sessions, {});
  const next = reload(first);
  await next.Tab.ready();
  assert.equal(over(next.Tab, A).reason, "the browser was restarted", "also after a later reload");
});

test("a browser start that is told late still lets go of everything", async () => {
  const first = load();
  await first.Tab.startSession(A);
  const t = await first.Tab.createOwnedTab(A, { url: "https://a.test/" });
  const { Tab, listeners } = reload(first);
  await Tab.ready();
  await Tab.startSession(B);
  assert.equal(over(Tab, A).status, "live");
  listeners.startup.forEach((fn) => fn());
  assert.equal(over(Tab, A).reason, "the browser was restarted");
  assert.equal(Tab.clientOwning(t.id), null);
  assert.equal(over(Tab, B).status, "live", "it began in this run");
});

test("the map of an older version is read once", async () => {
  const seed = {
    __autodom_tab_groups: { [A]: { groupId: null, owned: [5], adopted: [], grouped: [], started: true, task: "alpha", lastActivity: 1 } },
    __autodom_ended_sessions: [[B, "finished"]],
  };
  const env = load({ sessionSeed: seed });
  env.addTab({ id: 5, url: "https://a.test/" });
  await env.Tab.ready();
  assert.equal(env.Tab.ownsTab(A, 5), true);
  assert.equal(over(env.Tab, B).reason, "finished");
  assert.equal(env.session.has("__autodom_tab_groups"), false);
  await env.Tab.saved();
  const [{ page, ...kept }] = stored(env).sessions[A].owned;
  assert.deepEqual([kept, typeof page], [{ id: 5, site: "https://a.test" }, "number"]);
});

test("serverGone marks sessions; a call within 2 minutes revives, after that they are released", async () => {
  const { Tab, tabs, addTab } = load();
  addTab({ id: 1 });
  Tab.linkChanged(true);
  await Tab.startSession(A);
  await Tab.startSession(B);
  const a = await Tab.createOwnedTab(A, {});
  const b = await Tab.createOwnedTab(B, {});
  await Tab.serverGone([A, B, "ses_unknown"]);
  assert.deepEqual([tabs.has(a.id), tabs.has(b.id)], [true, true]);
  Tab.linkChanged(false);
  Tab.linkChanged(true); // the link alone does not bring the process back
  assert.deepEqual(plain(await Tab.sweepIdle(Date.now() + 2 * MIN - 1000)), []);
  Tab.endCall(A, Tab.beginCall(A));
  assert.deepEqual(plain(await Tab.sweepIdle(Date.now() + 2 * MIN)), [B]);
  assert.deepEqual([tabs.has(a.id), tabs.has(b.id)], [true, false]);
  assert.equal(over(Tab, B).reason, "disconnected");
});

test("a lost browser link releases per session after 2 minutes, not before, and not what needs no server", async () => {
  const { Tab } = load();
  Tab.configure({ standalone: ["runner"] });
  Tab.linkChanged(true);
  await Tab.startSession(A);
  await Tab.createOwnedTab("runner", {});
  Tab.linkChanged(false);
  assert.deepEqual(plain(await Tab.sweepIdle(Date.now() + 2 * MIN - 1000)), []);
  assert.equal(Tab.isLinkGivenUp(Date.now() + 2 * MIN - 1000), false);
  assert.equal(Tab.isLinkGivenUp(Date.now() + 2 * MIN), true);
  Tab.linkChanged(true);
  assert.deepEqual(plain(await Tab.sweepIdle(Date.now() + 3 * MIN)), [], "the link is back");
  Tab.linkChanged(false);
  const call = Tab.beginCall(A); // it was on its way when the link went
  assert.deepEqual(plain(await Tab.sweepIdle(Date.now() + 3 * MIN)), []);
  Tab.endCall(A, call);
  assert.deepEqual(plain(await Tab.sweepIdle(Date.now() + 3 * MIN)), [A]);
  assert.deepEqual(plain(await Tab.announced()), { ids: [], over: [A] });
});

test("the two minutes and the idle time go on over a worker restart", async () => {
  const first = load();
  first.Tab.linkChanged(true);
  await first.Tab.startSession(A);
  await first.Tab.startSession(B);
  await first.Tab.serverGone([A]);
  const data = stored(first);
  data.sessions[A].disconnectedAt -= 2 * MIN;
  data.sessions[B].lastActivity -= 30 * MIN;
  const { Tab } = restart(first);
  await Tab.ready();
  Tab.linkChanged(true);
  assert.deepEqual(plain(await Tab.sweepIdle()), [A, B]);
  assert.deepEqual([over(Tab, A).reason, over(Tab, B).reason], ["disconnected", "idle for 30 minutes"]);
});

test("a worker that stops in the middle of a release goes on with it when it starts again", async () => {
  for (const again of [restart, reload]) {
    const first = load();
    first.addTab({ id: 1 });
    first.addTab({ id: 7, url: "https://user.test/" });
    await first.Tab.startSession(A);
    const t = await first.Tab.createOwnedTab(A, { url: "https://a.test/" });
    await first.Tab.adoptTab(A, 7);
    first.Tab.beginCall(A); // the release waits for it, and the worker stops
    first.Tab.release(A, "finish_session");
    await first.Tab.saved();
    const { Tab, tabs } = again(first);
    await Tab.ready();
    assert.deepEqual(over(Tab, A), { status: "ended", reason: "finished" });
    for (let i = 0; i < 50 && tabs.has(t.id); i++) await tick();
    assert.equal(tabs.has(t.id), false);
    assert.equal(tabs.get(7).groupId, -1);
    await tick();
    await Tab.saved();
    assert.deepEqual(stored(first).releasing, []);
  }
});

test("a worker that stops while it closes and puts back tabs does the rest when it starts again", async () => {
  const first = load();
  first.addTab({ id: 1 });
  first.addTab({ id: 7, url: "https://user.test/", index: 1 });
  await first.Tab.startSession(A);
  const [t, u] = [await first.Tab.createOwnedTab(A, { url: "https://a.test/" }), await first.Tab.createOwnedTab(A, { url: "https://a.test/2" })];
  await first.Tab.adoptTab(A, 7);
  // First it hangs on the way back of the user's tab, then on the close of the first of its own.
  for (const [target, method, left] of [[first.chrome.tabs, "ungroup", [t.id, u.id]], [first.chrome.tabs, "remove", [t.id, u.id]]]) {
    const env = method === "ungroup" ? first : restart(first);
    const real = target[method];
    target[method] = () => new Promise(() => {});
    if (env === first) first.Tab.release(A, "finish_session");
    else await env.Tab.ready();
    await tick();
    env.Tab.claim("other", 900, "owned"); // somebody else's change is stored meanwhile
    await env.Tab.saved();
    const [record] = stored(first).releasing;
    assert.deepEqual(record.owned.map((o) => o.id), left, method);
    assert.deepEqual(record.adopted.map(([id]) => id), method === "ungroup" ? [7] : []);
    target[method] = real;
  }
  const { Tab, tabs } = restart(first);
  await Tab.ready();
  for (let i = 0; i < 50 && (tabs.has(t.id) || tabs.has(u.id)); i++) await tick();
  assert.deepEqual([...tabs.keys()], [1, 7]);
  assert.equal(tabs.get(7).groupId, -1);
});

test("a tab its own tab opened is known by its site too", async () => {
  const env = load();
  const t = await env.Tab.createOwnedTab(A, { url: "https://a.test/" });
  const child = env.addTab({ openerTabId: t.id, url: "https://b.test/x" });
  env.listeners.tabCreated.forEach((fn) => fn({ ...child }));
  await tick();
  await env.Tab.saved();
  const { page, ...rest } = stored(env).sessions[A].owned[1];
  assert.deepEqual([rest, typeof page], [{ id: child.id, site: "https://b.test" }, "number"]);
});

test("many changes at once are few writes, and saved() waits for the last of them", async () => {
  const env = load();
  await env.Tab.startSession(A);
  let writes = 0;
  const { set } = env.chrome.storage.local;
  env.chrome.storage.local.set = async (o) => (writes++, await tick(), set(o));
  for (let id = 10; id < 40; id++) env.Tab.claim(A, id, "owned");
  await env.Tab.saved();
  assert.equal(stored(env).sessions[A].owned.length, 30);
  assert.ok(writes <= 2, `${writes} writes`);
});

test("what is stored of a page is its site and a mark of its address; of a private window's nothing", async () => {
  const env = load();
  await env.Tab.startSession(A);
  await env.Tab.startSession(B);
  const t = await env.Tab.createOwnedTab(A, { url: "https://a.test/secret?token=1#frag" });
  env.addTab({ id: 7, url: "https://private.test/", incognito: true });
  env.tabs.get(7).incognito = true;
  await env.Tab.adoptTab(B, 7);
  env.listeners.tabUpdated.forEach((fn) => fn(t.id, { url: "https://b.test/other" }, { ...env.tabs.get(t.id) }));
  await env.Tab.saved();
  const [{ page, ...rest }] = stored(env).sessions[A].owned;
  assert.deepEqual([rest, typeof page], [{ id: t.id, site: "https://b.test" }, "number"], "of the address only a number to compare");
  assert.doesNotMatch(JSON.stringify(stored(env)), /secret|token|frag|private\.test/);
});

test("a server that is back ends the two minutes, unless the link is down", async () => {
  const { Tab } = load();
  Tab.linkChanged(true);
  await Tab.startSession(A);
  await Tab.startSession(B);
  await Tab.serverGone([A, B]);
  await Tab.serverBack([A, "ses_unknown"]);
  assert.deepEqual(plain(await Tab.sweepIdle(Date.now() + 3 * MIN)), [B]);
  await Tab.serverGone([A]);
  Tab.linkChanged(false);
  await Tab.serverBack([A]);
  Tab.linkChanged(true);
  assert.deepEqual(plain(await Tab.sweepIdle(Date.now() + 3 * MIN)), [], "from here on it is a matter of the link");
});

test("without tab groups another page of the same site under a used-again id is the user's, also for a half-done release", async () => {
  for (const half of [false, true]) {
    const first = load({ withGroups: false });
    first.addTab({ id: 1 });
    await first.Tab.startSession(A);
    const t = await first.Tab.createOwnedTab(A, { url: "https://a.test/mine" });
    if (half) {
      first.Tab.beginCall(A);
      first.Tab.release(A, "finish_session");
    }
    await first.Tab.saved();
    first.tabs.get(t.id).url = "https://a.test/of-the-user";
    const { Tab, tabs } = reload(first); // a browser start that nobody told of
    await Tab.ready();
    await tick();
    assert.equal(Tab.clientOwning(t.id), null);
    assert.equal(tabs.has(t.id), true);
    assert.equal(over(Tab, A).status, "ended");
  }
});

test("a browser start told in the middle of a resumed release stops it: no tab is closed or moved", async () => {
  for (const method of ["remove", "ungroup"]) {
    const first = load();
    first.addTab({ id: 1 });
    first.addTab({ id: 7, url: "https://user.test/" });
    await first.Tab.startSession(A);
    const [t, u] = [await first.Tab.createOwnedTab(A, { url: "https://a.test/" }), await first.Tab.createOwnedTab(A, { url: "https://a.test/2" })];
    if (method === "ungroup") await first.Tab.adoptTab(A, 7);
    first.Tab.beginCall(A);
    first.Tab.release(A, "finish_session");
    await first.Tab.saved();
    const env = reload(first);
    let hung = 0;
    const real = env.chrome.tabs.query;
    // It is on its way: for the user's tab it asks for nothing first, for its own it counts the window's tabs.
    env.chrome.tabs.query = async (q) => (hung++, await new Promise((r) => setTimeout(r, 60)), real(q));
    await env.Tab.ready();
    for (let i = 0; i < 40 && !hung; i++) await tick();
    env.listeners.startup.forEach((fn) => fn());
    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual([env.tabs.has(t.id), env.tabs.has(u.id)], [true, true], method);
    assert.equal(env.Tab.clientOwning(t.id), null);
  }
});

test("a damaged record costs that session, not the others; another format is not read", async () => {
  const first = load();
  await first.Tab.startSession(A);
  await first.Tab.startSession(B);
  const [a, b] = [await first.Tab.createOwnedTab(A, { url: "https://a.test/" }), await first.Tab.createOwnedTab(B, { url: "https://b.test/" })];
  await first.Tab.saved();
  const good = stored(first);
  for (const damage of [{ grouped: 5 }, { owned: [null] }, { adopted: [7] }, null]) {
    const data = structuredClone(good);
    data.sessions = { ses_damaged: damage && { started: true, ...damage }, mcp_1: damage, ...data.sessions };
    data.sessions[A] = damage && { ...data.sessions[A], ...damage };
    data.ended = [null, { id: "s1", reason: "finished" }];
    data.releasing = [{}, "x"];
    first.local.set("__autodom_sessions", data);
    const { Tab } = restart(first);
    await Tab.ready();
    assert.equal(over(Tab, B).status, "live", JSON.stringify(damage));
    assert.equal(Tab.ownsTab(B, b.id), true);
    assert.equal(Tab.clientOwning(a.id), null);
    assert.match(over(Tab, A).reason, /could not be restored/);
    assert.equal(over(Tab, "s1").reason, "finished");
    assert.equal(over(Tab, "mcp_1").status, "unknown", "a client without a session may come back");
  }
  first.local.set("__autodom_sessions", { ...structuredClone(good), v: 2 });
  const { Tab } = restart(first);
  await Tab.ready();
  assert.equal(over(Tab, A).status, "unknown");
});

test("a write that fails is tried again, at once and later", async () => {
  const later = [];
  const env = load({ globals: { setTimeout: (fn, ms) => (ms === 5000 ? later.push(fn) : setTimeout(fn, ms)) } });
  await env.Tab.ready();
  const { set } = env.chrome.storage.local;
  let fails = 1;
  env.chrome.storage.local.set = async (o) => {
    if (fails-- > 0) throw new Error("disk full");
    return set(o);
  };
  await env.Tab.startSession(A);
  assert.ok(stored(env).sessions[A]);
  fails = 2;
  await env.Tab.startSession(B);
  assert.equal(stored(env).sessions[B], undefined);
  assert.equal(later.length, 1);
  later[0]();
  await env.Tab.saved();
  assert.ok(stored(env).sessions[B]);
});

test("the clocks stand still while the machine sleeps", async () => {
  const { Tab } = load();
  Tab.linkChanged(true);
  await Tab.startSession(A);
  await Tab.startSession(B);
  await Tab.serverGone([B]);
  const t0 = Date.now();
  Tab.noteAwake(t0);
  Tab.noteAwake(t0 + 30000);
  const woken = t0 + 8 * 60 * MIN;
  Tab.noteAwake(woken);
  assert.deepEqual(plain(await Tab.sweepIdle(woken)), []);
  for (let at = woken; at < woken + 2 * MIN; at += 30000) Tab.noteAwake(at);
  assert.deepEqual(plain(await Tab.sweepIdle(woken + 2 * MIN)), [B], "awake they go on");
  assert.deepEqual(plain(await Tab.sweepIdle(woken + 30 * MIN)), [A]);
});

test("a short sleep counts too", async () => {
  const { Tab } = load();
  Tab.linkChanged(true);
  await Tab.startSession(A);
  await Tab.serverGone([A]);
  const t0 = Date.now();
  Tab.noteAwake(t0);
  Tab.noteAwake(t0 + 100000); // 30 s of it awake at most
  assert.deepEqual(plain(await Tab.sweepIdle(t0 + 125000)), [], "125 s by the clock, 55 s awake");
});

test("a clock set back ends no session early, and none lives for ever", async () => {
  let ahead = 0;
  class Clock extends Date {
    static now() {
      return Date.now() + ahead;
    }
  }
  const sweep = (Tab, more = 0) => {
    ahead += more;
    Tab.noteAwake();
    return Tab.sweepIdle();
  };
  const awake = async (Tab, ms) => {
    const ended = [];
    for (; ms > 0; ms -= 30000) ended.push(...(await sweep(Tab, 30000)));
    return plain(ended);
  };
  // Back 60 minutes, then a call.
  const one = load({ globals: { Date: Clock } });
  one.Tab.linkChanged(true);
  await one.Tab.startSession(A);
  await one.Tab.startSession(B);
  await sweep(one.Tab);
  ahead -= 60 * MIN;
  one.Tab.touch(A);
  assert.deepEqual(await awake(one.Tab, 29 * MIN), []);
  assert.deepEqual((await awake(one.Tab, 3 * MIN)).sort(), [A, B], "both 30 minutes on the new clock");

  // Back 3 minutes, then the link is lost.
  const two = load({ globals: { Date: Clock } });
  two.Tab.linkChanged(true);
  await two.Tab.startSession(A);
  await sweep(two.Tab);
  ahead -= 3 * MIN;
  two.Tab.linkChanged(false);
  assert.deepEqual(await awake(two.Tab, 1.5 * MIN), []);
  assert.deepEqual(await awake(two.Tab, 1 * MIN), [A]);

  // Back 60 minutes while no worker runs.
  const three = load({ globals: { Date: Clock } });
  three.Tab.linkChanged(true);
  await three.Tab.startSession(A);
  await three.Tab.startSession(B);
  await three.Tab.serverGone([B]);
  await sweep(three.Tab);
  await three.Tab.saved();
  ahead -= 60 * MIN;
  for (const list of Object.values(three.listeners)) list.length = 0;
  const { Tab } = start(three, { Date: Clock });
  await Tab.ready();
  Tab.linkChanged(true);
  assert.deepEqual(await awake(Tab, 1.5 * MIN), []);
  assert.deepEqual(await awake(Tab, 1 * MIN), [B]);
  assert.deepEqual(await awake(Tab, 26 * MIN), []);
  assert.deepEqual(await awake(Tab, 3 * MIN), [A]);
});

test("tabs the browser replaces in the middle of a release are closed and put back all the same", async () => {
  const { Tab, tabs, chrome, listeners, addTab } = load();
  addTab({ id: 1 });
  addTab({ id: 7, url: "https://user.test/" });
  addTab({ id: 8, url: "https://user.test/2" });
  await Tab.startSession(A);
  const t = await Tab.createOwnedTab(A, { url: "https://a.test/" });
  await Tab.adoptTab(A, 7);
  await Tab.adoptTab(A, 8);
  const replace = (added, removed) => {
    tabs.set(added, { ...tabs.get(removed), id: added });
    tabs.delete(removed);
    listeners.tabReplaced.forEach((fn) => fn(added, removed));
  };
  Tab.onGiveBack((tabId) => {
    if (tabId !== 7) return;
    replace(70, 7);
    replace(80, 8); // its turn has not come yet
  });
  const { query } = chrome.tabs;
  chrome.tabs.query = async (q) => {
    if (tabs.has(t.id)) replace(50, t.id);
    return query(q);
  };
  const out = await Tab.release(A, "finish_session");
  assert.deepEqual([...tabs.keys()].sort(), [1, 70, 80]);
  assert.deepEqual([tabs.get(70).groupId, tabs.get(80).groupId], [-1, -1]);
  assert.deepEqual([50, 70, 80].map(Tab.clientOwning), [null, null, null]);
  assert.deepEqual([plain(out.closed), plain(out.restored).sort()], [[50], [70, 80]]);
});

test("a tab that went to another site while no worker ran: its session expects the old one", async () => {
  const first = load();
  await first.Tab.startSession(A);
  const t = await first.Tab.createOwnedTab(A, { url: "https://a.test/x" });
  await first.Tab.saved();
  first.tabs.get(t.id).url = "https://elsewhere.test/";
  const { Tab } = restart(first);
  await Tab.ready();
  assert.equal(Tab.restoredPage(t.id), "https://a.test");
});

test("a tab the browser gives a new id stays with its session, also when that woke the worker", async () => {
  const first = load();
  first.addTab({ id: 1 });
  first.addTab({ id: 7, url: "https://user.test/" });
  await first.Tab.startSession(A);
  const t = await first.Tab.createOwnedTab(A, { url: "https://a.test/" });
  await first.Tab.adoptTab(A, 7);
  await first.Tab.saved();
  const replace = (env, added, removed) => {
    env.tabs.set(added, { ...env.tabs.get(removed), id: added });
    env.tabs.delete(removed);
    env.listeners.tabReplaced.forEach((fn) => fn(added, removed));
  };
  replace(first, 50, t.id);
  assert.deepEqual(plain(first.Tab.list(A).owned), [50]);
  assert.equal(first.Tab.clientOwning(t.id), null);
  assert.equal(first.Tab.expectedGroupId(A, 50), t.groupId);
  await first.Tab.saved();
  const env = restart(first);
  replace(env, 51, 50);
  replace(env, 70, 7);
  await env.Tab.ready();
  assert.deepEqual([plain(env.Tab.list(A).owned), plain(env.Tab.list(A).adopted)], [[51], [70]]);
  await env.Tab.release(A, "finish_session");
  assert.deepEqual([...env.tabs.keys()].sort(), [1, 70]);
  assert.equal(env.tabs.get(70).groupId, -1);
});

test("a release leaves open what the guard calls the user's page, and names it", async () => {
  for (const [client, reason] of [["ses_a", "finish_session"], ["ses_a", "idle"], ["mcp_1", "client_gone"]]) {
    const { Tab, tabs } = load();
    if (client === "ses_a") await Tab.startSession(client);
    const own = await Tab.createOwnedTab(client, {});
    const users = await Tab.createOwnedTab(client, {});
    Tab.configure({ usersPage: async (id) => id === users.id });
    const r = await Tab.release(client, reason);
    assert.deepEqual(plain([r.closed, r.users]), [[own.id], [users.id]], reason);
    assert.equal(tabs.get(users.id).groupId, -1);
  }
});

test("when the guard cannot tell, the tab stays open", async () => {
  const { Tab, tabs } = load();
  const t = await Tab.createOwnedTab("c1", {});
  Tab.configure({ usersPage: async () => { throw new Error("?"); } });
  await Tab.release("c1", "idle");
  assert.equal(tabs.has(t.id), true);
});

test("closeManagedTab never lets an agent close the user's: lent tabs, force or not, and pages they opened", async () => {
  const { Tab, tabs, addTab } = load();
  addTab({ id: 7 });
  await Tab.adoptTab("c1", 7);
  assert.deepEqual(plain(await Tab.closeManagedTab("c1", 7, { force: true })), { handled: true, restored: true });
  assert.equal(Tab.ownsTab("c1", 7), false);
  const [own, users, dragged] = [await Tab.createOwnedTab("c1", {}), await Tab.createOwnedTab("c1", {}), await Tab.createOwnedTab("c1", {})];
  Tab.configure({ usersPage: async (id) => id === users.id });
  tabs.get(dragged.id).groupId = -1;
  assert.deepEqual(plain(await Tab.closeManagedTab("c1", own.id, {})), { handled: false });
  for (const t of [users, dragged]) {
    assert.deepEqual(plain(await Tab.closeManagedTab("c1", t.id, { force: true })), { handled: true, users: true });
    assert.equal(Tab.ownsTab("c1", t.id), false);
    assert.equal(tabs.has(t.id), true);
  }
});

test("after a reload of the extension another page of the same site is not the one the session was on", async () => {
  const first = load();
  await first.Tab.startSession(A);
  const [same, other] = [await first.Tab.createOwnedTab(A, { url: "https://a.test/1" }), await first.Tab.createOwnedTab(A, { url: "https://a.test/2" })];
  await first.Tab.saved();
  first.tabs.get(other.id).url = "https://a.test/of-the-user";
  const { Tab } = reload(first);
  await Tab.ready();
  assert.equal(Tab.restoredPage(same.id), "https://a.test/1");
  assert.equal(Tab.restoredPage(other.id), "https://a.test", "only the site is known of what it was");
});

test("a tab taken over, or in which the user opened something for the session, is kept as that over a restart and a reload", async () => {
  for (const again of [restart, reload]) {
    const first = load();
    await first.Tab.startSession(A);
    const [own, over, opened] = await Promise.all([1, 2, 3].map((n) => first.Tab.createOwnedTab(A, { url: `https://a.test/${n}` })));
    first.Tab.mark(over.id, "takeover");
    first.Tab.mark(opened.id, "opened");
    await first.Tab.saved();
    const { Tab, tabs } = again(first);
    await Tab.ready();
    assert.deepEqual([Tab.markOf(own.id), Tab.markOf(over.id), Tab.markOf(opened.id)], [null, "takeover", "opened"]);
    const r = plain(await Tab.release(A, "finish_session"));
    assert.deepEqual([r.closed, r.users, r.takenOver], [[own.id], [opened.id], [over.id]]);
    assert.deepEqual([...tabs.keys()].sort(), [over.id, opened.id].sort());
  }
});
