// Emulation in Firefox (firefox/emulation-domain.js, firefox/emulation-page.js), what
// Firefox cannot do and how it says so, code on pages whose policy blocks it, and the
// cookies of container tabs. The tools run in the real service worker, over a small
// Firefox: windows, tabs, groups, requests and pages. tests/e2e does it in a real one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { event, plain, ready } from "./helpers/sw-harness.mjs";

const EXT = join(dirname(fileURLToPath(import.meta.url)), "..", "extension");
const settle = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const SITE = "https://crm.test/lead/7";

// A document: the functions a page has, with a browser that says OWN and is at [1, 2].
function newDocument({ geo = "granted", secure = true, agent = "OWN" } = {}) {
  const own = { calls: [], running: new Map(), ids: 0 };
  const context = vm.createContext({ own, geo, agent, isSecureContext: secure, reportError: (err) => own.calls.push(["error", String(err)]), Event, setTimeout });
  vm.runInContext(
    `var window = globalThis;
    window.wrappedJSObject = window;
    window.heard = [];
    window.dispatchEvent = (e) => (heard.push(e.type), true);
    window.Navigator = class Navigator { get userAgent() { this.isNavigator(); return agent; } get appVersion() { return "5.0 (Own)"; } get onLine() { return true; } isNavigator() {} };
    window.Geolocation = class Geolocation {
      getCurrentPosition(ok) { if (typeof ok !== "function") throw new TypeError("not a function"); own.calls.push(["get"]); ok({ coords: { latitude: 1, longitude: 2 } }); }
      watchPosition(ok) { const id = ++own.ids; own.running.set(id, ok); ok({ coords: { latitude: 1, longitude: 2 } }); return id; }
      clearWatch(id) { own.running.delete(id); }
    };
    for (const name of ["GeolocationPosition", "GeolocationCoordinates", "GeolocationPositionError"]) window[name] = class {};
    window.Permissions = class Permissions { async query({ name }) { return { state: name === "geolocation" ? geo : "prompt" }; } };
    window.navigator = new Navigator();
    navigator.geolocation = new Geolocation();
    navigator.permissions = new Permissions();`,
    context,
  );
  return { context, own, run: (js) => vm.runInContext(js, context) };
}

// Firefox with the user's window 1 (1200×800, 1 px of borders in a popup) and tab 1 in it,
// plus the tabs of `more`. Everything AutoDOM may not touch is recorded.
function makeFirefox({ tab = {}, more = [], biggest = 5000, unreachable = false, document: doc = {}, groups = [] } = {}) {
  const windows = new Map([[1, { id: 1, type: "normal", width: 1200, height: 800, state: "normal" }]]);
  const tabs = new Map();
  const groupsById = new Map(groups.map((g) => [g.id, { collapsed: false, ...g }]));
  const state = { focused: 1, order: [], resized: [], brought: [], ids: 50, documents: new Map(), docs: 0 };
  const chromeOf = (windowId) => (windows.get(windowId).type === "popup" ? [0, 1] : [0, 90]);
  const inWindow = (windowId) => [...tabs.values()].filter((t) => t.windowId === windowId).sort((a, b) => a.index - b.index);
  const add = (props) => {
    const t = { index: inWindow(props.windowId ?? 1).length, windowId: 1, active: false, pinned: false, groupId: -1, status: "complete", title: "", url: SITE, ...props };
    tabs.set(t.id, t);
    state.documents.set(t.id, [{ frameId: 0, documentId: `doc${++state.docs}`, ...newDocument(doc) }]);
    return t;
  };
  add({ id: 1, active: true, ...tab });
  more.forEach(add);

  const onRemoved = event();
  const windowGone = (windowId) => {
    if (inWindow(windowId).length) return;
    windows.delete(windowId);
    if (state.focused === windowId) state.focused = [...windows.keys()].at(-1) ?? null;
  };
  const takeOut = (t) => {
    const from = t.windowId;
    const wasActive = t.active;
    t.windowId = null;
    inWindow(from).forEach((other, i) => (other.index = i));
    if (wasActive && inWindow(from).length) inWindow(from)[0].active = true;
    for (const id of [...groupsById.keys()]) if (![...tabs.values()].some((x) => x !== t && x.groupId === id)) groupsById.delete(id);
    return from;
  };
  const putIn = (t, windowId, index) => {
    const others = inWindow(windowId);
    const at = index < 0 ? others.length : Math.min(index, others.length);
    others.splice(at, 0, t);
    t.windowId = windowId;
    others.forEach((other, i) => (other.index = i));
  };
  const get = (id) => {
    if (!tabs.has(id)) throw new Error(`Invalid tab ID: ${id}`);
    return tabs.get(id);
  };
  const win = (id) => {
    if (!windows.has(id)) throw new Error(`Invalid window ID: ${id}`);
    return windows.get(id);
  };

  // As Firefox tells it: a moment later.
  const focus = (id) => {
    state.focused = id;
    setTimeout(() => api.windows.onFocusChanged.fire(id), 2);
  };

  const api = {
    tabs: {
      onRemoved,
      getZoom: async () => 1,
      get: async (id) => {
        const t = get(id);
        const [w, h] = chromeOf(t.windowId);
        return { ...t, width: win(t.windowId).width - w, height: win(t.windowId).height - h };
      },
      query: async (q = {}) => Promise.all([...tabs.values()].filter((t) => (q.windowId == null || t.windowId === q.windowId) && (q.active == null || t.active === q.active) && (!q.currentWindow || t.windowId === state.focused)).map((t) => api.tabs.get(t.id))),
      create: async ({ windowId = 1, url, active }) => ({ ...add({ id: ++state.ids, windowId, url, active: Boolean(active) }) }),
      remove: async (id) => {
        const from = takeOut(get(id));
        tabs.delete(id);
        onRemoved.fire(id, {});
        windowGone(from);
      },
      update: async (id, props) => {
        if (props.active) {
          state.brought.push(id);
          inWindow(get(id).windowId).forEach((t) => (t.active = t.id === id));
        }
        Object.assign(get(id), props);
        return { ...get(id) };
      },
      move: async (id, { windowId, index }) => {
        const t = get(id);
        win(windowId ?? t.windowId);
        if (windowId != null && windowId !== t.windowId) {
          const from = takeOut(t);
          Object.assign(t, { active: false, pinned: false, groupId: -1 });
          putIn(t, windowId, index);
          windowGone(from);
        } else putIn(Object.assign(t, { windowId: null }), windowId, index);
      },
      // A new group is in the window used last unless told otherwise.
      group: async ({ tabIds, groupId = ++state.ids, createProperties }) => {
        for (const id of tabIds) {
          const t = get(id);
          if (!groupsById.has(groupId)) groupsById.set(groupId, { id: groupId, windowId: createProperties?.windowId ?? state.focused, title: "", color: "grey", collapsed: false });
          const known = groupsById.get(groupId);
          // As Firefox does: a tab that comes from another window is shown.
          if (known.windowId !== t.windowId) {
            await api.tabs.move(id, { windowId: known.windowId, index: -1 });
            await api.tabs.update(id, { active: true });
          }
          t.groupId = groupId;
        }
        return groupId;
      },
      ungroup: async (ids) => [ids].flat().forEach((id) => (get(id).groupId = -1)),
    },
    tabGroups: {
      onRemoved: event(),
      get: async (id) => {
        if (!groupsById.has(id)) throw new Error("No group");
        return { ...groupsById.get(id) };
      },
      update: async (id, props) => Object.assign(groupsById.get(id), props),
    },
    windows: {
      onCreated: event(),
      onFocusChanged: event(),
      get: async (id) => ({ ...win(id), focused: state.focused === id }),
      getAll: async ({ windowTypes } = {}) => [...windows.values()].filter((w) => !windowTypes || windowTypes.includes(w.type)).map((w) => ({ ...w })),
      getLastFocused: async () => ({ ...win(state.focused), focused: !state.otherApp }),
      // It takes the focus whatever is asked.
      create: async ({ tabId, type, width = 1000, height = 700 }) => {
        const id = ++state.ids;
        const t = get(tabId);
        const from = takeOut(t);
        windows.set(id, { id, type, width, height, state: "normal" });
        api.windows.onCreated.fire({ ...windows.get(id) });
        Object.assign(t, { windowId: id, index: 0, active: true, pinned: false, groupId: -1 });
        windowGone(from);
        focus(id);
        return { ...windows.get(id), tabs: [{ ...t }] };
      },
      update: async (id, { focused, width, height }) => {
        const w = win(id);
        if (width != null) state.resized.push(id);
        if (width != null) w.width = Math.min(biggest, width);
        if (height != null) w.height = Math.min(biggest, height);
        if (focused) {
          state.tookFocus = Boolean(state.otherApp);
          focus(id);
        }
        return { ...w };
      },
    },
  };

  // ── pages ──
  async function executeScript({ target: { tabId, documentIds, frameIds, allFrames }, func, args = [], files, world }) {
    const t = get(tabId);
    if (unreachable) throw new Error("Missing host permission for the tab");
    if (state.stuck?.has(tabId)) return new Promise(() => {});
    if (state.slowScripts) await settle(state.slowScripts);
    const docs = state.documents.get(tabId).filter((d) => (documentIds ? documentIds.includes(d.documentId) : allFrames || (frameIds ?? [0]).includes(d.frameId)));
    if (!docs.length) throw new Error("Invalid documentId");
    const [w, h] = chromeOf(t.windowId);
    const results = [];
    for (const d of docs) {
      const shown = { width: win(t.windowId).width, height: win(t.windowId).height };
      const inner = { innerWidth: shown.width - w, innerHeight: shown.height - h };
      // A page has its new size a moment after its window.
      const late = state.late && func?.name === "_innerSize" && d.context.innerWidth && d.context.innerWidth !== inner.innerWidth;
      const resize = [];
      Object.assign(d.context, { addEventListener: (_, fn) => resize.push(fn), removeEventListener() {}, clearTimeout }, !late && inner);
      if (late) setTimeout(() => (Object.assign(d.context, inner), resize.forEach((fn) => fn())), state.late);
      if (files) for (const file of files) assert.equal(world, "MAIN"), vm.runInContext(readFileSync(join(EXT, file), "utf8"), d.context);
      const result = func && (await vm.runInContext(`(${func})`, d.context)(...structuredClone(args)));
      results.push({ frameId: d.frameId, documentId: d.documentId, result });
    }
    return results;
  }

  // ── requests ──
  const names = ["onBeforeRequest", "onBeforeSendHeaders", "onSendHeaders", "onHeadersReceived", "onErrorOccurred"];
  const listeners = Object.fromEntries(names.map((name) => [name, []]));
  const filters = new Map();
  const webRequest = {
    onCompleted: event(),
    filterResponseData: (id) => {
      const filter = { written: [], write: (part) => filter.written.push([performance.now(), part.byteLength]), close: () => filter.closed?.() };
      filters.set(id, filter);
      return filter;
    },
  };
  for (const name of names) {
    webRequest[name] = {
      addListener: (fn, filter, extra) => listeners[name].push({ fn, filter: plain(filter ?? {}), extra: plain(extra ?? []) }),
      removeListener: (fn) => listeners[name].splice(listeners[name].findIndex((l) => l.fn === fn), 1),
    };
  }
  const ask = async (name, details) => {
    const replies = [];
    for (const { fn, filter, extra } of [...listeners[name]]) {
      if (filter.tabId == null || filter.tabId !== details.tabId) continue; // the others are not this file's
      assert.ok(name === "onSendHeaders" || extra.includes("blocking"));
      replies.push(await fn(details));
    }
    return Object.assign({}, ...replies);
  };
  let requests = 0;
  // One request of a tab: { cancelled } or { agent, ms, parts, bytes }, as the site and the page see it.
  async function request(tabId, { url = "https://crm.test/api", type = "xmlhttprequest", status = 200, size = 100, mime = "application/json", begins } = {}) {
    const requestId = String(++requests);
    const frameId = 0;
    const started = performance.now();
    if ((await ask("onBeforeRequest", { tabId, requestId, url, type, frameId })).cancel) return { cancelled: true };
    const requestHeaders = [{ name: "User-Agent", value: "OWN" }, { name: "Accept", value: "*/*" }];
    const sent = (await ask("onBeforeSendHeaders", { tabId, requestId, url, type, frameId, requestHeaders })).requestHeaders ?? requestHeaders;
    await ask("onSendHeaders", { tabId, requestId, url, type, frameId, requestHeaders: sent });
    await ask("onHeadersReceived", { tabId, requestId, url, type, frameId, statusCode: status, responseHeaders: [{ name: "content-type", value: mime }] });
    const out = { agents: plain(sent).filter((h) => h.name.toLowerCase() === "user-agent").map((h) => h.value), ms: performance.now() - started };
    const filter = filters.get(requestId);
    const done = filter && new Promise((resolve) => (filter.closed = resolve));
    if (filter) {
      filter.onstart?.();
      filter.ondata({ data: new ArrayBuffer(size) });
      filter.onstop();
    }
    await begins?.(filter, out.agents[0]);
    await done;
    return { ...out, all: performance.now() - started, parts: filter?.written.map(([, n]) => n), filtered: Boolean(filter) };
  }

  const webNavigation = { onCommitted: event(), onDOMContentLoaded: event(), onCompleted: event(), onBeforeNavigate: event(), getFrame: async () => null };
  // The tab goes to a new document, whose first script notes what it sees.
  async function open(tabId, { document: more = {}, url = SITE, mime = "text/html", ...rest } = {}) {
    let fresh;
    const answer = await request(tabId, {
      url, type: "main_frame", mime, ...rest,
      // As Firefox does: the document says what its request said.
      begins: async (filter, sent) => {
        fresh = { frameId: 0, documentId: `doc${++state.docs}`, ...newDocument({ ...doc, ...more, agent: sent }) };
        await settle(state.beginsAfter ?? 0);
        state.documents.set(tabId, [fresh]);
        webNavigation.onCommitted.fire({ tabId, frameId: 0, documentId: fresh.documentId, url });
        if (state.whenBegun) await state.whenBegun(fresh);
        if (filter && !filter.written.length) await new Promise((resolve) => (filter.written.push = (item) => (resolve(), Array.prototype.push.call(filter.written, item))));
        fresh.first = fresh.run("navigator.userAgent");
        fresh.place = await readPlace(fresh);
      },
    });
    return { ...answer, ...fresh };
  }

  return {
    api, focus, executeScript, webRequest, webNavigation, state, windows, tabs, groups: groupsById, listeners, request, open, add,
    page: (tabId = 1) => state.documents.get(tabId)[0],
    // What a script of the page finds out about where it is.
    where: (tabId = 1) => readPlace(state.documents.get(tabId)[0]),
    own: () => listeners.onBeforeRequest.filter((l) => l.filter.tabId != null).length,
  };
}
const readPlace = async (doc) =>
  plain(await doc.run(`new Promise((done) => navigator.geolocation.getCurrentPosition((p) => done([p.coords.latitude, p.coords.longitude]), (e) => done("error " + e.code)))`));

