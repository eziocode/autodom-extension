// Was it the user? What the page's side listens for and leaves behind (blocked-popups.js), and
// how the worker tells the user's input from AutoDOM's own (user-input.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { event } from "./helpers/sw-harness.mjs";

const read = (name) => readFileSync(new URL(`../extension/background/${name}`, import.meta.url), "utf8");
const plain = (v) => JSON.parse(JSON.stringify(v));

// One clock for the worker and its pages; pass(ms) lets time go by.
function world({ frames = [0], active = false } = {}) {
  let now = 100000;
  let timers = [];
  let ids = 0;
  let hung = false; // the pages do not answer
  const messages = event();
  const committed = event();
  const setTimer = (fn, ms, ...args) => (timers.push({ id: ++ids, at: now + ms, fn: () => fn(...args) }), ids);
  const clearTimer = (id) => (timers = timers.filter((t) => t.id !== id));
  const flush = () => new Promise((r) => setImmediate(r));
  const pass = async (ms) => {
    const end = now + ms;
    for (;;) {
      await flush();
      const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      now = Math.max(now, next.at);
      clearTimer(next.id);
      next.fn();
    }
    now = end;
    await flush();
  };
  class FakeDate extends Date { static now() { return now; } }
  let documents = 0;
  const pages = new Map(); // frameId -> page
  const load = (frameId) => {
    const listeners = [];
    const window = {
      addEventListener: (type, fn) => listeners.push([type, fn]),
      removeEventListener: (type, fn) => listeners.some((l, i) => l[0] === type && l[1] === fn && listeners.splice(i, 1)),
      setTimeout: setTimer, clearTimeout: clearTimer, Date: FakeDate,
      navigator: { userActivation: { isActive: active } },
      chrome: { runtime: { sendMessage: async (m) => messages.fire(m, { id: "autodom", url: "https://crm.test/", tab: { id: 1 } }) } },
    };
    window.window = window;
    window.top = frameId === 0 ? window : {};
    const page = { listeners, documentId: `d${++documents}`, context: vm.createContext(window), window };
    page.does = (type, props = {}) => [...listeners].forEach(([t, fn]) => t === type && fn({ type, isTrusted: true, clientX: 5, clientY: 6, key: "x", ...props }));
    pages.set(frameId, page);
    return page;
  };
  frames.forEach(load);
  const chrome = {
    runtime: { id: "autodom", getURL: () => "chrome-extension://autodom/", onMessage: messages },
    tabs: { onRemoved: event() },
    webNavigation: { onCommitted: committed, getAllFrames: async () => [...pages].map(([frameId, { documentId }]) => ({ frameId, documentId })) },
    scripting: {
      executeScript: async ({ func, args, target, world }) =>
        (hung ? new Promise(() => {}) : [...pages].filter(([id, p]) => !p.closed && world === "ISOLATED" && (!target.frameIds || target.frameIds.includes(id)))
          .map(([frameId, p]) => ({ frameId, documentId: p.documentId, result: vm.runInContext(`(${func})(...${JSON.stringify(args)})`, p.context) }))),
    },
  };
  const worker = vm.createContext({ chrome, crypto, setTimeout: setTimer, clearTimeout: clearTimer, Date: FakeDate });
  for (const file of ["senders.js", "user-input.js", "blocked-popups.js"]) vm.runInContext(read(file), worker);
  const { AutoDOMUserInput: input, AutoDOMBlockedPopups: popups } = worker;
  const heard = [];
  messages.addListener((m) => heard.push(plain(m)));
  const touched = async (at = now) => {
    const answer = input.touched(1, at);
    await pass(550);
    return answer;
  };
  return { hang: (yes) => (hung = yes), pages, load, pass, input, popups, heard, touched, committed, now: () => now, page: pages.get(0) };
}

test("the page says that there was input, never what; and is as before a moment after the action", async () => {
  const w = world();
  const end = await w.popups.watchInput(1);
  w.page.does("keydown", { key: "s", code: "KeyS" });
  w.page.does("pointerdown", { isTrusted: false });
  assert.deepEqual(w.heard, [{ type: "AUTODOM_USER_INPUT", at: 100000, kind: "keydown" }]);
  end();
  await w.pass(7000);
  assert.deepEqual([w.page.listeners, "__autodomInput" in w.page.window], [[], false]);
});

