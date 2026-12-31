// Page dialogs in Firefox: firefox/dialog-page.js wraps the page's alert, confirm and
// prompt, firefox/dialog-hook.js makes them wait, firefox/dialogs.js holds and answers
// them, and handle_dialog works as it does in Chromium. tests/e2e runs the same in a real Firefox.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { event, plain, ready } from "./helpers/sw-harness.mjs";

const EXT = join(dirname(fileURLToPath(import.meta.url)), "..", "extension");
const source = (file) => readFileSync(join(EXT, file), "utf8");
const FILES = ["background/browser-adapter.js", "firefox/adapter.js", "firefox/cdp-shim.js", "firefox/dialogs.js", "firefox/emulation-domain.js", "background/senders.js"];
const SITE = "https://shop.test";
const settle = () => new Promise((r) => setTimeout(r, 5));

// setTimeout on a clock the test moves.
function clock() {
  let now = 0;
  let last = 0;
  const timers = new Map();
  return {
    setTimeout: (fn, ms = 0, ...args) => (timers.set(++last, { at: now + ms, fn: () => fn(...args) }), last),
    clearTimeout: (id) => void timers.delete(id),
    pending: () => timers.size,
    async pass(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now && timers.delete(id)) timer.fn();
      }
      await settle();
    },
  };
}

// chrome.* for the background side. Each document is a page with the hook in it:
// open(tabId, dialog) is a page function that waits there.
function addPages(chrome) {
  const documents = new Map(); // documentId -> { tabId, frameId, waiting, window }
  const registered = new Map();
  const injected = [];
  const unhooked = []; // tabIds
  const stuck = new Set(); // tabs that run no script
  const hooked = []; // what the next hook files return, if not true
  const now = new Map(); // "tabId-frameId" -> documentId after a navigation
  const gone = new Set(); // tabs whose pages have been left
  let ids = 0;
  const documentOf = (tabId, frameId = 0, documentId = `doc-${tabId}-${frameId}`) => {
    if (!documents.has(documentId)) {
      const waiting = new Map();
      const listeners = [];
      const window = {
        __autodomDialogs: {
          read: (id) => waiting.get(id)?.dialog ?? null,
          answer: (id, answer) => Boolean(waiting.get(id) && (waiting.get(id).answer = answer)),
          unhook: () => unhooked.push(tabId),
        },
        addEventListener: (type, fn) => type === "beforeunload" && listeners.push(fn),
        removeEventListener: (_, fn) => listeners.splice(listeners.indexOf(fn), 1),
      };
      documents.set(documentId, { documentId, tabId, frameId, waiting, window, listeners });
    }
    return documents.get(documentId);
  };
  chrome.scripting = {
    getRegisteredContentScripts: async ({ ids }) => ids.filter((id) => registered.has(id)).map((id) => registered.get(id)),
    registerContentScripts: async (scripts) => scripts.forEach((s) => registered.set(s.id, plain(s))),
    unregisterContentScripts: async ({ ids }) => ids.forEach((id) => registered.delete(id)),
    async executeScript({ target, func, args = [], files, world }) {
      if (stuck.has(target.tabId)) return new Promise(() => {});
      if (files) {
        injected.push(plain({ target, files, ...(world && { world }) }));
        return (target.frameIds ?? [0]).map((frameId) => ({ frameId, result: files[0].endsWith("dialog-hook.js") ? hooked.length ? hooked.shift() : true : undefined }));
      }
      const found = [...documents.values()].filter((d) => d.tabId === target.tabId && (!target.documentIds || target.documentIds.includes(d.documentId)));
      if (!found.length) throw new Error("Invalid documentId");
      return found.map((d) => {
        const send = async (message) => fire(d, message);
        const ctx = vm.createContext({ window: d.window, addEventListener: d.window.addEventListener, removeEventListener: d.window.removeEventListener, navigator: { userActivation: { hasBeenActive: d.active === true } }, chrome: { runtime: { sendMessage: send } } });
        return { frameId: d.frameId, documentId: d.documentId, result: vm.runInContext(`(${func})`, ctx)(...structuredClone(args)) };
      });
    },
  };
  Object.assign((chrome.webRequest ??= {}), { onBeforeRequest: event(), onCompleted: event(), onErrorOccurred: event() });
  const ended = chrome.webRequest.onErrorOccurred.addListener;
  chrome.webRequest.onErrorOccurred.addListener = (fn) => ended(fn);
  chrome.webNavigation = { onCommitted: event(), onDOMContentLoaded: event(), onCompleted: event(), onBeforeNavigate: event(), getFrame: async ({ tabId, frameId }) => (gone.has(tabId) || gone.has(`doc-${tabId}-${frameId}`) ? null : { documentId: now.get(`${tabId}-${frameId}`) ?? `doc-${tabId}-${frameId}` }) };
  chrome.runtime.onMessage = event();
  chrome.tabs.onRemoved = event();
  chrome.windows = { onCreated: event() }; // this and the session storage: for emulation-domain.js

  const fire = (d, message, tab) => {
    for (const fn of chrome.runtime.onMessage.listeners) {
      const reply = fn(plain(message), { id: chrome.runtime.id, url: SITE, tab: { id: d.tabId, ...tab }, frameId: d.frameId, documentId: d.documentId }, () => {});
      if (reply?.then) return reply;
    }
  };
  // What Firefox does with a request to `url`: { cancelled, value } once it is decided.
  const request = (url, { tabId, frameId = 0, documentId, type = "xmlhttprequest" }) => {
    const [listener, filter, extra] = [chrome.webRequest.onBeforeRequest.listeners[0], chrome.webRequest.filter, chrome.webRequest.extra];
    assert.deepEqual([filter?.urls, extra], [["*://*/__autodom_dialog__*"], ["blocking"]]);
    const state = { done: false };
    state.over = Promise.resolve(listener({ url, tabId, frameId, documentId, type, requestId: String(++ids) })).then((reply) => Object.assign(state, { done: true, reply: plain(reply ?? {}) }));
    return state;
  };
  const { addListener } = chrome.webRequest.onBeforeRequest;
  chrome.webRequest.onBeforeRequest.addListener = (fn, filter, extra) => {
    if (!filter?.urls?.[0].includes("__autodom")) return addListener(fn);
    Object.assign(chrome.webRequest, { filter: plain(filter), extra: plain(extra) });
    chrome.webRequest.onBeforeRequest.listeners.unshift(fn);
  };
  // The page calls confirm() (or another): it waits until its request is over.
  const open = async (tabId, dialog = {}, { frameId, documentId, stillWaiting = false } = {}) => {
    const d = documentOf(tabId, frameId, documentId);
    const id = `id-${++ids}`;
    const entry = { dialog: { type: "confirm", message: "sure?", defaultPrompt: "", ...dialog }, answer: null };
    d.waiting.set(id, entry);
    const state = request(`${SITE}/__autodom_dialog__?${id}`, d);
    state.requestId = String(ids);
    state.id = id;
    state.over = state.over.then(() => {
      d.waiting.delete(id);
      state.answer = plain(entry.answer);
      // The hook says when it goes on, and without an answer that the browser's dialog opens.
      if (entry.answer) {
        if (!stillWaiting) fire(d, { type: "AUTODOM_DIALOG_CLOSED", id });
      } else if (!state.ended) fire(d, { type: "AUTODOM_DIALOG_NATIVE", id, dialog: entry.dialog });
      return state;
    });
    state.close = () => {
      state.ended = true; // the hook's call is over and opens nothing more
      return fire(d, { type: "AUTODOM_DIALOG_CLOSED", id });
    };
    await settle();
    return state;
  };
  // A page whose policy blocks the request.
  const openBlocked = async (tabId, dialog = {}) => {
    const d = documentOf(tabId);
    const id = `id-${++ids}`;
    fire(d, { type: "AUTODOM_DIALOG_NATIVE", id, dialog: { type: "confirm", message: "sure?", defaultPrompt: "", ...dialog } });
    await settle();
    return { close: () => fire(d, { type: "AUTODOM_DIALOG_CLOSED", id }) };
  };
  return { documentOf, open, openBlocked, request, registered, injected, hooked, unhooked, stuck, now, gone, fire };
}