const PAGE_FUNCTIONS = ["_emulateInPage", "_innerSize"];

// The worker over that Firefox. The client has tab 1, adopted unless `owned`.
async function firefox({ owned = true, local, scripts, cookies, session = {}, prepare, globals, ...options } = {}) {
  const fx = makeFirefox(options);
  prepare?.(fx);
  const sw = await ready({
    gecko: true,
    local,
    scripts,
    globals: { performance, ...globals },
    navigator: { userAgent: "OWN" },
    setup: (chrome) => {
      const before = chrome.scripting.executeScript;
      Object.assign(chrome.tabs, fx.api.tabs);
      chrome.tabGroups = fx.api.tabGroups;
      chrome.windows = fx.api.windows;
      chrome.webRequest = fx.webRequest;
      chrome.webNavigation = fx.webNavigation;
      chrome.storage.session = {
        get: async (key) => (typeof key === "string" && key in session ? { [key]: structuredClone(session[key]) } : {}),
        set: async (values) => void Object.assign(session, structuredClone(plain(values))),
        remove: async () => {},
      };
      chrome.scripting.executeScript = (spec) => (PAGE_FUNCTIONS.includes(spec.func?.name) || spec.files?.[0] === "firefox/emulation-page.js" ? fx.executeScript(spec) : before(spec));
      if (cookies) chrome.cookies = cookies;
    },
  });
  if (owned) sw.run("AutoDOMTabGroup.isOwnedByAnyClient = (id) => id === 1");
  const call = async (tool, params) => {
    const { result } = await sw.tool(tool, params);
    const { step, ...rest } = plain(result);
    return rest;
  };
  return { ...fx, sw, call, session };
}
const NOT = "is not possible in Firefox: ";
const OWN_TAB = "AutoDOMTabGroup.closeManagedTab = async () => ({ handled: false })"; // one the client opened, so close_tab closes it

// ─── User agent ──────────────────────────────────────────────

test("userAgent: header and navigator, in the page that is open and before the first script of the next", async () => {
  const fx = await firefox({ more: [{ id: 2 }] });
  assert.deepEqual((await fx.call("emulate", { userAgent: "Mozilla/9.0 (Fake)" })).applied, ["userAgent"]);
  assert.equal(fx.page().run("navigator.userAgent"), "Mozilla/9.0 (Fake)");
  assert.equal(fx.page().run("navigator.appVersion"), "9.0 (Fake)");
  assert.deepEqual((await fx.request(1)).agents, ["Mozilla/9.0 (Fake)"], "one header, not two");
  const next = await fx.open(1);
  assert.deepEqual([next.first, next.agents], ["Mozilla/9.0 (Fake)", ["Mozilla/9.0 (Fake)"]]);
  // Another tab: nothing.
  assert.deepEqual((await fx.request(2)).agents, ["OWN"]);
  assert.equal(fx.page(2).run("navigator.userAgent"), "OWN");
  assert.equal(fx.page(1).run("typeof __autodomEmulationLink"), "undefined", "nothing the page could call");
});

test("reset ends it: header, open page, next page, and one that comes back from the history", async () => {
  const fx = await firefox();
  await fx.call("emulate", { userAgent: "Fake/1" });
  const old = await fx.open(1);
  await fx.open(1);
  assert.deepEqual(await fx.call("emulate", { reset: true }), { success: true, reset: true });
  assert.equal(fx.own(), 0, "no listener is left");
  assert.equal(fx.page().run("navigator.userAgent"), "OWN");
  assert.deepEqual((await fx.request(1)).agents, ["OWN"]);
  assert.equal((await fx.open(1)).first, "OWN");
  assert.equal(old.run("navigator.userAgent"), "Fake/1");
  fx.state.documents.set(1, [old]);
  fx.webNavigation.onCommitted.fire({ tabId: 1, frameId: 0, documentId: old.documentId, url: SITE });
  await settle();
  assert.equal(old.run("navigator.userAgent"), "OWN");
});

test("a page the add-on cannot reach: an error, and nothing stays set", async () => {
  const fx = await firefox({ unreachable: true });
  assert.match((await fx.call("emulate", { userAgent: "Fake/1" })).error, /the page cannot be reached/);
  assert.equal(fx.own(), 0);
});

test("a document that never begins is not held for ever", async () => {
  const fx = await firefox();
  await fx.call("emulate", { userAgent: "Fake/1" });
  const download = await fx.request(1, { type: "main_frame", mime: "text/html" }); // nothing is committed
  assert.ok(download.all >= 900 && download.all < 3000, `${download.all} ms`);
  assert.equal((await fx.request(1, { type: "main_frame", mime: "text/csv" })).filtered, false, "no script can run in it");
  assert.equal((await fx.request(1, { type: "main_frame", status: 302 })).filtered, false, "its answer is still to come");
});

// ─── Network ─────────────────────────────────────────────────

test("offline: requests are cancelled and the page is told, until reset", async () => {
  const fx = await firefox({ more: [{ id: 2 }] });
  assert.deepEqual((await fx.call("emulate", { network: "offline" })).applied, ["network"]);
  assert.deepEqual(await fx.request(1), { cancelled: true });
  assert.equal((await fx.request(2)).cancelled, undefined);
  assert.equal((await fx.request(1, { url: "https://crm.test/__autodom_dialog__?1" })).cancelled, undefined, "dialogs.js answers that one");
  assert.deepEqual(await fx.request(1, { url: "https://crm.test/a?x=/__autodom_dialog__?1" }), { cancelled: true }, "only its path counts");
  assert.deepEqual([fx.page().run("navigator.onLine"), plain(fx.page().run("heard"))], [false, ["offline"]]);
  await fx.call("emulate", { reset: true });
  assert.equal((await fx.request(1)).cancelled, undefined);
  assert.deepEqual([fx.page().run("navigator.onLine"), plain(fx.page().run("heard"))], [true, ["offline", "online"]]);
});

test("offline: a page that did not load is an error, not the page before", async () => {
  const fx = await firefox();
  await fx.call("emulate", { network: "offline" });
  const { leavePage } = fx.sw.ctx.AutoDOMBrowser;
  const go = (type) => leavePage("navigate", 1, async () => (await fx.request(1, { type }), { success: true, url: SITE }));
  assert.deepEqual(plain(await go("main_frame")), { error: "navigate: the tab is offline (emulate network), so the page did not load. The one before is still shown." });
  assert.equal((await go("image")).success, true);
  await fx.call("emulate", { reset: true });
  assert.equal((await go("main_frame")).success, true);
});

test("offline: navigate that does not wait for the page is an error too", async () => {
  const fx = await firefox();
  await fx.call("emulate", { network: "offline" });
  const { leavePage } = fx.sw.ctx.AutoDOMFirefoxEmulation;
  // The browser asks for the page a moment after the call has returned.
  const reply = await leavePage("navigate", 1, async () => (setTimeout(() => fx.request(1, { type: "main_frame" }), 30), { success: true }));
  assert.match(reply.error, /^navigate: the tab is offline/);
  assert.equal((await leavePage("navigate", 1, async () => ({ success: true }))).success, true, "about:blank needs no network");
});

test("a page lost earlier, or by itself, never makes closing a tab a failure", async () => {
  const fx = await withGroup();
  await fx.call("emulate", { network: "offline" });
  await fx.request(1, { type: "main_frame" });
  const { leavePage } = fx.sw.ctx.AutoDOMBrowser;
  for (const what of ["close_tab", "finish_session"]) {
    const reply = await leavePage(what, 1, async () => void (await fx.request(1, { type: "main_frame" })));
    assert.equal(reply, undefined, what);
  }
  assert.equal((await leavePage("navigate", 1, async () => ({ success: true }))).success, true, "the earlier one does not count");
  fx.sw.run(OWN_TAB);
  assert.deepEqual(await fx.call("close_tab", { tabId: 1 }), { success: true, closedTabId: 1 });
  assert.equal(fx.tabs.has(1), false);
});

test("latency: an answer takes at least that long", async () => {
  const fx = await firefox();
  await fx.call("emulate", { network: { latencyMs: 150 } });
  const { ms, filtered } = await fx.request(1);
  assert.ok(ms >= 145 && ms < 600, `${ms} ms`);
  assert.equal(filtered, false, "the content is not touched");
});