test("the watch goes on for as long as a click may open a window", async () => {
  const w = world();
  (await w.popups.watchInput(1))();
  await w.pass(900);
  w.page.does("pointerdown");
  assert.equal(await w.touched(), true);
  const quiet = world();
  (await quiet.popups.watchInput(1))();
  await quiet.pass(900);
  assert.equal(await quiet.touched(), false);
  await quiet.pass(5000);
  assert.equal(await quiet.touched(), null, "nobody watched any more");
  assert.equal(await quiet.touched(50000), null, "nor before");
});

test("input from before the watch: the page says so, unless it was seen already", async () => {
  const w = world({ active: true });
  const end = await w.popups.watchInput(1);
  assert.equal(await w.touched(), true);
  const own = world();
  const first = await own.popups.watchInput(1);
  own.input.sent(1, { type: "mousePressed", x: 5, y: 6 });
  own.page.does("pointerdown");
  first();
  own.page.window.navigator.userActivation.isActive = true; // from that press
  await own.pass(3000);
  await own.popups.watchInput(1);
  assert.equal(await own.touched(), false, "it was AutoDOM's own");
  end();
});

test("a press in a frame counts, one is AutoDOM's when it sent one, and a new document is watched too", async () => {
  const w = world({ frames: [0, 4] });
  await w.popups.watchInput(1);
  w.input.sent(1, { type: "mousePressed", x: 50, y: 60 });
  w.pages.get(4).does("pointerdown");
  assert.equal(await w.touched(), false);
  w.pages.get(4).does("pointerdown");
  assert.equal(await w.touched(), true);
  assert.equal(w.heard.some((m) => "x" in m), false, "a frame does not know its place in the page");

  const next = world({ frames: [0, 4] });
  await next.popups.watchInput(1);
  const fresh = next.load(4);
  assert.equal(await next.touched(), null, "nobody listens there yet");
  next.committed.fire({ tabId: 1, frameId: 4 });
  await next.pass(1);
  assert.equal(await next.touched(), false);
  fresh.does("pointerdown");
  assert.equal(await next.touched(), true);
});

test("a frame that takes no script, or came without a word: not known", async () => {
  const w = world({ frames: [0, 4] });
  w.pages.get(4).closed = true;
  await w.popups.watchInput(1);
  assert.equal(await w.touched(), null);
  w.page.does("pointerdown");
  assert.equal(await w.touched(), true, "what is known is enough");
});

test("an action that takes longer than the page listens: from then on it is not known", async () => {
  const w = world();
  await w.popups.watchInput(1); // and no end
  await w.pass(59000);
  assert.equal(await w.touched(), false);
  await w.pass(2000);
  w.page.does("pointerdown");
  assert.equal(await w.touched(), null);
  assert.deepEqual(w.page.listeners, []);
});

test("a watch that is renewed counts only the documents that answered", async () => {
  const w = world({ frames: [0, 4] });
  await w.popups.watchInput(1);
  await w.pass(500);
  w.hang(true);
  const renewed = w.popups.watchInput(1);
  await w.pass(1100);
  await renewed;
  assert.equal(await w.touched(), null, "none answered");
  w.hang(false);
  w.pages.get(4).closed = true;
  await w.popups.watchInput(1);
  assert.equal(await w.touched(), null, "one did not");
  w.pages.get(4).closed = false;
  await w.popups.watchInput(1);
  assert.equal(await w.touched(), false);
});

test("a stop that is late at the page: the worker counts from when it was sent", async () => {
  const w = world();
  const end = await w.popups.watchInput(1);
  end();
  const at = w.now();
  assert.ok(w.input.left(1) <= 5000);
  await w.pass(5100);
  assert.equal(w.input.left(1), 0);
  assert.ok(w.page.listeners.length > 0, "the page listens a little longer");
  assert.equal(await w.touched(at), false);
});

test("what AutoDOM sent matches only a press that comes shortly after, and only while the page is watched", async () => {
  const w = world();
  await w.popups.watchInput(1);
  w.input.sent(1, { type: "mousePressed", x: 5, y: 6 }); // the page never saw it
  await w.pass(4000);
  w.page.does("pointerdown");
  assert.equal(await w.touched(), true);
  const idle = world();
  idle.input.sent(1, { type: "mousePressed", x: 5, y: 6 });
  await idle.popups.watchInput(1);
  idle.page.does("pointerdown");
  assert.equal(await idle.touched(), true);
});

test("a page that says it was in use as it opened a window: the user, unless AutoDOM sent real input", async () => {
  for (const sent of [false, true]) {
    const w = world();
    await w.popups.watchInput(1);
    if (sent) w.input.sent(1, { type: "mousePressed", x: 5, y: 6 });
    await w.pass(3000);
    w.input.seen(1, { at: w.now(), kind: "active" });
    assert.equal(await w.touched(), !sent);
  }
});