// Only the Firefox files. Tab 1 is AutoDOM's own, tab 2 the user's.
async function dialogs({ mode = "owned", linked = true, owned = [1], adopted = [], watch = true, slowStart = false } = {}) {
  const time = clock();
  const chrome = { runtime: { id: "autodom@test", getURL: (p) => `moz-extension://11111111-1111-4111-8111-111111111111/${p}` }, tabs: { get: async (id) => ({ id }) }, storage: { session: { get: async () => ({}), set: async () => {} }, onChanged: event() } };
  const pages = addPages(chrome);
  const own = new Set(owned);
  const theirs = new Set(adopted);
  const given = [];
  const unload = [];
  const release = [];
  const ctx = vm.createContext({
    chrome, navigator: {}, console: { error() {}, warn() {} }, crypto, URL, addEventListener: (type, fn) => type === "unload" && unload.push(fn), setInterval, clearInterval, setTimeout: time.setTimeout, clearTimeout: time.clearTimeout,
    AutoDOMFeatures: { KEY: "autodom.features", get: async () => ({ dialogWatch: mode }), normalize: (value) => ({ dialogWatch: value?.dialogWatch ?? "owned" }) },
    AutoDOMTabGroup: {
      ready: () => (slowStart ? new Promise(() => {}) : Promise.resolve()),
      isOwnedByAnyClient: (id) => own.has(id),
      clientOwning: (id) => (own.has(id) || theirs.has(id) ? "client" : null),
      childOf: (tab) => (own.has(tab.openerTabId) ? { clientId: "client", asIs: tab.asIs === true } : null),
      onTabReleased: (fn) => given.push(fn),
      snapshot: () => [{ owned: [...own], adopted: [] }],
      managedTabIds: () => new Set(own),
      onRelease: (fn) => release.push(fn),
    },
  });
  ctx.globalThis = ctx;
  for (const file of FILES) vm.runInContext(source(file), ctx, { filename: file });
  const browser = ctx.AutoDOMBrowser;
  const { cdp } = browser;
  const events = [];
  cdp.onEvent.addListener((at, method, params) => events.push(plain([at.tabId, method.replace("Page.javascriptDialog", ""), params])));
  const env = {
    browser, cdp, chrome, time, events, own, ...pages,
    unload: () => unload.forEach((fn) => fn()),
    // As unpin_tab and finish_session do with a tab of the user's.
    giveBack: async (tabId) => {
      theirs.delete(tabId);
      given.forEach((fn) => fn(tabId));
      await settle();
    },
    release: (clientId) => release.forEach((fn) => fn(clientId, "finish_session")),
    answer: async (accept, promptText, tabId = 1) => plain(await cdp.sendCommand({ tabId }, "Page.handleJavaScriptDialog", { accept, ...(promptText !== undefined && { promptText }) })),
    setMode: async (value) => {
      chrome.storage.onChanged.fire({ "autodom.features": { newValue: { dialogWatch: value } } }, "local");
      await settle();
    },
  };
  if (linked) browser.linkChanged(true);
  if (watch) {
    await cdp.attach({ tabId: 1 });
    await cdp.sendCommand({ tabId: 1 }, "Page.enable");
  }
  await settle();
  return env;
}

// ─── Holding and answering ───────────────────────────────────

test("a dialog is held, reported and answered, and its request never leaves the browser", async () => {
  const { open, answer, events } = await dialogs();
  const page = await open(1, { type: "prompt", message: "name?", defaultPrompt: "nobody" });
  assert.equal(page.done, false);
  assert.deepEqual(events, [[1, "Opening", { type: "prompt", message: "name?", defaultPrompt: "nobody", dialogId: page.id }]]);
  assert.deepEqual(await answer(true, "Ada"), { dialog: { type: "prompt", message: "name?", defaultPrompt: "nobody", dialogId: page.id } });
  await page.over;
  assert.deepEqual([page.reply, page.answer], [{ cancel: true }, { accept: true, text: "Ada" }]);
  assert.deepEqual(events.slice(1), [[1, "Closed", {}]]);
  await assert.rejects(answer(true), /No dialog is showing/);
});

test("accept without a text and dismiss say just that", async () => {
  const { open, answer } = await dialogs();
  for (const accept of [true, false]) {
    const page = await open(1, { type: "prompt" });
    await answer(accept);
    await page.over;
    assert.deepEqual(page.answer, { accept });
  }
});

test("several dialogs of a tab are shown one after the other", async () => {
  const { open, answer, events, time } = await dialogs();
  const first = await open(1, { message: "one" });
  const second = await open(1, { message: "two" }, { frameId: 7 });
  assert.equal(events.length, 1);
  await answer(true);
  await first.over;
  // The tool drops the first dialog when its command returns; the next must not come before that.
  assert.deepEqual(events.map((e) => e[1]), ["Opening", "Closed"]);
  await time.pass(0);
  assert.deepEqual(events.at(-1), [1, "Opening", { type: "confirm", message: "two", defaultPrompt: "", dialogId: second.id }]);
  await answer(false);
  await second.over;
  assert.deepEqual([first.answer, second.answer], [{ accept: true }, { accept: false }]);
});

test("a dialog opened before AutoDOM watches the tab is reported when it does", async () => {
  const { open, cdp, events, answer } = await dialogs({ watch: false });
  const page = await open(1, { message: "early?" });
  assert.equal(page.done, false);
  assert.equal(events.length, 0);
  await cdp.attach({ tabId: 1 });
  await cdp.sendCommand({ tabId: 1 }, "Page.enable");
  assert.equal(events[0][2].message, "early?");
  await answer(true);
  await page.over;
  assert.deepEqual(page.answer, { accept: true });
});

// ─── When the browser shows its own dialog ───────────────────

// Only the scripts AutoDOM has in web pages report dialogs (background/senders.js).
test("what a dialog report says counts only from a script of ours in a web page", async () => {
  const { chrome, events, open } = await dialogs();
  const page = await open(1, { message: "Sure?" });
  const senders = {
    "another add-on": { id: "other@test", url: SITE, tab: { id: 1 } },
    "a page of ours in a tab": { id: chrome.runtime.id, url: chrome.runtime.getURL("popup/popup.html"), tab: { id: 1 } },
    "a page of ours without a tab": { id: chrome.runtime.id, url: chrome.runtime.getURL("sidepanel/index.html") },
  };
  const closed = { type: "AUTODOM_DIALOG_CLOSED", id: page.id };
  const tell = (sender) => chrome.runtime.onMessage.listeners.map((fn) => fn(closed, { frameId: 0, documentId: "d", ...sender }, () => {}));
  for (const [who, sender] of Object.entries(senders)) {
    assert.deepEqual(tell(sender).filter((reply) => reply !== undefined), [], who);
    await settle();
    assert.deepEqual(events.map((e) => e[1]), ["Opening"], who);
  }
  tell({ id: chrome.runtime.id, url: SITE, tab: { id: 1 } });
  await settle();
  assert.deepEqual(events.map((e) => e[1]), ["Opening", "Closed"]);
});

test("tabs AutoDOM does not own, no link, or dialogWatch off: the native dialog, and still no request", async () => {
  for (const [name, options, tabId] of [
    ["the user's tab", {}, 2],
    ["the user's tab, always", { mode: "always" }, 2],
    ["an adopted tab, owned", { adopted: [2] }, 2],
    ["an adopted tab, off", { adopted: [2], mode: "off" }, 2],
    ["not linked", { linked: false }, 1],
    ["switched off", { mode: "off" }, 1],
  ]) {
    const { open } = await dialogs(options);
    const page = await open(tabId);
    assert.deepEqual([page.done, page.reply, page.answer], [true, { cancel: true }, null], name);
  }
});

test("what is held goes to the user when the link ends, dialogWatch goes off, the user takes over or the session ends", async () => {
  for (const [name, change] of [
    ["link", ({ browser }) => browser.linkChanged(false)],
    ["off", ({ setMode }) => setMode("off")],
    ["takeover", ({ browser }) => browser.takeoverChanged(1, true)],
    ["finish_session", ({ release }) => release("client")],
  ]) {
    const env = await dialogs();
    const page = await env.open(1);
    assert.equal(page.done, false, name);
    await change(env);
    await settle();
    assert.deepEqual([page.done, page.answer], [true, null], name);
    // It is still open, but no longer the agent's to answer.
    assert.ok(env.events.at(-1)[2].onlyUser, name);
    await assert.rejects(env.answer(true), /^Error: handle_dialog is not possible in Firefox: \S.*only the user can answer/, name);
    page.close();
    await settle();
    assert.equal(env.events.at(-1)[1], "Closed", name);
    assert.equal(env.time.pending(), 0, name);
  }
});

test("after a takeover new dialogs are the user's, until the tab is handed back", async () => {
  const { open, browser } = await dialogs();
  browser.takeoverChanged(1, true);
  const native = await open(1);
  assert.equal(native.done, true);
  native.close();
  browser.takeoverChanged(1, false);
  assert.equal((await open(1)).done, false);
});

test("with dialogWatch always, dialogs of an adopted tab are held until it is given back", async () => {
  const { open, cdp, answer, giveBack, unhooked, fire, documentOf } = await dialogs({ mode: "always", adopted: [2] });
  await cdp.attach({ tabId: 2 });
  await cdp.sendCommand({ tabId: 2 }, "Page.enable");
  const page = await open(2);
  assert.equal(page.done, false);
  await answer(true, undefined, 2);
  await page.over;
  assert.deepEqual(page.answer, { accept: true });

  const last = await open(2);
  const gone = [];
  cdp.onDetach.addListener(({ tabId }) => gone.push(tabId));
  await giveBack(2);
  assert.deepEqual([last.done, last.answer], [true, null], "the user answers it now");
  assert.deepEqual([unhooked, gone], [[2], [2]]);
  assert.equal(await fire(documentOf(2), { type: "AUTODOM_DIALOG_HOOK" }), false);
});

test("nobody answers for 5 minutes: the user gets the native dialog", async () => {
  const { open, time, answer } = await dialogs();
  const page = await open(1);
  await time.pass(5 * 60 * 1000 - 1);
  assert.equal(page.done, false);
  await time.pass(1);
  assert.deepEqual([page.done, page.answer], [true, null]);
  await assert.rejects(answer(true), /5 minutes/);
});