test("with a long latency too, a page has its values before its first script", async () => {
  const fx = await firefox();
  await fx.call("set_geolocation", { latitude: 12.5, longitude: 77.5 });
  await fx.call("emulate", { userAgent: "Fake/1", network: { latencyMs: 1300 } });
  fx.state.slowScripts = 50;
  const next = await fx.open(1);
  fx.state.slowScripts = 0;
  assert.ok(next.ms >= 1290);
  assert.deepEqual([next.first, next.place], ["Fake/1", [12.5, 77.5]]);
});

test("a page too busy for the add-on is held for as long as it takes", async () => {
  const fx = await firefox();
  await fx.call("set_geolocation", { latitude: 12.5, longitude: 77.5 });
  fx.state.slowScripts = 2100; // each of them longer than a call into a page may take elsewhere
  const next = await fx.open(1);
  fx.state.slowScripts = 0;
  assert.deepEqual(next.place, [12.5, 77.5]);
  assert.equal((await fx.call("get_page_info", {})).note, undefined);
});

test("a page that begins long after its content has come has its values too", async () => {
  const fx = await firefox();
  await fx.call("set_geolocation", { latitude: 12.5, longitude: 77.5 });
  fx.tabs.get(1).status = "loading";
  fx.state.beginsAfter = 2500;
  assert.deepEqual((await fx.open(1)).place, [12.5, 77.5]);
});

test("content let go before the page had its values: they are set all the same, and the next reply says so", async () => {
  const fx = await firefox();
  await fx.call("set_geolocation", { latitude: 12.5, longitude: 77.5 });
  fx.state.beginsAfter = 1500; // the tab does not say that it is loading
  await fx.open(1);
  await settle(20);
  assert.deepEqual(await fx.where(), [12.5, 77.5]);
  const { note } = await fx.call("get_page_info", {});
  assert.match(note, /may have read the real location/);
  assert.equal((await fx.call("get_page_info", {})).note, undefined, "once");
});

test("a held page that goes away lets its content go: replaced, closed, or its request given up", async () => {
  for (const end of ["replaced", "closed", "given up"]) {
    const fx = await firefox({ more: [{ id: 2 }] });
    await fx.call("set_geolocation", { latitude: 12.5, longitude: 77.5 });
    let filter;
    const { filterResponseData } = fx.webRequest;
    fx.sw.chrome.webRequest.filterResponseData = (id) => (filter ??= filterResponseData(id));
    fx.state.stuck = new Set();
    const begun = new Promise((resolve) => (fx.state.whenBegun = async () => (resolve(), new Promise(() => {}))));
    fx.state.stuck.add(1);
    fx.open(1);
    await begun;
    await settle(20);
    assert.equal(filter.written.length, 0, "held");
    if (end === "replaced") fx.webNavigation.onCommitted.fire({ tabId: 1, frameId: 0, documentId: "another", url: SITE });
    if (end === "closed") await fx.api.tabs.remove(1);
    if (end === "given up") filter.onerror();
    await settle(20);
    assert.equal(filter.written.length, 1, end);
  }
});

test("a page that never begins, because the tab goes somewhere else first, is not held either", async () => {
  const fx = await firefox();
  await fx.call("set_geolocation", { latitude: 12.5, longitude: 77.5 });
  fx.tabs.get(1).status = "loading";
  const first = fx.request(1, { type: "main_frame", mime: "text/html" });
  await settle(20);
  assert.deepEqual((await fx.open(1)).place, [12.5, 77.5]);
  assert.ok((await first).all < 900);
});

test("a page that begins just as its tab is given back is the user's own", async () => {
  const cases = { "before it begins": 0, "between two calls into it": 60 };
  for (const [name, after] of Object.entries(cases)) {
    const fx = await firefox({ owned: false, more: [{ id: 2 }] });
    await fx.call("emulate", { userAgent: "Fake/1" });
    await fx.call("set_geolocation", { latitude: 12.5, longitude: 77.5 });
    fx.state.slowScripts = 40;
    let ended;
    fx.state.beginsAfter = after ? 0 : 30;
    const opening = fx.open(1);
    await settle(after || 5);
    ended = fx.call("finish_session", {});
    await Promise.all([opening, ended]);
    await settle(300);
    fx.state.slowScripts = 0;
    assert.equal(fx.page().run("navigator.userAgent"), "OWN", name);
    assert.deepEqual(await fx.where(), [1, 2], name);
  }
});

test("a page whose values take long to arrive is held until it has them", async () => {
  const fx = await firefox();
  await fx.call("set_geolocation", { latitude: 12.5, longitude: 77.5 });
  fx.state.slowScripts = 700; // two of them, more than the hold for a document that never begins
  const next = await fx.open(1);
  fx.state.slowScripts = 0;
  assert.equal(next.agents[0], "OWN");
  assert.deepEqual(next.place, [12.5, 77.5]);
});

test("download speed: shared by the tab's requests, and nothing is lost", async () => {
  const fx = await firefox();
  await fx.call("emulate", { network: { downloadKbps: 400 } }); // 50,000 bytes/s
  const [a, b] = await Promise.all([fx.request(1, { size: 6000 }), fx.request(1, { size: 6000 })]);
  assert.ok(Math.max(a.all, b.all) >= 225, `${a.all} and ${b.all} ms for 12,000 bytes`);
  for (const { parts } of [a, b]) assert.equal(parts.reduce((x, y) => x + y), 6000);
});

// ─── Location ────────────────────────────────────────────────

test("set_geolocation: the page reads it, also after a navigation, until clear", async () => {
  const fx = await firefox();
  const { note, ...result } = await fx.call("set_geolocation", { latitude: 12.5, longitude: 77.5 });
  assert.deepEqual(result, { success: true, latitude: 12.5, longitude: 77.5, accuracy: 1 });
  assert.deepEqual(await fx.where(), [12.5, 77.5]);
  await fx.open(1);
  assert.deepEqual(await fx.where(), [12.5, 77.5]);
  assert.equal(fx.page().own.calls.length, 0, "the browser itself was never asked");
  // emulate {reset} leaves it, as in Chromium.
  await fx.call("emulate", { reset: true });
  assert.deepEqual(await fx.where(), [12.5, 77.5]);
  assert.equal((await fx.call("set_geolocation", { clear: true })).success, true);
  assert.deepEqual(await fx.where(), [1, 2]);
});

test("where the user or the site forbids location, it stays forbidden", async () => {
  for (const document of [{ geo: "denied" }, { secure: false }]) {
    const fx = await firefox({ document });
    await fx.call("set_geolocation", { latitude: 12.5, longitude: 77.5 });
    assert.equal(await fx.where(), "error 1", JSON.stringify(document));
  }
});

test("a running watch follows the place, and ends when the page ends it", async () => {
  const fx = await firefox();
  await fx.call("set_geolocation", { latitude: 10, longitude: 20 });
  const page = fx.page();
  page.run("window.seen = []; window.id = navigator.geolocation.watchPosition((p) => seen.push(p.coords.latitude))");
  await settle();
  await fx.call("set_geolocation", { latitude: 11, longitude: 20 });
  await settle();
  await fx.call("set_geolocation", { clear: true });
  assert.equal(page.own.running.size, 1, "the browser goes on with it");
  await fx.call("set_geolocation", { latitude: 12, longitude: 20 });
  await settle();
  assert.equal(page.own.running.size, 0);
  assert.deepEqual(plain(page.run("seen")), [10, 11, 1, 12]);
  page.run("navigator.geolocation.clearWatch(id)");
  await fx.call("set_geolocation", { latitude: 13, longitude: 20 });
  await settle();
  assert.equal(page.run("seen.length"), 4);
});

// ─── The size of the page ────────────────────────────────────

const size = (fx, tabId = 1) => {
  const { width, height } = fx.windows.get(fx.tabs.get(tabId).windowId);
  return [width, height - 1]; // what makeFirefox takes for the borders of a popup
};
const userWindow = (fx) => [fx.windows.get(1).width, fx.windows.get(1).height, fx.state.resized.includes(1)];
const GROUP = 40;
const inGroup = (more = {}) => ({ tab: { active: false, index: 1, groupId: GROUP }, more: [{ id: 2, index: 0, active: true }, ...(more.tabs ?? [])], groups: [{ id: GROUP, windowId: 1, title: "AutoDOM", color: "blue" }] });
const withGroup = (options) => firefox({ ...inGroup(options), ...options });

for (const [tool, params] of [["set_viewport", { width: 375, height: 667 }], ["emulate", { viewport: { width: 375, height: 667 } }]]) {
  test(`${tool}: exactly that size, in a window of its own; the user's keeps its size and the focus`, async () => {
    const fx = await withGroup();
    const result = await fx.call(tool, params);
    assert.equal(result.success, true, JSON.stringify(result));
    assert.deepEqual(size(fx), [375, 667]);
    assert.equal(fx.windows.get(fx.tabs.get(1).windowId).type, "popup");
    assert.deepEqual(userWindow(fx), [1200, 800, false]);
    assert.equal(fx.state.focused, 1);
    assert.equal(fx.tabs.get(2).active, true);
    // Again: the same window, another size.
    const { windowId } = fx.tabs.get(1);
    await fx.call("set_viewport", { width: 800, height: 600 });
    assert.deepEqual([fx.tabs.get(1).windowId, ...size(fx)], [windowId, 800, 600]);

    assert.deepEqual(await fx.call("emulate", { reset: true }), { success: true, reset: true });
    const tab = fx.tabs.get(1);
    assert.deepEqual(fx.page().run("[innerWidth, innerHeight]").join("×"), "1200×710", "a hidden page keeps the size it came with");
    assert.deepEqual([tab.windowId, tab.active, fx.groups.get(tab.groupId)?.title], [1, false, "AutoDOM"]);
    assert.deepEqual([fx.windows.size, fx.state.focused, fx.tabs.get(2).active], [1, 1, true]);
    assert.deepEqual(fx.state.brought, [], "nothing came to the front");
  });
}

test("the page gets its new size later than its window", async () => {
  for (const late of [50, 600]) {
    const fx = await withGroup();
    // As in Firefox: what the page takes for its window's size is old too.
    Object.assign(fx.page().context, { outerWidth: 1200, outerHeight: 800 });
    Object.assign(fx.page().context, { innerWidth: 1200, innerHeight: 710 });
    fx.state.late = late;
    assert.equal((await fx.call("set_viewport", { width: 375, height: 667 })).success, true);
    assert.deepEqual(size(fx), [375, 667]);
    assert.ok(fx.state.resized.length <= 2, "no size in between that is wrong");
  }
});

test("a size Firefox cannot make: an error, and the tab is back where it was", async () => {
  const fx = await withGroup({ biggest: 900 });
  assert.match((await fx.call("set_viewport", { width: 2000, height: 600 })).error, /^Set viewport failed: Firefox made the page 900×600 instead of 2000×600/);
  assert.deepEqual([fx.tabs.get(1).windowId, fx.windows.size, fx.state.focused], [1, 1, 1]);
  // With a size set before, that one stays.
  await fx.call("set_viewport", { width: 400, height: 500 });
  assert.match((await fx.call("set_viewport", { width: 2000, height: 600 })).error, /instead of 2000×600/);
  assert.deepEqual(size(fx), [400, 500]);
});

test("the only tab of the user's window: the window stays", async () => {
  const fx = await firefox();
  await fx.call("set_viewport", { width: 400, height: 500 });
  assert.deepEqual([size(fx), fx.windows.has(1), fx.windows.size], [[400, 500], true, 2]);
  await fx.call("emulate", { reset: true });
  assert.deepEqual([...fx.tabs.keys()], [1], "the blank tab that kept it open is gone");
  assert.equal(fx.tabs.get(1).windowId, 1);
});

test("a private tab goes back to its own window, not to the session's group in a normal one", async () => {
  const win = { type: "normal", width: 1200, height: 800, state: "normal", incognito: true };
  const fx = await firefox({
    tab: { active: false, index: 1, windowId: 5, incognito: true },
    more: [{ id: 2, active: true, groupId: GROUP }, { id: 3, index: 0, windowId: 5, incognito: true, active: true }],
    groups: [{ id: GROUP, windowId: 1, title: "AutoDOM", color: "blue" }],
    prepare: ({ windows }) => windows.set(5, { id: 5, ...win }),
  });
  fx.sw.run(`AutoDOMTabGroup.groupFor = () => ${GROUP}; AutoDOMTabGroup.regroupTab = async () => {}`); // Firefox refuses that
  await fx.call("set_viewport", { width: 400, height: 500 });
  assert.deepEqual(size(fx), [400, 500]);
  assert.equal((await fx.call("emulate", { reset: true })).success, true);
  assert.equal(fx.tabs.get(1).windowId, 5);
});

test("two tabs at once: the focus goes back to the user's window, not to the other tab's", async () => {
  const fx = await withGroup({ tabs: [{ id: 3, index: 2 }] });
  await fx.sw.tool("set_viewport", { width: 300, height: 300 }); // the domain is ready
  await fx.call("emulate", { reset: true });
  const cdp = fx.sw.ctx.AutoDOMBrowser.cdp;
  for (const tabId of [1, 3]) await cdp.attach({ tabId }).catch(() => {});
  const metrics = (width) => ({ width, height: 300, deviceScaleFactor: 0, mobile: false });
  await Promise.all([cdp.sendCommand({ tabId: 1 }, "Emulation.setDeviceMetricsOverride", metrics(310)), cdp.sendCommand({ tabId: 3 }, "Emulation.setDeviceMetricsOverride", metrics(320))]);
  assert.equal(fx.state.focused, 1);
  assert.deepEqual([size(fx, 1)[0], size(fx, 3)[0]], [310, 320]);
});