test("a page that blocks the request: reported as open, and only the user can answer", async () => {
  const { openBlocked, answer, events, time } = await dialogs();
  const page = await openBlocked(1, { message: "strict?" });
  await time.pass(100);
  const [, name, params] = events[0];
  assert.deepEqual([name, params.message], ["Opening", "strict?"]);
  assert.match(params.onlyUser, /security policy/);
  for (const accept of [true, false]) {
    await assert.rejects(answer(accept), (err) => err.asIs === true && /^handle_dialog is not possible in Firefox: .*only the user can answer/.test(err.message));
  }
  page.close();
  await settle();
  await assert.rejects(answer(true), /No dialog is showing/);
});

test("a native dialog the browser did not show is not reported", async () => {
  const { openBlocked, events, time } = await dialogs();
  const page = await openBlocked(1);
  page.close();
  await settle();
  await time.pass(1000);
  assert.deepEqual(events.filter((e) => e[1] === "Opening"), []);
});

// ─── What a page can try ─────────────────────────────────────

test("requests that are not from a waiting dialog are cancelled at once", async () => {
  const { request, documentOf, events } = await dialogs();
  const d = documentOf(1);
  for (const [name, url, details] of [
    ["made up", `${SITE}/__autodom_dialog__?nope`, d],
    ["no id", `${SITE}/__autodom_dialog__`, d],
    ["an image", `${SITE}/__autodom_dialog__?x`, { ...d, type: "image" }],
    ["a worker, in no tab", `${SITE}/__autodom_dialog__?x`, { tabId: -1, frameId: -1 }],
    ["a page that is gone", `${SITE}/__autodom_dialog__?x`, { tabId: 1, documentId: "doc-gone" }],
  ]) {
    const seen = request(url, details);
    await settle();
    assert.deepEqual([seen.done, seen.reply], [true, { cancel: true }], name);
  }
  assert.deepEqual(events, []);
});

test("one dialog counts once, whatever repeats its address", async () => {
  const { open, request, documentOf, answer } = await dialogs();
  const page = await open(1);
  const [id] = documentOf(1).waiting.keys();
  const copy = request(`${SITE}/__autodom_dialog__?${id}`, documentOf(1));
  await settle();
  assert.deepEqual([copy.done, page.done], [true, false]);
  await answer(true);
  await assert.rejects(answer(true), /No dialog is showing/);
});

test("a tab holds 5 dialogs, all tabs together 50; the others are native", async () => {
  const { open, own } = await dialogs();
  const states = [];
  for (let i = 0; i < 7; i++) states.push(await open(1, {}, { frameId: i }));
  assert.deepEqual(states.map((s) => s.done), [false, false, false, false, false, true, true]);
  let held = 5;
  for (let tabId = 10; tabId < 25; tabId++) {
    own.add(tabId);
    for (let i = 0; i < 4; i++) held += (await open(tabId, {}, { frameId: i })).done ? 0 : 1;
  }
  assert.equal(held, 50);
});

test("dialog data is text of a limited length, and an unknown type is no dialog", async () => {
  const { open, events } = await dialogs();
  await open(1, { type: "prompt", message: "x".repeat(50000), defaultPrompt: { toString: "no" } });
  const [, , params] = events[0];
  assert.equal(params.message.length, 10000);
  assert.equal(typeof params.defaultPrompt, "string");
  const odd = await open(1, { type: "beforeunload" });
  assert.equal(odd.done, true);
});

// ─── Nothing stays held ──────────────────────────────────────

test("closing the tab, leaving the page or removing the frame lets go", async () => {
  for (const [name, frameId, change] of [
    ["tab closed", 0, ({ chrome }) => chrome.tabs.onRemoved.fire(1)],
    ["page left", 0, ({ chrome }) => chrome.webNavigation.onCommitted.fire({ tabId: 1, frameId: 0, documentId: "new" })],
    ["page of the frame left", 7, ({ chrome }) => chrome.webNavigation.onCommitted.fire({ tabId: 1, frameId: 0, documentId: "new" })],
    ["frame left", 7, ({ chrome }) => chrome.webNavigation.onCommitted.fire({ tabId: 1, frameId: 7, documentId: "new" })],
  ]) {
    const env = await dialogs();
    const page = await env.open(1, {}, { frameId });
    // Events about something else change nothing.
    env.chrome.tabs.onRemoved.fire(3);
    env.chrome.webNavigation.onCommitted.fire({ tabId: 3, frameId: 0, documentId: "new" });
    env.chrome.webNavigation.onCommitted.fire({ tabId: 1, frameId: 99, documentId: "new" });
    env.chrome.webNavigation.onCommitted.fire({ tabId: 1, frameId, documentId: `doc-1-${frameId}` });
    await settle();
    assert.equal(page.done, false, name);
    env.gone.add(1);
    change(env);
    await settle();
    assert.equal(page.done, true, name);
    // The hook's last words from the page that is gone must not count as a new dialog.
    await env.time.pass(100);
    assert.equal(env.time.pending(), 0, `${name}: a timer is left`);
    assert.equal(env.events.filter((e) => e[1] === "Opening").length, 1, name);
    // With the tab, its attachment is gone too, and with that its events.
    assert.equal(env.events[1]?.[1], name === "tab closed" ? undefined : "Closed", name);
  }
});

test("the hook ends its call by itself (the frame was removed): the request is let go", async () => {
  const { open, documentOf, fire, events } = await dialogs();
  const page = await open(1, {}, { frameId: 7 });
  const [id] = documentOf(1, 7).waiting.keys();
  fire(documentOf(1, 7), { type: "AUTODOM_DIALOG_CLOSED", id });
  await settle();
  assert.equal(page.done, true);
  assert.equal(events.at(-1)[1], "Closed");
});

test("a held request that ends by itself is let go, and so is its dialog", async () => {
  const { open, chrome, events } = await dialogs();
  const page = await open(1, {}, { frameId: 7 });
  chrome.webRequest.onErrorOccurred.fire({ tabId: 1, requestId: "another" });
  assert.equal(events.length, 1);
  chrome.webRequest.onErrorOccurred.fire({ tabId: 1, requestId: page.requestId });
  await settle();
  assert.deepEqual([page.done, events.at(-1)[1]], [true, "Closed"]);
});

test("a dialog of a removed frame is neither reported nor answered", async () => {
  for (const kind of ["open", "openBlocked"]) {
    const env = await dialogs();
    await env[kind](1);
    await env.time.pass(100);
    assert.equal(await env.browser.isDialogOpen(1), true, kind);
    env.gone.add(1);
    assert.equal(await env.browser.isDialogOpen(1), false, kind);
    assert.equal(env.events.at(-1)[1], "Closed", kind);
    await assert.rejects(env.answer(true), /No dialog is showing/, kind);
  }
});

test("the add-on goes away: every held request is ended first, and none is held after", async () => {
  const { open, unload } = await dialogs();
  const pages = [await open(1), await open(1, {}, { frameId: 7 })];
  unload();
  pages.push(await open(1));
  assert.deepEqual(pages.map((page) => [page.done, page.reply]), Array(3).fill([true, { cancel: true }]));
});

test("a request still being looked at when the add-on goes away is ended too", async () => {
  // Waiting for the page.
  const { stuck, request, documentOf, unload } = await dialogs();
  stuck.add(1);
  const looked = request(`${SITE}/__autodom_dialog__?x`, documentOf(1));
  await settle();
  assert.equal(looked.done, false);
  unload();
  await settle();
  assert.deepEqual([looked.done, looked.reply], [true, { cancel: true }]);
  // Waiting for the settings, in a background page that has only just started.
  const early = await dialogs({ linked: false, watch: false, slowStart: true });
  const first = early.request(`${SITE}/__autodom_dialog__?x`, early.documentOf(1));
  await settle();
  assert.equal(first.done, false);
  early.unload();
  await settle();
  assert.equal(first.done, true);
});

// The agent was told of "Save draft?" in one frame while "Delete everything?" waits in another.
for (const [name, end, error] of [
  ["its frame is removed", ({ gone }) => gone.add("doc-1-7"), /is no longer open/],
  ["its frame goes to another page", ({ chrome, gone }) => gone.add("doc-1-7") && chrome.webNavigation.onCommitted.fire({ tabId: 1, frameId: 7, documentId: "new" }), /is no longer open/],
  ["its page's call ends", ({ save }) => save.close(), /is no longer open/],
  ["its request ends", ({ chrome, save }) => (save.ended = true) && chrome.webRequest.onErrorOccurred.fire({ tabId: 1, requestId: save.requestId }), /is no longer open/],
  ["nobody answers it for 5 minutes", async ({ time }) => {
    await time.pass(5 * 60 * 1000);
  }, /5 minutes/],
  ["the user takes the tab over", ({ browser }) => browser.takeoverChanged(1, true), /taken over/],
]) {
  test(`an answer goes only to the dialog that was reported: ${name}`, async () => {
    const env = await dialogs();
    const { open, browser, cdp, events } = env;
    env.save = await open(1, { message: "Save draft?" }, { frameId: 7 });
    browser.dialogReported(1, env.save.id);
    if (name.startsWith("nobody")) await env.time.pass(1000); // the other one has time left
    const other = await open(1, { message: "Delete everything?" }, { frameId: 8 });
    // The worker names the dialog when the call starts; it may go before the command comes.
    const dialogId = browser.dialogToAnswer(1);
    await end(env);
    await settle();
    await env.time.pass(0);
    for (const id of [dialogId, browser.dialogToAnswer(1)]) {
      const err = await cdp.sendCommand({ tabId: 1 }, "Page.handleJavaScriptDialog", { accept: true, dialogId: id }).then(() => assert.fail("answered"), (e) => e);
      assert.match(err.message, error);
      assert.equal(err.asIs, true);
      if (/no longer/.test(error)) {
        assert.match(err.message, /Nothing was answered\. .*Delete everything\?/, "it names the next one");
        assert.deepEqual([err.dialog.message, err.dialog.dialogId], ["Delete everything?", other.id]);
      }
    }
    assert.equal(other.answer?.accept, undefined);
    if (!/no longer/.test(error)) return;
    assert.equal(other.done, false);
    assert.equal(events.at(-1)[2].message, "Delete everything?");
    browser.dialogReported(1, other.id);
    await cdp.sendCommand({ tabId: 1 }, "Page.handleJavaScriptDialog", { accept: false, dialogId: browser.dialogToAnswer(1) });
    await other.over;
    assert.deepEqual(other.answer, { accept: false });
  });
}

test("once a dialog of a tab was named, none is answered without having been named", async () => {
  const { open, browser, cdp } = await dialogs();
  const answer = (accept = true) =>
    cdp.sendCommand({ tabId: 1 }, "Page.handleJavaScriptDialog", { accept, dialogId: browser.dialogToAnswer(1) }).then(() => "answered", (e) => e.message);
  const first = await open(1, { message: "Save draft?" });
  browser.dialogReported(1, first.id);
  first.close();
  await settle();
  for (let i = 0; i < 2; i++) assert.match(await answer(), /is no longer open\. Nothing was answered\. No other dialog is open/);
  for (const message of ["Delete everything?", "Really?"]) {
    const page = await open(1, { message });
    // Refused, with its name, until a reply with that name has left.
    for (let i = 0; i < 2; i++) assert.match(await answer(), new RegExp(`Nothing was answered\\. .*${message.replace("?", "\\?")}`));
    browser.dialogReported(1, page.id);
    assert.equal(page.done, false);
    assert.equal(await answer(false), "answered");
    await page.over;
    assert.deepEqual(page.answer, { accept: false });
  }
  // One that a tool has named needs no second call.
  browser.dialogReported(1, (await open(1, { message: "Third?" })).id);
  assert.equal(await answer(), "answered");
});

test("a tool that names a dialog which has just gone does not clear what was named before", async () => {
  const { open, browser, cdp } = await dialogs();
  const first = await open(1, { message: "Save draft?" });
  browser.dialogReported(1, first.id);
  first.close();
  await settle();
  browser.dialogReported(1, first.id);
  browser.dialogNotReported(1, first.id); // whatever became of its reply
  const page = await open(1, { message: "Delete everything?" });
  await assert.rejects(cdp.sendCommand({ tabId: 1 }, "Page.handleJavaScriptDialog", { accept: true, dialogId: browser.dialogToAnswer(1) }), /Nothing was answered/);
  assert.equal(page.done, false);
});

test("what was named is forgotten when the tab is given back, and with the tab", async () => {
  const { open, browser, giveBack } = await dialogs({ mode: "always", owned: [], adopted: [1] });
  const page = await open(1, { message: "Save draft?" });
  browser.dialogReported(1, page.id);
  const id = browser.dialogToAnswer(1);
  assert.ok(id);
  page.close();
  await settle();
  await giveBack(1);
  assert.equal(browser.dialogToAnswer(1), undefined);
  const { open: openOwn, browser: own, chrome: ownChrome } = await dialogs();
  const other = await openOwn(1, { message: "Save draft?" });
  own.dialogReported(1, other.id);
  other.close();
  await settle();
  assert.ok(own.dialogToAnswer(1), "kept while the session has the tab");
  ownChrome.tabs.onRemoved.fire(1);
  assert.equal(own.dialogToAnswer(1), undefined);
});

test("what one caller was told is not taken for what another one on the tab knows", async () => {
  const { open, browser, cdp } = await dialogs();
  const first = await open(1, { message: "Save draft?" });
  browser.dialogReported(1, first.id, "ses_a");
  const toldToA = browser.dialogToAnswer(1, "ses_a");
  first.close();
  await settle();
  assert.equal(browser.dialogToAnswer(1, "ses_a"), toldToA, "the caller itself stays bound to it");
  const page = await open(1, { message: "Delete everything?" });
  // B has heard of neither: it is told of this one, and answers it with its next call.
  const early = cdp.sendCommand({ tabId: 1 }, "Page.handleJavaScriptDialog", { accept: true, dialogId: browser.dialogToAnswer(1, "ses_b"), clientId: "ses_b" });
  await assert.rejects(early, /^Error: Nothing was answered\. A dialog is open that has not been reported yet: confirm "Delete everything\?"/);
  browser.dialogReported(1, page.id, "ses_b");
  await cdp.sendCommand({ tabId: 1 }, "Page.handleJavaScriptDialog", { accept: false, dialogId: browser.dialogToAnswer(1, "ses_b"), clientId: "ses_b" });
  await page.over;
  assert.deepEqual(page.answer, { accept: false });
  assert.notEqual(browser.dialogToAnswer(1, "ses_b"), toldToA, "and what B answered is B's");
  assert.ok(browser.dialogToAnswer(1, "ses_b"));
});

test("with dialogWatch off, a watched tab keeps its hook on the next page", async () => {
  const { chrome, injected, setMode } = await dialogs({ mode: "off" });
  injected.length = 0;
  chrome.webNavigation.onCommitted.fire({ tabId: 1, frameId: 0, documentId: "next" });
  chrome.webNavigation.onCommitted.fire({ tabId: 2, frameId: 0, documentId: "next" });
  await settle();
  assert.deepEqual(injected.map((i) => [i.target.tabId, i.files[0]]), [[1, "firefox/dialog-hook.js"]]);
  // Otherwise the registered scripts do it.
  await setMode("owned");
  injected.length = 0;
  chrome.webNavigation.onCommitted.fire({ tabId: 1, frameId: 0, documentId: "third" });
  await settle();
  assert.deepEqual(injected, []);
});

test("a page that has its answer but cannot go on yet: an error that says so", async () => {
  const { open, answer, time } = await dialogs();
  const page = await open(1, {}, { stillWaiting: true });
  const reply = answer(true).then(() => "success", (err) => err.message);
  await settle();
  await time.pass(1000);
  assert.match(await reply, /has the answer but is still waiting.*another open dialog/);
  assert.deepEqual(page.answer, { accept: true });
});

test("a page that runs no script holds nothing up for longer than a second", async () => {
  const env = await dialogs();
  const held = await env.open(1);
  env.stuck.add(1);
  const reply = env.answer(true).then(() => "success", (err) => err.message);
  const other = env.request(`${SITE}/__autodom_dialog__?x`, env.documentOf(1));
  await settle();
  await env.time.pass(1000);
  assert.match(await reply, /went away/);
  await settle();
  assert.deepEqual([held.done, other.done], [true, true]);
});

test("a tab whose page has its own functions is not watched: nobody would report them", async () => {
  const { cdp, hooked, injected, own } = await dialogs();
  own.add(3);
  injected.length = 0;
  hooked.push(null, false); // not there yet, then nothing to wrap
  await cdp.attach({ tabId: 3 });
  await assert.rejects(cdp.sendCommand({ tabId: 3 }, "Page.enable"), /own functions/);
  assert.deepEqual(injected.map((i) => [i.files[0], i.world]), [["firefox/dialog-hook.js", undefined], ["firefox/dialog-page.js", "MAIN"], ["firefox/dialog-hook.js", undefined]]);
});

test("an answer that no longer finds its page is an error", async () => {
  const { open, documentOf, answer } = await dialogs();
  const page = await open(1);
  documentOf(1).waiting.clear();
  await assert.rejects(answer(true), /went away before it got the answer/);
  await settle();
  assert.equal(page.done, true);
});

// ─── The hook in the pages ───────────────────────────────────

test("the hook is registered only while linked and dialogWatch is not off", async () => {
  const { browser, registered, setMode, injected } = await dialogs({ linked: false, watch: false });
  const there = () => [...registered.values()];
  assert.deepEqual(there(), []);
  browser.linkChanged(true);
  await settle();
  const everywhere = { matches: ["<all_urls>"], allFrames: true, matchOriginAsFallback: true, runAt: "document_start", persistAcrossSessions: false };
  assert.deepEqual(there(), [
    { id: "autodom-dialog-hook", js: ["firefox/dialog-hook.js"], ...everywhere },
    { id: "autodom-dialog-page", js: ["firefox/dialog-page.js"], world: "MAIN", ...everywhere },
  ]);
  // AutoDOM's own tabs that loaded before.
  assert.deepEqual(injected, [{ target: { tabId: 1, allFrames: true }, files: ["firefox/dialog-hook.js"] }]);
  await setMode("off");
  assert.deepEqual(there(), []);
  await setMode("owned");
  assert.equal(there().length, 2);
  browser.linkChanged(false);
  browser.linkChanged(true);
  browser.linkChanged(false);
  await settle();
  assert.deepEqual(there(), [], "the last word counts");
});