test("a popup of the site that AutoDOM works in is resized itself; one of the user's is not", async () => {
  for (const owned of [true, false]) {
    const fx = await firefox({ owned, more: [{ id: 2, active: true }] });
    fx.windows.set(9, { id: 9, type: "popup", width: 320, height: 241, state: "normal" });
    Object.assign(fx.tabs.get(1), { windowId: 9, index: 0, active: true, groupId: -1 });
    const result = await fx.call("set_viewport", { width: 500, height: 400 });
    if (owned) {
      assert.deepEqual([fx.tabs.get(1).windowId, ...size(fx)], [9, 500, 400]);
      await fx.call("emulate", { reset: true });
      assert.deepEqual(size(fx), [320, 240]);
    } else {
      assert.match(result.error, /AutoDOM does not resize the user's windows/);
      assert.deepEqual(size(fx), [320, 240]);
    }
  }
});

test("an adopted tab is given back to its window and place, pinned as before, without the emulation", async () => {
  const fx = await firefox({ owned: false, tab: { pinned: true, active: false, index: 0 }, more: [{ id: 2, index: 1, active: true }] });
  await fx.call("emulate", { userAgent: "Fake/1", viewport: { width: 400, height: 500 } });
  assert.deepEqual([size(fx), fx.page().run("navigator.userAgent")], [[400, 500], "Fake/1"]);
  await fx.call("finish_session", {});
  const tab = fx.tabs.get(1);
  assert.deepEqual([tab.windowId, tab.index, tab.pinned, tab.active], [1, 0, true, false]);
  assert.deepEqual([fx.page().run("navigator.userAgent"), fx.own(), fx.windows.size], ["OWN", 0, 1]);
});

test("closing the tab closes its window, and leaves no blank tab in it", async () => {
  const fx = await withGroup();
  await fx.call("set_viewport", { width: 400, height: 500 });
  assert.equal(fx.windows.size, 2);
  fx.sw.run(OWN_TAB);
  await fx.call("close_tab", { tabId: 1 });
  assert.deepEqual([[...fx.tabs.keys()], [...fx.windows.keys()]], [[2], [1]]);
});

// The client's own tabs, in place of the one it was lent.
async function ownTabs(fx, ids) {
  await fx.call("finish_session", {});
  for (const id of ids) fx.sw.run(`AutoDOMTabGroup.claim("codex", ${id}, "owned")`);
  fx.sw.run("delete AutoDOMTabGroup.isOwnedByAnyClient");
}

for (const [mine, sized] of [[[1], [1]], [[1, 2], [1]], [[1, 2], [1, 2]], [[1, 2], [2]], [[1, 2], []]]) {
  test(`finish_session never closes the browser's last window: tabs ${mine} of AutoDOM's in it, with a size: ${sized.join() || "none"}`, async () => {
    const fx = await firefox({ owned: false, more: mine.length > 1 ? [{ id: 2, active: false }] : [] });
    await ownTabs(fx, mine);
    for (const tabId of sized) {
      await fx.call("pin_tab", { tabId });
      assert.equal((await fx.call("set_viewport", { width: 400, height: 500 })).success, true);
    }
    const { closed } = await fx.call("finish_session", {});
    assert.deepEqual(closed.sort(), mine);
    assert.deepEqual([...fx.windows.keys()], [1], "the user's window is still there");
    assert.deepEqual([...fx.tabs.values()].map((t) => t.url), ["about:blank"]);
  });
}

test("a last tab that would not close at the end keeps its window, without a blank one beside it", async () => {
  const fx = await firefox({ owned: false });
  await ownTabs(fx, [1]);
  await fx.call("pin_tab", { tabId: 1 });
  await fx.call("set_viewport", { width: 400, height: 500 });
  fx.sw.ctx.chrome.tabs.remove = ((remove) => async (id) => (id === 1 ? new Promise(() => {}) : remove(id)))(fx.sw.ctx.chrome.tabs.remove);
  const { leavePage } = fx.sw.ctx.AutoDOMFirefoxDialogs;
  fx.sw.ctx.AutoDOMFirefoxDialogs.leavePage = async (what, tabId, leave) => (tabId === 1 ? { error: "asks" } : leavePage(what, tabId, leave));
  assert.match((await fx.call("finish_session", {})).error, /still open/);
  await settle(50);
  assert.deepEqual([[...fx.tabs.keys()], [...fx.windows.keys()]], [[1], [1]]);
});

test("a window that cannot be kept keeps its last tab", async () => {
  const fx = await firefox({ owned: false });
  await ownTabs(fx, [1]);
  await fx.call("pin_tab", { tabId: 1 });
  await fx.call("set_viewport", { width: 400, height: 500 });
  const { create } = fx.api.tabs;
  fx.sw.ctx.chrome.tabs.create = async () => { throw new Error("no"); };
  const { closed, error } = await fx.call("finish_session", {});
  fx.sw.ctx.chrome.tabs.create = create;
  assert.deepEqual([closed, fx.tabs.has(1), fx.windows.size], [[], true, 1]);
  assert.match(error, /still open/);
});

test("a sized tab that the user moved into their window is theirs: told, and not closed", async () => {
  for (const back of [false, true]) {
    const fx = await firefox({ owned: false, more: [{ id: 2, active: true }] });
    await ownTabs(fx, [1]);
    await fx.call("pin_tab", { tabId: 1 });
    await fx.call("set_viewport", { width: 400, height: 500 });
    // By AutoDOM it stays AutoDOM's, by the user it is theirs.
    if (back) await fx.call("emulate", { reset: true });
    else await fx.api.tabs.move(1, { windowId: 1, index: -1 });
    const { closed } = await fx.call("finish_session", {});
    assert.deepEqual([closed, fx.tabs.has(1), [...fx.windows.keys()]], [back ? [1] : [], !back, [1]]);
  }
});

test("the way back is kept while Firefox suspends the background page", async () => {
  const fx = await withGroup();
  await fx.call("emulate", { viewport: { width: 400, height: 500 } });
  const [[tabId, { viewport }]] = fx.session.__autodom_firefox_emulation;
  assert.deepEqual([tabId, viewport.windowId, viewport.home.windowId], [1, fx.tabs.get(1).windowId, 1]);

  // The next start of the background page, with the tab still in that window.
  const again = await firefox({
    more: [{ id: 2 }],
    session: { __autodom_firefox_emulation: [[1, { userAgent: "Fake/1", viewport: { windowId: 9, width: 400, height: 500, home: { windowId: 1, index: 0, pinned: false, groupId: -1 } } }], [77, {}]], "autodom.tabSize": [[1, { clientId: "codex", metrics: { width: 400, height: 500 } }]] },
    prepare: ({ windows, tabs }) => {
      windows.set(9, { id: 9, type: "popup", width: 400, height: 501, state: "normal" });
      Object.assign(tabs.get(1), { windowId: 9, index: 0 });
    },
  });
  await again.call("set_geolocation", { clear: true });
  assert.deepEqual((await again.request(1)).agents, ["Fake/1"]);
  assert.deepEqual(await again.call("emulate", { reset: true }), { success: true, reset: true });
  assert.deepEqual([again.tabs.get(1).windowId, again.windows.size, again.own()], [1, 1, 0]);
});

test("after a start, what is set for a tab stays stored, also when the browser is slow to list its tabs", async () => {
  const state = { userAgent: "Fake/1" };
  const again = await firefox({
    more: [{ id: 2 }],
    session: { __autodom_firefox_emulation: [[2, state]], "autodom.tabSize": [[2, { clientId: "codex", metrics: { width: 400, height: 500 } }]] },
    prepare: ({ api }) => {
      const { query } = api.tabs;
      api.tabs.query = async (...args) => (await settle(400), query(...args));
    },
  });
  void again.call("set_geolocation", { clear: true }); // Firefox loads the add-on for it
  await settle(200);
  assert.deepEqual(plain(again.session.__autodom_firefox_emulation).map(([tabId]) => tabId), [2], "before the browser has answered");
  await settle(500);
  assert.deepEqual(plain(again.session.__autodom_firefox_emulation).map(([tabId]) => tabId), [2]);
  assert.deepEqual(plain(again.session["autodom.tabSize"]).map(([tabId]) => tabId), [2]);
});

test("without tab isolation: a window of its own too, and AutoDOM still works on that tab", async () => {
  const fx = await firefox({ owned: false, more: [{ id: 2 }] });
  await fx.call("finish_session", {});
  fx.sw.run("AutoDOMTabGroup.isEnabled = async () => false");
  assert.equal((await fx.call("set_viewport", { width: 400, height: 500 })).success, true);
  assert.deepEqual([size(fx), userWindow(fx)], [[400, 500], [1200, 800, false]]);
  await fx.call("emulate", { reset: true });
  assert.deepEqual([fx.tabs.get(1).windowId, fx.tabs.get(1).index, fx.tabs.get(1).active], [1, 0, true]);
});

// ─── All or nothing ──────────────────────────────────────────

test("emulate: when one option fails, the ones before it are as they were", async () => {
  const fx = await withGroup({ biggest: 900 });
  const tooWide = { userAgent: "Fake/2", network: "offline", viewport: { width: 2000, height: 600 } };
  assert.match((await fx.call("emulate", tooWide)).error, /^Firefox made the page 900×600 instead of 2000×600/);
  assert.deepEqual([fx.page().run("navigator.userAgent"), fx.page().run("navigator.onLine"), fx.own(), fx.windows.size], ["OWN", true, 0, 1]);

  // With something set before, that comes back.
  await fx.call("emulate", { userAgent: "Fake/1", network: { latencyMs: 5 }, viewport: { width: 400, height: 500 } });
  const { error } = await fx.call("emulate", tooWide);
  assert.doesNotMatch(error, /Not undone/);
  assert.deepEqual([fx.page().run("navigator.userAgent"), fx.page().run("navigator.onLine"), size(fx)], ["Fake/1", true, [400, 500]]);
  assert.deepEqual((await fx.request(1)).agents, ["Fake/1"]);
});

test("emulate: what cannot be undone is named", async () => {
  const fx = await withGroup({ biggest: 900 });
  const { get } = fx.api.windows;
  fx.sw.chrome.windows.get = async (id) => {
    if (id !== 1) fx.state.stuck = new Set([1]); // from here on the page does not answer
    return get(id);
  };
  const { error } = await fx.call("emulate", { userAgent: "Fake/1", viewport: { width: 2000, height: 600 } });
  assert.match(error, /Not undone: .*user agent/);
  assert.equal(fx.own(), 0, "requests are as before in any case");
});

// ─── The end of a session ────────────────────────────────────

test("a page that does not answer: finish_session ends, closes AutoDOM's own tab, and says what it left", async () => {
  const fx = await firefox({ owned: false, more: [{ id: 2, active: false }] });
  await fx.call("emulate", { userAgent: "Fake/1", network: "offline", viewport: { width: 400, height: 500 } });
  const own = (await fx.sw.tool("open_new_tab", { url: SITE })).result.tabId;
  fx.state.stuck = new Set([1]);
  const { error, closed, restored } = await fx.call("finish_session", {});
  assert.match(error, /^The session has ended.*Tab 1: .*does not respond/);
  assert.deepEqual([closed, restored], [[own], [1]]);
  assert.deepEqual([fx.tabs.get(1).windowId, fx.windows.size, fx.own(), fx.tabs.has(own)], [1, 1, 0, false]);
});

test("one that fails to go back to its window still gets everything else back", async () => {
  const fx = await firefox({ owned: false, more: [{ id: 2 }] });
  await fx.call("emulate", { userAgent: "Fake/1", viewport: { width: 400, height: 500 } });
  fx.sw.chrome.windows.getAll = async () => Promise.reject(new Error("no windows"));
  const { error } = await fx.call("finish_session", {});
  assert.match(error, /Tab 1: .*no windows/);
  assert.deepEqual([fx.page().run("navigator.userAgent"), fx.own()], ["OWN", 0]);
  assert.deepEqual(fx.session.__autodom_firefox_emulation, []);
});

test("one stuck page does not hold up another tab", async () => {
  const fx = await withGroup({ tabs: [{ id: 3, index: 2 }] });
  await fx.call("set_geolocation", { clear: true });
  const { cdp } = fx.sw.ctx.AutoDOMBrowser;
  for (const tabId of [1, 3]) await cdp.attach({ tabId }).catch(() => {});
  const metrics = { width: 300, height: 300, deviceScaleFactor: 0, mobile: false };
  fx.state.stuck = new Set([1]);
  const first = assert.rejects(cdp.sendCommand({ tabId: 1 }, "Emulation.setDeviceMetricsOverride", metrics), /does not respond/);
  const started = Date.now();
  await cdp.sendCommand({ tabId: 3 }, "Emulation.setDeviceMetricsOverride", metrics);
  assert.ok(Date.now() - started < 1000, `${Date.now() - started} ms`);
  await first;
  assert.equal(fx.tabs.get(1).windowId, 1, "and it is back");
});

test("reset says so when the page does not answer", async () => {
  const fx = await firefox({ more: [{ id: 2 }] });
  await fx.call("emulate", { userAgent: "Fake/1" });
  fx.state.stuck = new Set([1]);
  const { error, success } = await fx.call("emulate", { reset: true });
  assert.match(error, /does not respond, so it may keep the emulated user agent until it is reloaded/);
  assert.equal(success, undefined);
  assert.equal(fx.own(), 0);
});

// The user takes the access to websites away: all of it, or all but `left`.
function takeAccess(fx, left = []) {
  const { chrome } = fx.sw;
  const enter = chrome.scripting.executeScript;
  const may = (origin) => left.includes(origin);
  chrome.permissions = { ...chrome.permissions, contains: async ({ origins: [origin] }) => may(origin), getAll: async () => ({ origins: left }) };
  chrome.scripting.executeScript = async (spec) => {
    const url = fx.tabs.get(spec.target.tabId).url;
    if (!may(`${new URL(url).origin}/*`)) throw new Error("Missing host permission for the tab");
    return enter(spec);
  };
}

test("without access to websites a reset still ends everything, and says what the page keeps", async () => {
  const fx = await firefox();
  await fx.call("set_viewport", { width: 500, height: 400 });
  await fx.call("emulate", { userAgent: "Fake/1" });
  assert.equal(fx.tabs.get(1).windowId === 1, false);
  takeAccess(fx);
  const { error } = await fx.call("emulate", { reset: true });
  assert.match(error, /AutoDOM has no access to websites in Firefox, so it may keep the emulated user agent until it is reloaded/);
  assert.match(error, /Allow access to websites/);
  assert.equal(fx.tabs.get(1).windowId, 1, "the tab is back in the user's window");
  assert.equal(fx.own(), 0, "no request is changed any more");
  assert.equal((await fx.open(1)).first, "OWN");
  // Nothing the page could keep: that is a plain success.
  assert.deepEqual(await fx.call("emulate", { reset: true }), { success: true, reset: true });
});

test("without access set_geolocation clear works, and a size alone goes back without a word", async () => {
  const fx = await firefox();
  await fx.call("set_viewport", { width: 500, height: 400 });
  takeAccess(fx);
  assert.deepEqual(await fx.call("emulate", { reset: true }), { success: true, reset: true });
  assert.equal(fx.tabs.get(1).windowId, 1);
  assert.equal((await fx.call("set_geolocation", { clear: true })).success, true);
  assert.match((await fx.call("set_geolocation", { latitude: 1, longitude: 2 })).error, /^AutoDOM has no access to websites/);
  assert.match((await fx.call("emulate", { userAgent: "Fake/1" })).error, /^AutoDOM has no access to websites/);
});

test("a frame of a website without access: the note names that, once for the tab", async () => {
  const fx = await firefox();
  await fx.call("emulate", { userAgent: "Fake/1" });
  takeAccess(fx, ["https://crm.test/*"]);
  const enter = fx.sw.chrome.scripting.executeScript;
  fx.sw.chrome.scripting.executeScript = async (spec) => {
    if (/^ad/.test(spec.target.documentIds?.[0])) throw new Error("Missing host permission for the tab or frames");
    return enter(spec);
  };
  fx.webNavigation.getFrame = async ({ frameId }) => ({ frameId, documentId: `ad${frameId}`, errorOccurred: false });
  const frame = async (frameId, url) => {
    fx.webNavigation.onCommitted.fire({ tabId: 1, frameId, documentId: `ad${frameId}`, url });
    await settle(20);
  };
  await frame(7, "https://ads.test/banner");
  await frame(8, "https://more-ads.test/banner");
  const { note } = await fx.call("get_page_info", {});
  assert.match(note, /AutoDOM has no access to ads\.test, so a frame from there has the real user agent\./);
  assert.match(note, /Allow access to websites/);
  assert.doesNotMatch(note, /began before/);
  await frame(9, "https://ads.test/another");
  assert.equal((await fx.call("get_page_info", {})).note, undefined, "said once");
});

test("without tab isolation: the end of the session ends the emulation too", async () => {
  const fx = await firefox({ owned: false, more: [{ id: 2 }] });
  await fx.call("finish_session", {});
  fx.sw.run("AutoDOMTabGroup.isEnabled = async () => false");
  await fx.sw.tool("emulate", { userAgent: "Fake/1", viewport: { width: 400, height: 500 } }, "a");
  await fx.sw.tool("set_geolocation", { latitude: 12.5, longitude: 77.5 }, "b");
  await fx.sw.tool("finish_session", {}, "a");
  assert.equal(fx.page().run("navigator.userAgent"), "Fake/1", "the other client still works with it");
  assert.equal(plain((await fx.sw.tool("finish_session", {}, "b")).result).finished, true);
  assert.deepEqual([fx.page().run("navigator.userAgent"), fx.own(), fx.tabs.get(1).windowId, fx.windows.size], ["OWN", 0, 1, 1]);
  assert.deepEqual(await fx.where(), [1, 2]);
});

test("without tab isolation: a server that stays away ends it too, a short break does not", async () => {
  const long = new Set();
  const fx = await firefox({
    owned: false,
    globals: {
      setTimeout: (fn, ms, ...args) => (ms === 120000 ? (long.add(fn), fn) : setTimeout(fn, ms, ...args)),
      clearTimeout: (id) => (long.delete(id), typeof id === "function" ? undefined : clearTimeout(id)),
    },
  });
  await fx.call("finish_session", {});
  fx.sw.run("AutoDOMTabGroup.isEnabled = async () => false");
  await fx.call("emulate", { userAgent: "Fake/1" });
  const before = new Set(long);
  const { linkChanged } = fx.sw.ctx.AutoDOMFirefoxEmulation;
  linkChanged(false);
  linkChanged(true);
  assert.deepEqual([...long].filter((fn) => !before.has(fn)), []);
  linkChanged(false);
  await [...long].find((fn) => !before.has(fn))();
  assert.deepEqual([fx.page().run("navigator.userAgent"), fx.own()], ["OWN", 0]);
});

test("a tab that will not close at the end of the session is not emulated any more", async () => {
  const fx = await withGroup();
  await fx.call("emulate", { userAgent: "Fake/1", viewport: { width: 400, height: 500 } });
  fx.sw.run("AutoDOMTabGroup.isOwnedByAnyClient = () => false; AutoDOMTabGroup.clientOwning = () => null"); // as release() leaves it
  const { leavePage } = fx.sw.ctx.AutoDOMFirefoxEmulation;
  const reply = await leavePage("finish_session", 1, async () => ({ error: "it asks before it is left" }));
  assert.equal(reply.error, "it asks before it is left");
  assert.deepEqual([fx.page().run("navigator.userAgent"), fx.own(), fx.tabs.get(1).windowId], ["OWN", 0, 1]);
});

// ─── The user's own windows and tabs ─────────────────────────

test("the user takes the tab out of its window: no blank tab stays, and it stays where they put it", async () => {
  for (const again of [false, true]) {
    const fx = await firefox({ owned: false });
    await fx.call("set_viewport", { width: 400, height: 500 });
    await fx.api.tabs.move(1, { windowId: 1, index: 0 });
    if (again) {
      await fx.call("set_viewport", { width: 420, height: 500 });
      assert.deepEqual(size(fx), [420, 500]);
    }
    await fx.call("emulate", { reset: true });
    assert.deepEqual([[...fx.tabs.keys()], fx.tabs.get(1).windowId], [[1], 1], `again: ${again}`);
  }
});

test("the popup tools leave the window that gives the tab its size alone", async () => {
  const fx = await firefox({ owned: false, more: [{ id: 2 }] });
  const { getAll } = fx.api.windows;
  Object.assign(fx.sw.chrome.windows, {
    getAll: async ({ populate, ...q } = {}) => (await getAll(q)).map((w) => ({ ...w, ...(populate && { tabs: [...fx.tabs.values()].filter((t) => t.windowId === w.id) }) })),
    remove: async () => assert.fail("a window was closed"),
  });
  const waiting = fx.sw.tool("wait_for_popup", { timeout: 400 }, "other");
  await settle();
  await fx.call("set_viewport", { width: 400, height: 500 });
  const { windowId } = fx.tabs.get(1);
  for (const tool of ["close_popup", "switch_to_popup"]) {
    const { error } = await fx.call(tool, { windowId });
    assert.match(error, /^Window \d+ is no popup of the page.*emulate \{reset:true\}/, tool);
  }
  const { popupCount, windows } = await fx.call("list_popups", {});
  assert.deepEqual([popupCount, windows.map((w) => w.windowId)], [0, [1]]);
  assert.equal((await waiting).result.success, false, "nor is it the popup somebody waits for");
  assert.equal(fx.tabs.has(1), true);
});

test("another application has the focus: AutoDOM gives it to no window", async () => {
  const fx = await withGroup();
  fx.state.otherApp = true;
  await fx.call("set_viewport", { width: 400, height: 500 });
  assert.equal(fx.state.tookFocus, undefined);
});

test("an adopted tab the user was looking at is in front again, unless they chose another", async () => {
  for (const choosesOther of [false, true]) {
    const fx = await firefox({ owned: false, more: [{ id: 2 }, { id: 3 }] });
    await fx.call("set_viewport", { width: 400, height: 500 });
    assert.equal(fx.state.focused, 1);
    if (choosesOther) await fx.api.tabs.update(3, { active: true });
    await fx.call("finish_session", {});
    assert.deepEqual([...fx.tabs.values()].filter((t) => t.active).map((t) => t.id), [choosesOther ? 3 : 1]);
  }
});

test("Firefox does not suspend the background page while something is emulated", async () => {
  const timers = new Map();
  const fx = await firefox({ globals: { setInterval: (fn, ms) => (timers.set(timers.size + 1, { fn, ms }), timers.size), clearInterval: (id) => timers.delete(id) } });
  const before = timers.size;
  await fx.call("emulate", { userAgent: "Fake/1" });
  assert.equal(timers.size, before + 1);
  assert.ok([...timers.values()].at(-1).ms < 30000);
  await fx.call("emulate", { reset: true });
  assert.equal(timers.size, before);
});

test("after a restart: a tab that closed meanwhile leaves no blank one, and the next page has its values", async () => {
  const saved = (tabId, state) => ({ __autodom_firefox_emulation: [[tabId, state]] });
  const gone = await firefox({
    more: [{ id: 2 }, { id: 6, url: "about:blank" }],
    session: saved(77, { viewport: { windowId: 9, width: 4, height: 5, home: { windowId: 1, index: 0, groupId: -1, blankId: 6 } } }),
  });
  await gone.call("set_geolocation", { clear: true });
  await settle();
  assert.equal(gone.tabs.has(6), false);

  // No tool has been called yet: the page's own start is what comes first.
  const next = await firefox({ session: saved(1, { userAgent: "Fake/1" }) });
  next.webNavigation.onCommitted.fire({ tabId: 1, frameId: 0, documentId: next.page().documentId, url: SITE });
  await settle();
  assert.equal(next.page().run("navigator.userAgent"), "Fake/1");
});

// ─── Where new tabs go ───────────────────────────────────────

test("a new tab goes to the user's window, not into the one that gives a tab its size", async () => {
  const fx = await firefox({ owned: false, more: [{ id: 2 }] });
  fx.state.otherApp = true; // so the popup stays the window used last
  await fx.call("set_viewport", { width: 400, height: 500 });
  const popup = fx.tabs.get(1).windowId;
  const { result } = await fx.sw.tool("open_new_tab", { url: SITE });
  assert.equal(fx.tabs.get(result.tabId).windowId, 1);
  await fx.call("pin_tab", { tabId: 1 });
  assert.deepEqual(await fx.call("emulate", { reset: true }), { success: true, reset: true });
  assert.deepEqual([fx.tabs.get(1).windowId, fx.windows.has(popup)], [1, false]);
});

test("the tab comes back also when its group has gone to the popup window", async () => {
  const fx = await firefox({ owned: false, more: [{ id: 2 }] });
  await fx.call("set_viewport", { width: 400, height: 500 });
  const popup = fx.tabs.get(1).windowId;
  const { result } = await fx.sw.tool("open_new_tab", { url: SITE });
  // The user drags AutoDOM's group there.
  Object.assign(fx.tabs.get(result.tabId), { windowId: popup, index: 1 });
  fx.groups.get(fx.tabs.get(result.tabId).groupId).windowId = popup;
  await fx.call("pin_tab", { tabId: 1 });
  const reply = await fx.call("emulate", { reset: true });
  assert.deepEqual([reply, fx.tabs.get(1).windowId], [{ success: true, reset: true }, 1]);
});

test("the user's own group is made again in their window, wherever the focus is", async () => {
  const fx = await firefox({ owned: false, tab: { groupId: 40 }, more: [{ id: 2 }], groups: [{ id: 40, windowId: 1, title: "Reading", color: "red" }] });
  await fx.call("set_viewport", { width: 400, height: 500 });
  fx.windows.set(8, { id: 8, type: "normal", width: 900, height: 700, state: "normal" });
  fx.add({ id: 3, windowId: 8, active: true });
  fx.state.focused = 8;
  await fx.call("finish_session", {});
  const tab = fx.tabs.get(1);
  assert.deepEqual([tab.windowId, fx.groups.get(tab.groupId)?.title], [1, "Reading"]);
});

test("a reset that leaves the tab where it was is no success", async () => {
  const fx = await firefox({ owned: false, more: [{ id: 2 }] });
  await fx.call("set_viewport", { width: 400, height: 500 });
  fx.sw.chrome.tabs.move = async () => {};
  fx.sw.chrome.tabs.group = async () => 1;
  assert.match((await fx.call("emulate", { reset: true })).error, /did not get its own size back/);
});

// ─── One bad entry, one bad part ─────────────────────────────

test("a popup of the site that the user has emptied: later calls work, also after a restart", async () => {
  const at = (windowId) => ({ windowId, width: 300, height: 300, home: null, was: { width: 300, height: 300 } });
  const session = { __autodom_firefox_emulation: [[77, { viewport: at(9) }], [76, null], [1, { userAgent: "Fake/1", viewport: at(9) }]] };
  const fx = await firefox({ more: [{ id: 2 }], session });
  assert.deepEqual(await fx.call("emulate", { reset: true }), { success: true, reset: true }, "tab 1 is not in window 9 any more");
  await fx.sw.tool("emulate", { viewport: { width: 400, height: 500 } });
  assert.deepEqual(size(fx), [400, 500]);
});

test("an earlier size that does not come back is said", async () => {
  const fx = await withGroup({ biggest: 900 });
  await fx.call("set_viewport", { width: 400, height: 500 });
  const { update } = fx.api.windows;
  fx.sw.chrome.windows.update = async (id, props) => update(id, props.width == null ? props : { ...props, width: 900 }); // it sticks there
  const { error } = await fx.call("set_viewport", { width: 2000, height: 600 });
  assert.match(error, /instead of 2000×600.*Nor did it go back to 400×500/);
});

test("a part that cannot be ended: the others are undone", async () => {
  const fx = await firefox({ more: [{ id: 2 }] });
  await fx.call("emulate", { network: "offline" });
  const { executeScript } = fx.sw.chrome.scripting;
  let calls = 0;
  fx.sw.chrome.scripting.executeScript = (spec) => {
    if (spec.func?.name === "_emulateInPage" && ++calls === 2) return new Promise(() => {}); // the end of "offline"
    return executeScript(spec);
  };
  const { error } = await fx.call("emulate", { userAgent: "Fake/1", network: { offline: false } });
  assert.match(error, /does not respond/);
  assert.equal(fx.page().run("navigator.userAgent"), "OWN");
  assert.deepEqual(await fx.request(1), { cancelled: true }, "as before the call");
});

test("a page in its own window: the user counts as being there only while they are, and shortly after", async () => {
  let now = 1_000_000;
  const fx = await withGroup({ globals: { Date: class extends Date { static now() { return now; } } } });
  const { userIsAway } = fx.sw.ctx.AutoDOMBrowser;
  assert.equal(userIsAway(1), false, "a window of the user's");
  await fx.call("set_viewport", { width: 400, height: 500 });
  await settle(20);
  const { windowId } = fx.tabs.get(1);
  assert.equal(userIsAway(windowId), true, "it only had the focus while AutoDOM made it");
  now += 3000;
  fx.focus(windowId);
  await settle(20);
  assert.equal(userIsAway(windowId), false);
  now += 60000;
  assert.equal(userIsAway(windowId), false, "still there");
  fx.focus(1);
  await settle(20);
  now += 4900;
  assert.equal(userIsAway(windowId), false);
  now += 200;
  assert.equal(userIsAway(windowId), true);
});

test("a short visit right after the window was made is the user's", async () => {
  let now = 1_000_000;
  const fx = await withGroup({ globals: { Date: class extends Date { static now() { return now; } } } });
  await fx.call("set_viewport", { width: 400, height: 500 });
  await settle(20);
  const { windowId } = fx.tabs.get(1);
  now += 400;
  fx.focus(windowId);
  await settle(20);
  now += 200;
  fx.focus(1);
  await settle(20);
  assert.equal(fx.sw.ctx.AutoDOMBrowser.userIsAway(windowId), false);
  now += 5100;
  assert.equal(fx.sw.ctx.AutoDOMBrowser.userIsAway(windowId), true);
});

test("after a restart: the window that has the focus is known, unless another application has it", async () => {
  const viewport = { windowId: 9, width: 400, height: 500, home: { windowId: 1, index: 0, pinned: false, groupId: -1 } };
  for (const otherApp of [false, true]) {
    const fx = await firefox({
      more: [{ id: 2 }],
      session: { __autodom_firefox_emulation: [[1, { viewport }]] },
      prepare: ({ windows, tabs, state }) => {
        windows.set(9, { id: 9, type: "popup", width: 400, height: 501, state: "normal" });
        Object.assign(tabs.get(1), { windowId: 9, index: 0 });
        Object.assign(state, { focused: 9, otherApp });
      },
    });
    await fx.call("set_geolocation", { clear: true }); // the saved state is read
    await settle(20);
    assert.equal(fx.sw.ctx.AutoDOMBrowser.userIsAway(9), otherApp);
  }
});

test("a chat's size stays also when a client had set the same one, and an ended size is off the record", async () => {
  const fx = await withChat();
  const phone = { width: 400, height: 500 };
  await fx.call("set_viewport", phone);
  await fx.chat("set_viewport", phone);
  await fx.call("set_geolocation", { latitude: 12.5, longitude: 77.5 });
  await fx.call("finish_session", {});
  assert.deepEqual((await fx.seen()).size, [400, 500]);
  // The other way round: the client's now, so it ends with it.
  await fx.call("set_viewport", phone);
  await fx.chat("emulate", { userAgent: "Chat/1" });
  await fx.call("finish_session", {});
  assert.deepEqual(await fx.seen(), { agent: "Chat/1", place: [1, 2], size: null });
  assert.equal(fx.sw.run("_tabSize.sizeOf(1)"), undefined);
});

test("finish_session says nothing of a way back that worked the second time", async () => {
  const fx = await withChat();
  await fx.call("set_viewport", { width: 400, height: 500 });
  const { move } = fx.api.tabs;
  let fails = 1;
  fx.sw.chrome.tabs.move = async (...args) => (fails-- > 0 ? Promise.reject(new Error("not now")) : move(...args));
  const reply = await fx.call("finish_session", {});
  assert.equal(reply.error, undefined);
  assert.equal(reply.finished, true);
  assert.deepEqual([fx.tabs.get(1).windowId, fx.sw.run("_tabSize.sizeOf(1)")], [1, undefined]);

  await fx.call("set_viewport", { width: 400, height: 500 });
  fails = Infinity;
  assert.match((await fx.call("finish_session", {})).error, /Tab 1: .*not now/);
});

// A chat's or the panel's own call, in the browser without tab isolation.
async function withChat(options) {
  const fx = await firefox({ owned: false, more: [{ id: 2 }], ...options });
  await fx.call("finish_session", {});
  fx.sw.run("AutoDOMTabGroup.isEnabled = async () => false");
  const { AutoDOMBrowser, _tools } = fx.sw.ctx;
  const as = (clientId) => async (tool, params) => {
    fx.sw.ctx.__call = { tool, params, clientId };
    const reply = await fx.sw.run("TOOL_HANDLERS.get(__call.tool)(__call.params, _makeCallContext({ origin: 'agent', tabId: 1, clientId: __call.clientId }))");
    return plain(reply);
  };
  const seen = async () => {
    const tab = fx.tabs.get(1);
    return { agent: fx.page().run("navigator.userAgent"), place: await fx.where(), size: fx.windows.get(tab.windowId).type === "popup" ? size(fx) : null };
  };
  return { ...fx, chat: as("chat:1:run1"), panel: as("panel:1"), seen };
}

test("what a chat or the panel emulates stays when a client of the server ends its session", async () => {
  for (const who of ["chat", "panel"]) {
    const fx = await withChat();
    await fx[who]("emulate", { userAgent: "Chat/1", viewport: { width: 400, height: 500 } });
    await fx.call("set_geolocation", { latitude: 12.5, longitude: 77.5 });
    await fx.call("emulate", { network: { latencyMs: 1 } });
    assert.deepEqual(fx.session.__autodom_firefox_emulation[0][1].kept.sort(), ["userAgent", "viewport"], who);
    await fx.call("finish_session", {});
    assert.deepEqual(await fx.seen(), { agent: "Chat/1", place: [1, 2], size: [400, 500] }, who);
    // Nothing of the client is left to end.
    await fx.call("finish_session", {});
    assert.deepEqual((await fx.seen()).agent, "Chat/1");
    assert.deepEqual(await fx[who]("emulate", { reset: true }), { success: true, reset: true });
    assert.deepEqual(await fx.seen(), { agent: "OWN", place: [1, 2], size: null });
    assert.deepEqual([fx.windows.size, fx.own()], [1, 0]);
  }
});

test("who set a value last decides whether it stays", async () => {
  const fx = await withChat();
  await fx.chat("emulate", { userAgent: "Chat/1", viewport: { width: 400, height: 500 } });
  await fx.call("emulate", { userAgent: "Client/1", viewport: { width: 410, height: 500 } });
  await fx.call("set_geolocation", { latitude: 12.5, longitude: 77.5 });
  await fx.chat("set_geolocation", { latitude: 13, longitude: 77 });
  await fx.call("finish_session", {});
  assert.deepEqual(await fx.seen(), { agent: "OWN", place: [13, 77], size: null });
});

test("a reset ends everything, whoever set it, and so does losing the tab to a session", async () => {
  const fx = await withChat();
  await fx.chat("emulate", { userAgent: "Chat/1", viewport: { width: 400, height: 500 } });
  await fx.call("emulate", { reset: true });
  assert.deepEqual(await fx.seen(), { agent: "OWN", place: [1, 2], size: null });
  assert.equal(fx.session.__autodom_firefox_emulation[0][1].kept?.length ?? 0, 0);

  // A client with tab isolation takes the tab the chat has sized: at its end the user gets it back as it was.
  await fx.chat("emulate", { userAgent: "Chat/1", viewport: { width: 400, height: 500 } });
  fx.sw.run("AutoDOMTabGroup.isEnabled = async () => true");
  await fx.call("pin_tab", { tabId: 1 });
  await fx.call("finish_session", {});
  assert.equal((await fx.seen()).agent, "OWN");
  assert.equal(fx.windows.size, 1);
});

test("a server that stays away ends only what its clients set", async () => {
  const long = new Set();
  const fx = await withChat({
    globals: {
      setTimeout: (fn, ms, ...args) => (ms === 120000 ? (long.add(fn), fn) : setTimeout(fn, ms, ...args)),
      clearTimeout: (id) => (long.delete(id), typeof id === "function" ? undefined : clearTimeout(id)),
    },
  });
  await fx.chat("emulate", { userAgent: "Chat/1" });
  await fx.call("set_geolocation", { latitude: 12.5, longitude: 77.5 });
  const before = new Set(long);
  fx.sw.ctx.AutoDOMFirefoxEmulation.linkChanged(false);
  await [...long].find((fn) => !before.has(fn))();
  assert.deepEqual(await fx.seen(), { agent: "Chat/1", place: [1, 2], size: null });
});

test("a chat has no session, so the note does not speak of one", async () => {
  const fx = await withChat();
  assert.match((await fx.chat("emulate", { viewport: { width: 400, height: 500 } })).note, /^Applied until emulate \{reset:true\} or the tab closes\.$/);
  assert.match((await fx.chat("set_geolocation", { latitude: 1, longitude: 2 })).note, /^Applied until set_geolocation \{clear:true\} or the tab closes\./);
});

// ─── A size that fails twice ─────────────────────────────────

test("a tab the user may have opened is not moved for a size: an error, and it stays where it is", async () => {
  const fx = await firefox({ more: [{ id: 2 }] });
  await fx.sw.run("AutoDOMTabGroup.releaseAdopted('codex', 1).then(() => AutoDOMTabGroup.claimTab('codex', 1, { asIs: true }))");
  for (const [tool, params] of [["set_viewport", { width: 400, height: 500 }], ["emulate", { userAgent: "Fake/1", viewport: { width: 400, height: 500 } }]]) {
    assert.match((await fx.call(tool, params)).error, /the user may have opened this tab, so AutoDOM does not move it/, tool);
    assert.deepEqual([fx.tabs.get(1).windowId, fx.windows.size, fx.page().run("navigator.userAgent")], [1, 1, "OWN"]);
  }
  assert.equal((await fx.call("emulate", { userAgent: "Fake/1" })).success, true, "what moves nothing works");
  const end = await fx.call("finish_session", {});
  assert.deepEqual([end.leftOpen, fx.tabs.has(1), fx.page().run("navigator.userAgent")], [[1], true, "OWN"]);
});

test("after an undone size, nothing brings that size back later", async () => {
  const fx = await withGroup();
  await fx.call("set_viewport", { width: 400, height: 500 });
  const { executeScript } = fx.sw.chrome.scripting;
  fx.sw.chrome.scripting.executeScript = (spec) => (spec.func?.name === "_emulateInPage" ? Promise.reject(new Error("no access")) : executeScript(spec));
  assert.match((await fx.call("emulate", { viewport: { width: 600, height: 500 }, network: "offline" })).error, /cannot be reached/);
  assert.deepEqual(size(fx), [400, 500]);
  fx.sw.chrome.scripting.executeScript = executeScript;
  assert.deepEqual(fx.sw.run("_tabSize.sizeOf(1).metrics.width"), 400, "as tab-size.js would set it again after a picture of the whole page");
  assert.deepEqual(await fx.call("emulate", { reset: true }), { success: true, reset: true });
  assert.equal(fx.tabs.get(1).windowId, 1);
});

test("set_viewport: a tab that cannot come back is named, also by the next call, and reset tries again", async () => {
  for (const tool of ["set_viewport", "browser_resize"]) {
    const fx = await withGroup({ biggest: 900 });
    const { move } = fx.api.tabs;
    fx.sw.chrome.tabs.move = async () => Promise.reject(new Error("no move today"));
    for (const time of ["first", "second"]) {
      const { error } = await fx.call(tool, { width: 2000, height: 600 });
      assert.match(error, /instead of 2000×600.*still in a popup window.*no move today.*emulate \{reset:true\}/, `${tool}, ${time}`);
      assert.doesNotMatch(error, /undefined/);
    }
    fx.sw.chrome.tabs.move = move;
    assert.deepEqual(await fx.call("emulate", { reset: true }), { success: true, reset: true });
    assert.equal(fx.tabs.get(1).windowId, 1);
  }
});

// ─── A page nobody held ──────────────────────────────────────

const REAL = /may have read the real/;
// The tab shows a document that came without a request Firefox reports, as from a service worker.
async function begin(fx, { url = SITE, transitionQualifiers = [], doc } = {}) {
  const fresh = doc ?? { frameId: 0, documentId: `unheld${Math.random()}`, ...newDocument() };
  fx.state.documents.set(1, [fresh]);
  fx.webNavigation.onCommitted.fire({ tabId: 1, frameId: 0, documentId: fresh.documentId, url, transitionQualifiers });
  await settle(20);
  return fresh;
}

test("a page that a service worker answered was not held: the next reply says so", async () => {
  const fx = await firefox();
  const noteOf = async () => (await fx.call("get_page_info", {})).note;
  await begin(fx);
  assert.equal(await noteOf(), undefined, "nothing is emulated");
  const { note } = await fx.call("set_geolocation", { latitude: 12.5, longitude: 77.5 });
  assert.match(note, /service worker/);
  const page = await begin(fx);
  assert.deepEqual(await readPlace(page), [12.5, 77.5]);
  assert.match(await noteOf(), /real location/);
  await begin(fx, { url: "about:blank" });
  assert.equal(await noteOf(), undefined, "the note of the tool speaks of those");
  await begin(fx, { transitionQualifiers: ["forward_back"] });
  assert.equal(await noteOf(), undefined, "it ran before anything was emulated");
  await fx.open(1);
  assert.equal(await noteOf(), undefined, "held");
});

test("what runs no script is not held, and gets no note for it", async () => {
  const fx = await firefox();
  await fx.call("emulate", { userAgent: "Fake/1" });
  for (const [mime, url] of [["application/json", `${SITE}.json`], ["text/plain", `${SITE}.txt`], ["application/pdf", `${SITE}.pdf`]]) {
    await fx.open(1, { mime, url });
    await settle(20);
    assert.equal((await fx.call("get_page_info", {})).note, undefined, mime);
  }
  await begin(fx, { url: `${SITE}.json` });
  assert.match((await fx.call("get_page_info", {})).note, REAL, "that was only for the one answer");
});

test("a reply nobody waits for leaves the note to the next, and a batch has it once, on top", async () => {
  const fx = await withChat();
  await fx.call("set_geolocation", { latitude: 12.5, longitude: 77.5 });
  await begin(fx);
  const reply = async (tool, params, more = "") => {
    fx.sw.ctx.__batch = params;
    return plain(await fx.sw.run(`(() => { const ctx = _makeCallContext({ origin: "bridge", tabId: 1, clientId: "codex" }); ${more} return _callHandler(TOOL_HANDLERS.get("${tool}"), __batch, ctx); })()`));
  };
  const late = await reply("get_page_info", {}, "ctx.signal = AbortSignal.abort();");
  assert.deepEqual([late.note, late.__tell], [undefined, undefined]);
  const batch = await reply("batch_actions", { actions: [{ tool: "list_tabs", args: {} }, { tool: "list_tabs", args: {} }] });
  assert.match(batch.__tell, REAL);
  assert.match(batch.note, REAL);
  assert.equal(JSON.stringify(batch.results).includes("may have read"), false, "not in a step, where it can be cut");
  assert.equal(batch.executed, 2);
});

test("a page that begins late does not take the hold of the next one", async () => {
  const fx = await firefox();
  await fx.call("set_geolocation", { latitude: 12.5, longitude: 77.5 });
  fx.tabs.get(1).status = "loading";
  const next = fx.request(1, { type: "main_frame", mime: "text/html", url: `${SITE}?next#top` });
  await settle(20);
  await begin(fx, { url: `${SITE}?earlier` });
  let isOver = false;
  next.then(() => (isOver = true));
  await settle(50);
  assert.equal(isOver, false, "still held");
  assert.match((await fx.call("get_page_info", {})).note, REAL, "the earlier one was not held any more");
  const page = await begin(fx, { url: `${SITE}?next` });
  await next;
  assert.deepEqual(await readPlace(page), [12.5, 77.5]);
  assert.equal((await fx.call("get_page_info", {})).note, undefined);
});

test("the note is marked for the server, and only for it", async () => {
  const fx = await withChat();
  await fx.call("set_geolocation", { latitude: 12.5, longitude: 77.5 });
  await begin(fx);
  // The panel asks for its own lists on every page. No agent reads those.
  fx.sw.ctx.__handler = async () => ({ ok: true });
  const own = plain(await fx.sw.run("_callHandler(__handler, {}, _makeCallContext({ origin: 'panel', tabId: 1, clientId: 'panel:1' }))"));
  assert.deepEqual(own, { ok: true });
  const { result } = await fx.sw.tool("get_page_info", {});
  assert.match(result.__tell, REAL);
  assert.ok(result.note.includes(result.__tell));
  await begin(fx);
  fx.sw.ctx.__call = null;
  const agents = plain(await fx.sw.run("executeAgentTool('get_page_info', {}, _makeCallContext({ origin: 'agent', tabId: 1, clientId: 'chat:1:run1' }))"));
  assert.match(agents.note, REAL);
  assert.equal("__tell" in agents, false);
  const cut = fx.sw.run("AutoDOMAgent.truncateToolResult");
  assert.equal(cut("take_screenshot", { screenshot: "data:", note: "n" }).note, "n");
  assert.equal(cut("get_html", { html: "x".repeat(5000), rows: ["x".repeat(20000)], note: "n" }).note, "n");
});

// ─── What Firefox cannot do ──────────────────────────────────

test("emulate: an option it cannot do is named, and none is applied", async () => {
  const PER_TAB = "add-ons have no API for it that affects only one tab";
  const viewport = { width: 400, height: 700 };
  for (const [params, name, reason] of [
    [{ timezone: "Asia/Tokyo" }, "timezone", PER_TAB],
    [{ locale: "de-DE" }, "locale", PER_TAB],
    [{ colorScheme: "dark" }, "colorScheme", PER_TAB],
    [{ touch: true }, "touch", PER_TAB],
    [{ cpuThrottle: 4 }, "cpuThrottle", PER_TAB],
    [{ viewport: { ...viewport, deviceScaleFactor: 3 } }, "viewport.deviceScaleFactor", "add-ons cannot change a page's pixel ratio. Leave it out to keep the screen's own"],
    [{ viewport: { ...viewport, isMobile: true } }, "viewport.isMobile", "add-ons cannot make a page behave as in a mobile browser. Leave it out to set only the size"],
    [{ network: { uploadKbps: 400 } }, "network.uploadKbps", "add-ons cannot slow down what a page sends. Leave it out"],
    [{ network: "slow-3g" }, 'network "slow-3g"', "add-ons cannot slow down what a page sends. Use network {latencyMs: 2000, downloadKbps: 400}"],
  ]) {
    const fx = await firefox({ more: [{ id: 2 }] });
    const result = await fx.call("emulate", { userAgent: "Fake/1", ...(!params.network && { network: "offline" }), ...(!params.viewport && { viewport }), ...params });
    assert.deepEqual(result, { error: `emulate ${name} ${NOT}${reason}` });
    assert.equal(fx.page().run("navigator.userAgent"), "OWN", name);
    assert.deepEqual([fx.own(), fx.tabs.get(1).windowId, fx.windows.size], [0, 1, 1], name);
  }
});

test("the note says what the options in use do not reach, and nothing of the others", async () => {
  const fx = await firefox();
  const note = async (tool, params) => (await fx.call(tool, params)).note;
  const ends = "Applied until emulate {reset:true}, the tab closes or the session ends.";
  const frames = "about:blank and srcdoc frames may read the real values at first.";
  const worker = "Requests of the site's service worker are not affected.";
  assert.equal(await note("emulate", { userAgent: "Fake/1" }), `${ends} ${worker} ${frames}`);
  assert.equal(await note("emulate", { network: "offline" }), `${ends} ${worker} ${frames}`);
  assert.equal(await note("emulate", { network: { latencyMs: 1 } }), `${ends} ${worker}`);
  assert.equal(await note("emulate", { network: { downloadKbps: 9000 } }), `${ends} ${worker} The speed counts unpacked bytes.`);
  assert.equal(await note("emulate", { viewport: { width: 1200, height: 800 } }), ends);
  assert.equal(
    await note("set_geolocation", { latitude: 1, longitude: 2 }),
    `Applied until set_geolocation {clear:true}, the tab closes or the session ends. ${frames} A page that the site's service worker answers may read the real place at first. A location watch that was already running when the page got its first place keeps the real one.`,
  );
});

test("Chromium: the notes are as before", async () => {
  const sw = await ready({});
  assert.equal((await sw.tool("emulate", { userAgent: "x" })).result.note, "Applied until emulate {reset:true}, the tab closes, or the debugger is detached.");
  assert.equal("note" in (await sw.tool("set_geolocation", { latitude: 1, longitude: 2 })).result, false);
});

test("parts that ask for nothing are no reason to refuse", async () => {
  const fx = await firefox({ more: [{ id: 2 }] });
  const { applied } = await fx.call("emulate", { viewport: { width: 400, height: 700, isMobile: false }, network: { latencyMs: 1, uploadKbps: 0 } });
  assert.deepEqual(applied, ["viewport", "network"]);
});

test("each tool that needs what add-ons do not have says so", async () => {
  const fx = await firefox();
  for (const [tool, params, name] of [
    ["print_to_pdf", {}, "print_to_pdf"],
    ["performance_start_trace", {}, "performance_start_trace"],
    ["performance_stop_trace", {}, "performance_stop_trace"],
    ["emulate_media", { media: "print" }, "emulate_media"],
    ["take_snapshot", { mode: "ax" }, 'take_snapshot mode "ax"'],
    ["hover", { selector: "#a", trusted: true }, "hover trusted:true"],
    ["click_at_coordinates", { x: 1, y: 1, trusted: true }, "click_at_coordinates trusted:true"],
    ["drag_and_drop", { sourceSelector: "#a", targetSelector: "#b", mode: "mouse" }, 'drag_and_drop mode:"mouse"'],
  ]) {
    const { error, success } = await fx.call(tool, params);
    assert.ok(error?.startsWith(`${name} ${NOT}`) && error.length > `${name} ${NOT}`.length, `${tool}: ${error}`);
    assert.equal(success, undefined);
  }
});

// ─── Code on a page whose policy blocks it ───────────────────

const CODE = [["execute_code", "code"], ["evaluate_script", "script"], ["execute_async_script", "script"]];
// Runs the tools' own page functions. `strict`: as a page whose policy blocks code.
async function codePage(strict, gecko = true) {
  const page = vm.createContext({ setTimeout, clearTimeout });
  if (strict) vm.runInContext(`globalThis.Function = globalThis.eval = function () { throw new EvalError("call to eval() blocked by CSP"); }`, page);
  const sw = await ready({
    gecko,
    setup: (chrome) => {
      const before = chrome.scripting.executeScript;
      chrome.scripting.executeScript = async (spec) => (spec.func?.name === "" ? [{ result: await vm.runInContext(`(${spec.func})`, page)(...spec.args) }] : before(spec));
    },
  });
  return async (tool, key, code) => {
    const { step, ...result } = plain((await sw.tool(tool, { [key]: code })).result);
    return result;
  };
}

test("strict page: the three code tools say why; on a normal page they work", async () => {
  const strict = await codePage(true);
  const normal = await codePage(false);
  for (const [tool, key] of CODE) {
    assert.deepEqual(await strict(tool, key, "return 42"), { error: `${tool} ${NOT}this page's security policy blocks code, and add-ons cannot run code outside it` });
    assert.deepEqual(await normal(tool, key, "return 42"), { success: true, result: 42 });
  }
});

test("an error of the code itself stays that error, whatever it says", async () => {
  const run = await codePage(false);
  for (const [tool, key] of CODE) {
    assert.equal((await run(tool, key, `throw new EvalError("blocked by CSP: unsafe-eval")`)).error, "blocked by CSP: unsafe-eval", tool);
    const syntax = await run(tool, key, "return )");
    assert.match(syntax.error, /Unexpected token/);
    assert.deepEqual(Object.keys(syntax), ["error"]);
  }
});

test("Chromium: evaluate_script and execute_async_script still give the page's own error", async () => {
  const run = await codePage(true, false);
  for (const [tool, key] of CODE.slice(1)) assert.deepEqual(await run(tool, key, "return 42"), { error: "call to eval() blocked by CSP" });
});

// ─── Cookies of a container ──────────────────────────────────

function cookieStores() {
  const all = [];
  const matches = (q) => (c) => c.storeId === (q.storeId ?? "firefox-default") && (q.name == null || c.name === q.name);
  return {
    all,
    getAll: async (q) => all.filter(matches(q)).map((c) => ({ ...c })),
    get: async (q) => all.find(matches(q)) ?? null,
    set: async ({ url, storeId = "firefox-default", ...c }) => (all.splice(all.findIndex(matches({ storeId, name: c.name })) >>> 0, 1), all.push({ domain: "crm.test", hostOnly: true, ...c, storeId }), { ...all.at(-1) }),
    remove: async (q) => {
      const at = all.findIndex(matches(q));
      return at < 0 ? null : all.splice(at, 1)[0];
    },
  };
}

test("in a container tab the cookie tools use that container, and leave the others alone", async () => {
  const cookies = cookieStores();
  const mine = () => cookies.all.filter((c) => c.storeId === "firefox-container-1").map((c) => c.name);
  await cookies.set({ name: "a", value: "user's" });
  const fx = await firefox({ cookies, tab: { cookieStoreId: "firefox-container-1" } });
  assert.equal((await fx.call("get_cookies", {})).count, 0);
  for (const name of ["a", "b", "c"]) assert.equal((await fx.call("set_cookie", { name, value: "1" })).success, true);
  assert.deepEqual(mine(), ["a", "b", "c"]);
  assert.deepEqual((await fx.call("get_cookies", {})).cookies.map((c) => c.name), ["a", "b", "c"]);
  assert.deepEqual(cookies.all.filter((c) => c.storeId === "firefox-container-1").map((c) => c.value), ["1", "1", "1"]);
  await fx.call("delete_cookie", { name: "a" });
  assert.deepEqual(mine(), ["b", "c"]);
  assert.equal((await fx.call("clear_cookies", {})).cleared, 2);
  assert.deepEqual(cookies.all.map((c) => [c.name, c.value, c.storeId]), [["a", "user's", "firefox-default"]]);
});

test("undo of a cookie works in the container too", async () => {
  const { ctx } = (await firefox()).sw;
  const { ops } = ctx.AutoDOMWorkflow.undoOpsForToolCall({ tool: "set_cookie", params: { name: "a" }, pre: { storeId: "firefox-container-1", cookies: [{ url: SITE, name: "a", previous: null }] } });
  assert.deepEqual(plain(ops), [{ type: "cookie", url: SITE, name: "a", previous: null, storeId: "firefox-container-1" }]);
});