test("the hook stays only in AutoDOM's tabs and in tabs it watches", async () => {
  const { fire, documentOf, cdp } = await dialogs();
  const asks = (tabId) => fire(documentOf(tabId), { type: "AUTODOM_DIALOG_HOOK" });
  assert.equal(await asks(1), true);
  assert.equal(await asks(2), false);
  await cdp.attach({ tabId: 2 });
  await cdp.sendCommand({ tabId: 2 }, "Page.enable");
  assert.equal(await asks(2), true);
});

test("a tab that AutoDOM's page opened is hooked at once, one the user may have opened only with always", async () => {
  for (const [mode, asIs, hooked] of [["owned", false, true], ["owned", true, false], ["always", true, true]]) {
    const { fire, documentOf } = await dialogs({ mode });
    assert.equal(await fire(documentOf(7), { type: "AUTODOM_DIALOG_HOOK" }, { openerTabId: 1, asIs }), hooked, `${mode} ${asIs}`);
  }
});

// A page and the add-on's own world, apart as in Firefox: exportFunction returns a
// wrapper that is not the object the page gets, and die() kills what the page holds
// of the add-on.
function hookedPage({ answer = null, origin = SITE, frame = null, event: current = undefined, reply, before = "" } = {}) {
  const shown = [];
  const asked = [];
  const messages = [];
  const page = vm.createContext({ console });
  vm.runInContext("var window = globalThis; window.window = window; window.top = window; window.document = {};", page);
  for (const [name, value] of [["alert", undefined], ["confirm", true], ["prompt", "native text"]]) {
    page.__native = (self, args) => {
      if (self != null && self !== page.window) throw vm.runInContext(`new TypeError("not a Window")`, page);
      shown.push([name, ...args]);
      return value;
    };
    vm.runInContext(`{ const run = __native; window.${name} = { ${name}(...args) { return run(this, args.map((a) => "".concat(a))); } }.${name}; Object.defineProperty(${name}, "length", { value: 0 }); }`, page);
  }
  delete page.__native;
  const browserOwn = new Set([page.alert, page.confirm, page.prompt]);
  vm.runInContext(before, page);

  let dead = false;
  const toPage = (fn) => {
    page.__fn = (...args) => {
      if (dead) throw vm.runInContext(`new TypeError("can't access dead object")`, page);
      return fn(...args);
    };
    const made = vm.runInContext("((fn) => function (...args) { return fn(...args); })(__fn)", page);
    delete page.__fn;
    return made;
  };
  const addon = vm.createContext({ console });
  vm.runInContext("var window = globalThis;", addon);
  // String() of the browser's functions, as Firefox gives it.
  addon.__own = (fn) => browserOwn.has(fn);
  vm.runInContext(`{ const own = __own; const { toString } = Function.prototype; Function.prototype.toString = function () { return own(this) ? "function " + this.name + "() {\\n    [native code]\\n}" : toString.call(this); }; }`, addon);
  Object.assign(addon, {
    wrappedJSObject: page.window, origin, event: current, frameElement: frame, crypto: { getRandomValues: (a) => crypto.getRandomValues(a) },
    exportFunction(fn, target, { defineAs } = {}) {
      const made = toPage(fn);
      if (defineAs) target[defineAs] = made;
      return { wrappedJSObject: made };
    },
    cloneInto(value) {
      if (Array.isArray(value)) return vm.runInContext("(...items) => items", page)(...value);
      return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, typeof v === "function" ? toPage(v) : v]));
    },
    chrome: { runtime: { sendMessage: async (m) => (messages.push(plain(m)), reply?.(m)) } },
    XMLHttpRequest: class {
      open(method, url, async) {
        this.url = url;
        assert.deepEqual([method, async], ["GET", false]);
      }
      send() {
        asked.push(this.url);
        const id = this.url.split("?")[1];
        asked.dialog = plain(addon.__autodomDialogs.read(id));
        if (answer) addon.__autodomDialogs.answer(id, answer);
        throw new Error("NetworkError");
      }
    },
  });
  addon.parent = addon.window;
  const own = { alert: page.alert, confirm: page.confirm, prompt: page.prompt };
  const load = () => {
    const there = vm.runInContext(source("firefox/dialog-hook.js"), addon);
    if (there === null) vm.runInContext(source("firefox/dialog-page.js"), page);
    return vm.runInContext(source("firefox/dialog-hook.js"), addon);
  };
  const hooked = load();
  return { page, shown, asked, messages, own, load, hooked, run: (js) => vm.runInContext(js, page), unhook: () => addon.__autodomDialogs.unhook(), die: () => (dead = true) };
}

test("the page gets the values the browser's own functions give", () => {
  const accepted = hookedPage({ answer: { accept: true } });
  assert.equal(accepted.hooked, true);
  assert.equal(accepted.run("alert('a')"), undefined);
  assert.equal(accepted.run("confirm('a')"), true);
  assert.equal(accepted.run("prompt('a')"), "");
  assert.equal(accepted.run("prompt('a', 'def')"), "def");
  assert.equal(accepted.run(`prompt('a', "d".repeat(20000)).length`), 20000);
  assert.equal(hookedPage({ answer: { accept: true, text: "Ada" } }).run("prompt('a', 'def')"), "Ada");
  const dismissed = hookedPage({ answer: { accept: false } });
  assert.deepEqual([dismissed.run("alert('a')"), dismissed.run("confirm('a')"), dismissed.run("prompt('a', 'def')")], [undefined, false, null]);
  assert.deepEqual(accepted.shown, []);
  assert.deepEqual(accepted.messages.map((m) => m.type).slice(-1), ["AUTODOM_DIALOG_CLOSED"], "and the add-on hears that the page goes on");
});

test("name, length and keys are the browser's, and nothing is left on the page", () => {
  const { run, own, page } = hookedPage();
  for (const name of ["alert", "confirm", "prompt"]) {
    assert.notEqual(page[name], own[name]);
    assert.deepEqual([page[name].name, page[name].length, Reflect.ownKeys(page[name])], [name, 0, Reflect.ownKeys(own[name])]);
  }
  assert.equal(run("Object.getOwnPropertyNames(window).filter((n) => /autodom/i.test(n)).length"), 0);
});

test("the texts are converted as the browser converts them", () => {
  for (const [call, message, defaultPrompt = ""] of [
    ["alert()", ""],
    ["alert(undefined)", "undefined"],
    ["confirm()", ""],
    ["confirm(undefined)", ""],
    ["prompt(undefined, undefined)", ""],
    ["prompt(null, null)", "null", "null"],
    ["prompt(1, [2, 3])", "1", "2,3"],
    ["confirm({ toString: () => 'obj' })", "obj"],
  ]) {
    const { run, asked } = hookedPage({ answer: { accept: true } });
    run(call);
    assert.deepEqual([asked.dialog.message, asked.dialog.defaultPrompt], [message, defaultPrompt], call);
  }
});

test("errors are the page's own, and convert nothing twice", () => {
  const { run, asked } = hookedPage({ answer: { accept: true } });
  assert.equal(run("try { confirm(Symbol('x')) } catch (e) { e instanceof TypeError }"), true);
  assert.equal(run("var n = 0; try { confirm({ toString() { n++; throw new RangeError('boom') } }) } catch (e) { e.message + n }"), "boom1");
  assert.equal(run("try { new confirm('x') } catch (e) { e instanceof TypeError }"), true);
  assert.equal(run("try { confirm.call({}, 'x') } catch (e) { e.message }"), "not a Window");
  assert.deepEqual(asked, []);
});

test("the address says nothing about the dialog", () => {
  const { run, asked } = hookedPage({ answer: { accept: true } });
  run("prompt('secret question', 'secret default')");
  assert.match(asked[0], /^https:\/\/shop\.test\/__autodom_dialog__\?[0-9a-f]{32}$/);
});

test("without an answer the browser's own dialog opens, and the add-on hears of it", () => {
  for (const [name, options, requests] of [
    ["not wanted", {}, 1],
    ["no origin to ask on", { origin: "null" }, 0],
  ]) {
    const { run, shown, asked, messages } = hookedPage(options);
    messages.length = 0;
    assert.equal(run("prompt({ toString: () => 'q' }, 'd')"), "native text", name);
    assert.deepEqual(shown, [["prompt", "q", "d"]], name);
    assert.equal(asked.length, requests, name);
    const [native, closed] = messages;
    assert.deepEqual(native, { type: "AUTODOM_DIALOG_NATIVE", id: native.id, dialog: { type: "prompt", message: "q", defaultPrompt: "d" } }, name);
    assert.deepEqual(closed, { type: "AUTODOM_DIALOG_CLOSED", id: native.id }, name);
  }
});

test("where the browser shows no dialog, the hook asks for none", () => {
  const frame = (tokens) => ({ hasAttribute: () => true, sandbox: { contains: (t) => tokens.includes(t) } });
  for (const [name, options, asks] of [
    ["the page is being left", { event: { type: "beforeunload" } }, 0],
    ["another event", { event: { type: "click" } }, 1],
    ["a sandbox without modals", { frame: frame(["allow-scripts"]) }, 0],
    ["a sandbox with modals", { frame: frame(["allow-scripts", "allow-modals"]) }, 1],
  ]) {
    const { run, asked, shown } = hookedPage(options);
    run("confirm('x')");
    assert.deepEqual([asked.length, shown.length], [asks, 1], name);
  }
});

const keep = (value) => ({ reply: (m) => (m.type === "AUTODOM_DIALOG_HOOK" ? value : undefined) });

test("a page the hook is not for gets its own functions back; what it put there itself stays", async () => {
  const mine = hookedPage(keep(true));
  await settle();
  assert.notEqual(mine.page.confirm, mine.own.confirm);
  const other = hookedPage(keep(false));
  other.run("window.alert = function mine() {}; window.saved = confirm");
  await settle();
  assert.equal(other.page.confirm, other.own.confirm);
  assert.equal(other.run("alert.name"), "mine");
  // A function the page has saved asks nothing any more.
  assert.equal(other.run("saved('x')"), true);
  assert.deepEqual([other.asked, other.shown], [[], [["confirm", "x"]]]);
  // Asked for again, once AutoDOM watches the tab.
  assert.equal(other.load(), true);
  assert.notEqual(other.page.confirm, other.own.confirm);
  assert.equal(other.run("alert.name"), "mine");
});

test("the add-on goes away: the page's functions are the browser's again, a saved one too", () => {
  const { run, die, shown, asked } = hookedPage({ answer: { accept: false } });
  run("window.saved = prompt");
  die();
  assert.deepEqual([run("alert('a')"), run("confirm('b')"), run("saved('c', 'd')")], [undefined, true, "native text"]);
  assert.deepEqual(shown, [["alert", "a"], ["confirm", "b"], ["prompt", "c", "d"]]);
  assert.deepEqual(asked, []);
  // Only that error is caught, never one of the page's.
  assert.equal(run("try { confirm({ toString() { throw new RangeError('boom') } }) } catch (e) { e.message }"), "boom");
});

test("a page that has its own functions already keeps them, and the hook says it is not there", () => {
  const { hooked, run, asked } = hookedPage({ before: "for (const n of ['alert', 'confirm', 'prompt']) window[n] = () => 'mine'" });
  assert.equal(hooked, false);
  assert.equal(run("confirm('x')"), "mine");
  assert.deepEqual(asked, []);
});

// ─── "Leave this page?" ──────────────────────────────────────

const leaveEvent = (asks) => ({ isTrusted: true, defaultPrevented: asks, returnValue: "" });

test("a page that asks before it is left: an error, at once", async () => {
  const { browser, documentOf } = await dialogs();
  const d = documentOf(1);
  d.active = true;
  const reply = browser.leavePage("close_tab", 1, () => {
    for (const fn of [...d.listeners]) fn(leaveEvent(true));
    return new Promise(() => {}); // Firefox waits for the user
  });
  const { error } = plain(await reply);
  assert.match(error, /^close_tab is not possible in Firefox: \S.*only the user can answer/);
  assert.equal(d.listeners.length, 0);
});

test("a page that asks nothing, or that the user never touched, is left as usual", async () => {
  for (const [active, asks] of [[true, false], [false, true]]) {
    const { browser, documentOf } = await dialogs();
    const d = documentOf(1);
    d.active = active;
    const reply = await browser.leavePage("navigate", 1, async () => {
      for (const fn of [...d.listeners]) fn(leaveEvent(asks));
      return "left";
    });
    assert.equal(reply, "left");
  }
});

test("leaving waits only a moment for a page that says nothing, and passes failures on", async () => {
  const { browser, documentOf, time } = await dialogs();
  documentOf(1);
  const reply = browser.leavePage("navigate", 1, async () => "left");
  await settle();
  await time.pass(500);
  assert.equal(await reply, "left");
  assert.equal(await browser.leavePage("navigate", 5, async () => "no page there"), "no page there");
  await assert.rejects(browser.leavePage("navigate", 5, async () => Promise.reject(new Error("no tab"))), /no tab/);
});

// ─── Under the real worker ───────────────────────────────────

async function firefox({ local, scriptMs = 0 } = {}) {
  const page = {}; // duringClick(): what the click does, before it returns
  let pages;
  const sw = await ready({ gecko: true, local, setup: (chrome) => {
    const { executeScript } = chrome.scripting ?? {};
    pages = addPages(chrome);
    const own = chrome.scripting.executeScript;
    chrome.scripting.executeScript = async (spec) => {
      const ours = spec.files?.[0].startsWith("firefox/") || ["_readDialog", "_answerDialog", "_watchLeave", "_removeHook"].includes(spec.func?.name);
      if (spec.func?.name === "_pageWfObserveAct") await page.duringClick?.();
      if (ours && scriptMs) await new Promise((r) => setTimeout(r, scriptMs));
      return ours ? own(spec) : executeScript(spec);
    };
  } });
  sw.run("AutoDOMTabGroup.isOwnedByAnyClient = (id) => id === 1; AutoDOMBrowser.linkChanged(true)");
  await settle();
  return { sw, page, ...pages };
}

test("handle_dialog answers, and other tools say a dialog is open meanwhile", async () => {
  const { sw, open } = await firefox();
  await sw.tool("click", { selector: "#go" }); // from here on AutoDOM watches the tab
  const page = await open(1, { message: "Delete this lead?" });
  const blocked = (await sw.tool("get_page_info", {})).result;
  assert.equal(blocked.error, "DIALOG_OPEN");
  assert.equal(blocked.dialog.message, "Delete this lead?");
  assert.match(blocked.hint, /Call handle_dialog/);
  const { result } = await sw.tool("handle_dialog", { action: "dismiss" });
  assert.deepEqual([result.success, result.dialog.type], [true, "confirm"]);
  await page.over;
  assert.deepEqual(page.answer, { accept: false });
  assert.notEqual((await sw.tool("get_page_info", {})).result.error, "DIALOG_OPEN");
});

test("a dialog only the user can answer: said so by the other tools, and an error from handle_dialog", async () => {
  const { sw, openBlocked } = await firefox();
  await sw.tool("click", { selector: "#go" });
  await openBlocked(1, { message: "strict?" });
  await new Promise((r) => setTimeout(r, 150));
  const blocked = (await sw.tool("get_page_info", {})).result;
  assert.equal(blocked.error, "DIALOG_OPEN");
  assert.match(blocked.hint, /Only the user can answer it \(.*security policy/);
  assert.deepEqual(Object.keys(blocked.dialog), ["type", "message"], "no field that Chromium does not have");
  const { result } = await sw.tool("handle_dialog", { action: "accept" });
  assert.match(result.error, /^handle_dialog is not possible in Firefox: \S/);
  assert.equal(result.success, undefined);
});

test("a dialog whose text says value = … is told word for word and counts as reported", async () => {
  const text = "Set value = 3 for all rows?";
  const { sw, open } = await firefox();
  await sw.tool("click", { selector: "#go" });
  const first = await open(1, { message: text }, { frameId: 7 });
  assert.equal((await sw.tool("get_page_info", {})).result.dialog.message, text);
  first.close();
  await settle();
  const other = await open(1, { message: "Delete everything?" }, { frameId: 8 });
  assert.match((await sw.tool("handle_dialog", { action: "accept" })).result.error, /Nothing was answered\. .*Delete everything\?/);
  assert.equal(other.done, false);
  other.close();
  await settle();
  const again = await open(1, { message: text }, { frameId: 9 });
  assert.ok((await sw.tool("handle_dialog", { action: "accept" })).result.error.endsWith(`"${text}".`));
  assert.equal((await sw.tool("handle_dialog", { action: "accept" })).result.success, true);
  await again.over;
  assert.deepEqual(again.answer, { accept: true });
});

test("handle_dialog never answers a dialog in place of the reported one, and never says it did", async () => {
  for (const [name, end] of [
    ["frame removed", ({ gone }) => gone.add("doc-1-7")],
    ["frame left", ({ sw, gone }) => gone.add("doc-1-7") && sw.chrome.webNavigation.onCommitted.fire({ tabId: 1, frameId: 7, documentId: "new" })],
    ["call ended", ({ save }) => save.close()],
  ]) {
    const env = await firefox();
    const { sw, open } = env;
    await sw.tool("click", { selector: "#go" });
    env.save = await open(1, { type: "prompt", message: "Save draft?", defaultPrompt: "draft" }, { frameId: 7 });
    const other = await open(1, { type: "prompt", message: "Delete everything?" }, { frameId: 8 });
    assert.equal((await sw.tool("get_page_info", {})).result.dialog.message, "Save draft?");
    end(env);
    await settle();
    const { result } = await sw.tool("handle_dialog", { action: "accept" });
    assert.equal(result.success, undefined, name);
    assert.match(result.error, /^The dialog that was reported is no longer open\. Nothing was answered\. .*Delete everything\?/, name);
    assert.equal(other.done, false, name);
    assert.equal((await sw.tool("get_page_info", {})).result.dialog.message, "Delete everything?", name);
    const second = (await sw.tool("handle_dialog", { action: "dismiss" })).result;
    assert.deepEqual([second.success, second.dialog.message], [true, "Delete everything?"], name);
    await other.over;
    assert.deepEqual(other.answer, { accept: false }, name);
  }
});

test("the whole tab goes to another page: its dialog is not answered in place of the reported one", async () => {
  for (const frameId of [0, 7]) {
    const { sw, open, now, gone } = await firefox();
    await sw.tool("click", { selector: "#go" });
    const old = await open(1, { message: "Save draft?" }, { frameId });
    assert.equal((await sw.tool("get_page_info", {})).result.dialog.message, "Save draft?");
    now.set("1-0", "next");
    gone.add("doc-1-7"); // its frames go with it
    sw.chrome.webNavigation.onCommitted.fire({ tabId: 1, frameId: 0, documentId: "next" });
    await settle();
    assert.equal(old.done, true);
    const page = await open(1, { message: "Delete everything?" }, { documentId: "next" });
    const { result } = await sw.tool("handle_dialog", { action: "accept" });
    assert.match(result.error, /^The dialog that was reported is no longer open\. Nothing was answered\. .*Delete everything\?/, `frame ${frameId}`);
    assert.equal(page.done, false);
    assert.equal((await sw.tool("handle_dialog", { action: "dismiss" })).result.dialog.message, "Delete everything?");
    await page.over;
    assert.deepEqual(page.answer, { accept: false });
  }
});

test("an extra answer in between does not open the way to an unreported dialog", async () => {
  for (const first of ["gone", "answered"]) {
    const { sw, open } = await firefox();
    await sw.tool("click", { selector: "#go" });
    const page = await open(1, { message: "Save draft?" });
    assert.equal((await sw.tool("get_page_info", {})).result.dialog.message, "Save draft?");
    if (first === "gone") page.close();
    else assert.equal((await sw.tool("handle_dialog", { action: "accept" })).result.success, true);
    await settle();
    assert.match((await sw.tool("handle_dialog", { action: "accept" })).result.error, /No other dialog is open/);
    const other = await open(1, { message: "Delete everything?" });
    assert.match((await sw.tool("handle_dialog", { action: "accept" })).result.error, /Nothing was answered\. .*Delete everything\?/, first);
    assert.equal(other.done, false);
    assert.equal((await sw.tool("handle_dialog", { action: "accept" })).result.dialog.message, "Delete everything?");
  }
});

test("in a tab that was not watched, the reply names the dialog it answered, as for a watched one", async () => {
  const replies = [];
  for (const watched of [true, false]) {
    const { sw, open } = await firefox();
    if (watched) await sw.tool("click", { selector: "#go" });
    await open(1, { type: "prompt", message: "m".repeat(600), defaultPrompt: "d".repeat(300) });
    const { result } = await sw.tool("handle_dialog", { action: "accept" });
    replies.push(plain(result));
  }
  assert.deepEqual([replies[0].success, replies[0].dialog.message.length, replies[0].dialog.default_prompt.length], [true, 500, 200]);
  assert.deepEqual(replies[1], replies[0]);
});

test("a second answer does not go to a dialog the agent has not heard of", async () => {
  const { sw, open } = await firefox();
  await sw.tool("click", { selector: "#go" });
  await open(1, { message: "Save draft?" }, { frameId: 7 });
  const other = await open(1, { message: "Delete everything?" }, { frameId: 8 });
  assert.equal((await sw.tool("handle_dialog", { action: "accept" })).result.dialog.message, "Save draft?");
  await settle();
  const again = (await sw.tool("handle_dialog", { action: "accept" })).result;
  assert.match(again.error, /Nothing was answered\. .*Delete everything\?/);
  assert.equal(other.done, false);
  assert.equal((await sw.tool("handle_dialog", { action: "dismiss" })).result.dialog.message, "Delete everything?");
  await other.over;
  assert.deepEqual(other.answer, { accept: false });
});

test("a click's own report of a dialog counts as well", async () => {
  const env = await firefox();
  const { sw, page, open, gone } = env;
  page.duringClick = async () => {
    await open(1, { message: "Save draft?" }, { frameId: 7 });
    await new Promise(() => {}); // the page waits in its dialog
  };
  const { result } = await sw.tool("click", { selector: "#go" });
  assert.equal(result.page_changes?.dialog?.message, "Save draft?");
  const other = await open(1, { message: "Delete everything?" }, { frameId: 8 });
  gone.add("doc-1-7");
  assert.match((await sw.tool("handle_dialog", { action: "accept" })).result.error, /no longer open/);
  assert.equal(other.done, false);
  await sw.tool("handle_dialog", { action: "dismiss" }); // a dialog left open has a timer of 5 minutes
});

test("the next dialog of the page is not lost when the first one is answered", async () => {
  // Slower than a timer of 0 ms, as in the browser.
  const { sw, open } = await firefox({ scriptMs: 20 });
  await sw.tool("click", { selector: "#go" });
  const wait = () => new Promise((r) => setTimeout(r, 80));
  await open(1, { message: "one" });
  await wait();
  const second = await open(1, { message: "two" });
  await wait();
  assert.equal((await sw.tool("handle_dialog", { action: "accept" })).result.dialog.message, "one");
  await wait();
  assert.equal((await sw.tool("get_page_info", {})).result.dialog?.message, "two");
  await sw.tool("handle_dialog", { action: "accept" });
  await second.over;
  assert.deepEqual(second.answer, { accept: true });
});

test("the user's takeover hands an open dialog to the user", async () => {
  const { sw, open } = await firefox();
  const page = await open(1);
  assert.equal(page.done, false);
  await sw.run("_setTakeover(1, true)");
  await settle();
  assert.deepEqual([page.done, page.answer], [true, null]);
});

// ─── A dialog is named when the agent gets the reply ─────────

const send = (sw, message) => sw.run(`_onWsConn_${message.type}(${JSON.stringify(message)})`);
const UNREPORTED = 'Nothing was answered. A dialog is open that has not been reported yet: confirm "Delete everything?". Call handle_dialog again to answer it.';
const NEXT = 'The dialog that was reported is no longer open. Nothing was answered. Another one is open: confirm "Delete everything?".';
// "Save draft?" was named and is gone. The click that runs now, call "late", asks next.
async function namedThenClick({ tell = true } = {}) {
  const env = await firefox();
  const { sw, page, open } = env;
  await sw.tool("click", { selector: "#go" });
  if (tell) {
    const old = await open(1, { message: "Save draft?" });
    assert.equal((await sw.tool("get_page_info", {})).result.dialog.message, "Save draft?");
    old.close();
    await settle();
  }
  let ask;
  const asked = new Promise((r) => (ask = r));
  const clicked = new Promise((r) => (page.duringClick = () => (r(), asked.then(() => new Promise(() => {})))));
  void send(sw, { type: "TOOL_CALL", id: "late", clientId: "codex", tool: "click", params: { selector: "#all" }, timeoutMs: 5000 });
  await clicked;
  const reply = async () => {
    for (;;) {
      const found = sw.ws.sent.find((m) => m.id === "late");
      if (found) return found.result;
      await settle();
    }
  };
  return { ...env, reply, ask: async () => (ask(), (env.other = await open(1, { message: "Delete everything?" }))) };
}

test("a dialog that opens after its call was given up, or whose reply is taken back, is not named", async () => {
  for (const when of ["before", "after"]) {
    const { sw, ask, reply } = await namedThenClick();
    if (when === "before") await send(sw, { type: "TOOL_CANCEL", id: "late", reason: "client_cancelled" });
    const other = await ask();
    await reply();
    await settle();
    if (when === "after") await send(sw, { type: "TOOL_CANCEL", id: "late", reason: "not_delivered" });
    const { result } = await sw.tool("handle_dialog", { action: "accept" });
    assert.deepEqual(plain(result), { error: NEXT, dialog: { type: "confirm", message: "Delete everything?" } }, when);
    assert.equal(other.done, false, when);
    assert.equal((await sw.tool("handle_dialog", { action: "dismiss" })).result.dialog.message, "Delete everything?", when);
    await other.over;
    assert.deepEqual(other.answer, { accept: false }, when);
  }
});

test("after an answered dialog the refusal says that the next one was not reported yet, not that one is gone", async () => {
  const { sw, open, openBlocked } = await firefox();
  await sw.tool("click", { selector: "#go" });
  await open(1, { message: "Save draft?" });
  assert.equal((await sw.tool("handle_dialog", { action: "accept" })).result.success, true);
  await settle();
  const early = (await sw.tool("handle_dialog", { action: "accept" })).result;
  assert.deepEqual(plain(early), { error: "Nothing was answered. No other dialog is open." });
  const page = await open(1, { message: "Delete everything?" });
  const { result } = await sw.tool("handle_dialog", { action: "accept" });
  assert.deepEqual(plain(result), { error: UNREPORTED, dialog: { type: "confirm", message: "Delete everything?" } });
  assert.equal(page.done, false);
  assert.equal((await sw.tool("handle_dialog", { action: "dismiss" })).result.success, true);
  // One that only the user can answer: no call helps.
  await openBlocked(1, { message: "strict?" });
  await new Promise((r) => setTimeout(r, 150));
  assert.match((await sw.tool("handle_dialog", { action: "accept" })).result.error, /^Nothing was answered\. A dialog is open that has not been reported yet: confirm "strict\?"\. Only the user can answer it \(.*security policy.*\)\.$/);
});

test("the server is told when a dialog that a reply named has closed, not when it goes to the user", async () => {
  const frames = (sw) => {
    const [{ key }] = sw.ws.sent.filter((m) => m.type === "DIALOG_OPENED");
    return sw.ws.sent.flatMap((m) => {
      const about = (what) => [m.key === key || m.dialogState?.key === key ? what : `${what}, another key`];
      if (/^DIALOG_/.test(m.type)) return about(m.type.slice(7));
      return m.dialogState ? about(m.dialogState.open) : [];
    });
  };
  for (const [how, end, want] of [
    ["by the page", async ({ page }) => page.close(), ["CLOSED"]],
    ["answered", async ({ sw }) => sw.tool("handle_dialog", { action: "accept" }), ["CLOSED", false]],
    ["answered after its session had ended", async ({ sw }) => (await sw.run("AutoDOMFirefoxCdp.detach({ tabId: 1 })"), sw.run("_forgetDialogTab(1)"), sw.tool("handle_dialog", { action: "accept" })), ["CLOSED", false]],
    ["its tab closed", async ({ sw }) => sw.chrome.tabs.onRemoved.fire(1), ["CLOSED"]],
    ["the user takes over: the native dialog opens", async ({ sw }) => sw.run("_setTakeover(1, true)"), []],
  ]) {
    const { sw, open } = await firefox();
    await sw.tool("click", { selector: "#go" });
    const page = await open(1, { message: "Save draft?" });
    assert.equal((await sw.tool("get_page_info", {})).result.error, "DIALOG_OPEN");
    await end({ sw, page });
    await settle();
    assert.deepEqual(frames(sw), ["OPENED", true, ...want], how);
  }
});

test("a dialog that the agent never heard of is not called one that was reported", async () => {
  const { sw, open } = await firefox();
  await sw.tool("click", { selector: "#go" });
  const old = await open(1, { message: "Save draft?" });
  await sw.tool("get_page_info", {});
  old.close();
  await settle();
  // A script kept it to itself.
  await send(sw, { type: "TOOL_CANCEL", id: sw.ws.sent.filter((m) => m.type === "TOOL_RESULT").at(-1).id, reason: "not_delivered" });
  assert.deepEqual(plain((await sw.tool("handle_dialog", { action: "accept" })).result), { error: "Nothing was answered. No other dialog is open." });
  await open(1, { message: "Delete everything?" });
  assert.equal((await sw.tool("handle_dialog", { action: "accept" })).result.error, UNREPORTED);
  assert.equal((await sw.tool("handle_dialog", { action: "accept" })).result.success, true);
});

test("a refusal nobody got names nothing either; in a tab where nothing was named the first is answered", async () => {
  const { sw, ask, reply } = await namedThenClick();
  await send(sw, { type: "TOOL_CANCEL", id: "late" });
  const other = await ask();
  await reply();
  for (let i = 0; i < 2; i++) {
    assert.equal((await sw.tool("handle_dialog", { action: "accept" })).result.error, NEXT, `try ${i}`);
    await send(sw, { type: "TOOL_CANCEL", id: sw.ws.sent.filter((m) => m.type === "TOOL_RESULT").at(-1).id });
  }
  assert.equal(other.done, false);
  await sw.tool("handle_dialog", { action: "accept" });
  await sw.tool("handle_dialog", { action: "accept" });

  const fresh = await namedThenClick({ tell: false });
  await fresh.ask();
  await fresh.reply();
  await settle();
  await send(fresh.sw, { type: "TOOL_CANCEL", id: "late" });
  assert.equal((await fresh.sw.tool("handle_dialog", { action: "accept" })).result.dialog.message, "Delete everything?");
});

test("the reply names the dialog it was made for, also when another one is shown by then", async () => {
  const { sw, open, gone } = await firefox();
  await sw.tool("click", { selector: "#go" });
  await open(1, { message: "Save draft?" }, { frameId: 7 });
  const other = await open(1, { message: "Delete everything?" }, { frameId: 8 });
  // Between the result and its way out: the first dialog goes, the next one is shown.
  sw.run("globalThis.__compact = _compactBridgeToolResult; _compactBridgeToolResult = (r) => (__between(), __compact(r))");
  sw.ctx.__between = () => (gone.add("doc-1-7"), sw.chrome.webNavigation.onCommitted.fire({ tabId: 1, frameId: 7, documentId: "new" }));
  assert.equal((await sw.tool("get_page_info", {})).result.dialog.message, "Save draft?");
  sw.ctx.__between = () => {};
  await settle();
  assert.equal((await sw.tool("handle_dialog", { action: "accept" })).result.error, NEXT);
  assert.equal(other.done, false);
  await sw.tool("handle_dialog", { action: "dismiss" });
});

// Each turn is what the model answers; returns what it was sent before each.
async function chat(sw, turns) {
  const asked = [];
  sw.run("AutoDOMProviders").callOpenAI = async ({ messagesOverride }) => {
    asked.push(JSON.stringify(messagesOverride));
    const turn = turns.shift();
    if (turn instanceof Error) throw turn;
    return { response: "done", toolCalls: turn.map(([name, args = {}], i) => ({ id: `t${asked.length}-${i}`, name, arguments: JSON.stringify(args) })) };
  };
  sw.run("AutoDOMActionGate.requestDecision = async ({ toolName }) => (await globalThis.__gate?.(toolName), { allowed: true })");
  sw.ctx.__chat = { providerType: "openai", text: "go", context: {}, conversationHistory: [], initialTabId: 1, panelSurface: 1, attachments: [] };
  await sw.run("runAgentLoop(__chat)").catch(() => {});
  return asked;
}

test("the chat agent: a dialog in a failed take_screenshot is named once the model has it", async () => {
  for (const [turns, isNamed] of [
    [[[["take_screenshot"]], [["handle_dialog", { action: "dismiss" }]], []], true],
    [[[["take_screenshot"]], new Error("offline")], false],
  ]) {
    const { sw, ask, reply } = await namedThenClick();
    await send(sw, { type: "TOOL_CANCEL", id: "late" });
    const other = await ask();
    await reply();
    const asked = await chat(sw, turns);
    assert.match(asked[1], /DIALOG_OPEN.*Delete everything\?/);
    if (isNamed) {
      await other.over;
      assert.deepEqual(other.answer, { accept: false });
    } else {
      assert.equal((await sw.tool("handle_dialog", { action: "accept" })).result.error, NEXT);
      await sw.tool("handle_dialog", { action: "accept" });
    }
  }
});

test("the chat agent: a call may answer the dialog that an earlier call of the same turn opened, and no other", async () => {
  const ask = async (message, turn) => {
    const { sw, page, open } = await firefox();
    await sw.tool("click", { selector: "#go" });
    const old = await open(1, { message: "Save draft?" });
    await sw.tool("get_page_info", {});
    old.close();
    await settle();
    let asked;
    page.duringClick = async () => {
      asked = await open(1, { message });
      await new Promise(() => {});
    };
    await chat(sw, turn(sw, open, (d) => (asked = d)));
    while (!asked) await settle();
    return { sw, asked };
  };
  const { asked } = await ask("Delete everything?", () => [[["click", { selector: "#x" }], ["handle_dialog", { action: "accept" }]], []]);
  await settle();
  assert.deepEqual(asked.answer ?? asked.done, { accept: true });
  // Only named by the refusal of a call, not opened by it.
  const { sw, asked: other } = await ask("Delete everything?", (sw, open, keep) => {
    sw.ctx.__open = async () => keep(await open(1, { message: "Delete everything?" }));
    sw.run("(() => { const h = TOOL_HANDLERS.get('list_tabs'); TOOL_HANDLERS.set('list_tabs', async (...a) => (await __open(), h(...a))); })()");
    return [[["list_tabs"], ["take_screenshot"], ["handle_dialog", { action: "accept" }]], new Error("offline")];
  });
  assert.equal(other.done, false);
  await sw.tool("handle_dialog", { action: "accept" });
  await sw.tool("handle_dialog", { action: "accept" });
});

test("the chat agent: a turn does not answer what came in place of its dialog, in a tab where nothing was named", async () => {
  for (const wrap of [(calls) => calls, (calls) => [["batch_actions", { actions: calls.map(([tool, args]) => ({ tool, args })) }]]]) {
    const { sw, page, open } = await firefox();
    await sw.tool("click", { selector: "#go" });
    let first, other;
    page.duringClick = async () => {
      first = await open(1, { message: "Save draft?" });
      await new Promise(() => {});
    };
    const turns = [wrap([["click", { selector: "#x" }], ["handle_dialog", { action: "accept" }]]), []];
    sw.ctx.__gate = async (tool) => {
      if (tool !== "handle_dialog") return;
      while (!first) await settle();
      first.close();
      await settle();
      other = await open(1, { message: "Delete everything?" });
    };
    const asked = await chat(sw, turns);
    assert.equal(other.done, false);
    assert.match(asked.at(-1), /not been reported yet: confirm .*Delete everything\?/);
    assert.match((await sw.tool("handle_dialog", { action: "dismiss" })).result.error, /not been reported yet: confirm "Delete everything\?"/, "only the chat has heard of it");
    assert.equal((await sw.tool("handle_dialog", { action: "dismiss" })).result.success, true);
  }
});

test("a step of the chat agent's batch may answer what an earlier step opened, also after an earlier dialog", async () => {
  const { sw, ask, reply, page, open } = await namedThenClick();
  const first = await ask();
  await reply();
  await sw.tool("handle_dialog", { action: "accept" });
  await first.over;
  let second;
  page.duringClick = async () => {
    second = await open(1, { message: "And this?" });
    await new Promise(() => {});
  };
  await chat(sw, [[["batch_actions", { actions: [{ tool: "click", args: { selector: "#x" } }, { tool: "handle_dialog", args: { action: "accept" } }] }]], []]);
  while (!second) await settle();
  await second.over;
  assert.deepEqual(second.answer, { accept: true });
});
