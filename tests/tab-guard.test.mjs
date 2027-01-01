// The tab guard: what a session is told about its tab before each action.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const src = readFileSync(new URL("../extension/background/tab-guard.js", import.meta.url), "utf8");
const masker = readFileSync(new URL("../extension/background/debug-capture.js", import.meta.url), "utf8");
const plain = (v) => JSON.parse(JSON.stringify(v));

const A = "ses_a";
const B = "ses_b";
const ONE = "https://example.com/one";
const TWO = "https://example.com/two";
const PAGE = "https://example.com";

// Session A works on tab 7 in group 1, in the background, on page ONE. The user
// lent it that tab; with `created` it opened the tab itself.
function world({ created = false } = {}) {
  const tabs = new Map([[7, { id: 7, url: ONE, groupId: 1, pinned: false, active: false }]]);
  const holders = new Map([[7, A]]);
  const expected = new Map([[7, 1]]);
  const ended = new Set();
  const disowned = [];
  const timers = [];
  const marks = new Map();
  const coded = (code, text) => Object.assign(new Error(`${code}: ${text}`), { code });
  const isolation = {
    clientOwning: (id) => holders.get(id) ?? null,
    isOwnedByAnyClient: (id) => created && holders.has(id),
    isCreated: (id) => created && holders.has(id),
    mark: (id, what) => void (what ? marks.set(id, what) : marks.delete(id)),
    markOf: (id) => marks.get(id) ?? null,
    giveToUser: (id) => isolation.disown(holders.get(id), id),
    leftWindow: ({ id }) => w.left.has(id),
    isSession: (id) => /^ses_/.test(id) && !ended.has(id),
    ownsTab: (s, id) => holders.get(id) === s && !ended.has(s),
    managedTabIds: (s) => new Set([...holders].filter(([, h]) => h === s).map(([id]) => id)),
    expectedGroupId: (s, id) => (holders.get(id) === s ? (expected.get(id) ?? null) : null),
    assertLive(s) {
      if (ended.has(s)) throw coded("SESSION_UNKNOWN", "it has ended");
    },
    refuseTab: (s, id) => (isolation.ownsTab(s, id) ? null : coded("TAB_IN_USE", `tab ${id} is in use by another AutoDOM session.`)),
    async disown(s, id) {
      disowned.push([s, id]);
      holders.delete(id);
      guard.forget(id);
    },
  };
  let time = 1000;
  // Timers wait until pump() or timersRun() fires them.
  const ctx = { setTimeout: (fn) => timers.push(fn), clearTimeout: () => {}, URL, URLSearchParams, TextEncoder, TextDecoder, atob };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(masker, ctx);
  vm.runInContext(src, ctx);
  const guard = ctx.AutoDOMTabGuard.makeGuard({
    tabs: {
      async get(id) {
        if (!tabs.has(id)) throw new Error("No tab");
        return { ...tabs.get(id) };
      },
    },
    isolation,
    now: () => time,
    watch: async (id) => w.watched && tabs.get(id)?.active === true,
    userDrives: () => w.driven,
  });
  const w = {
    guard, marks, tabs, holders, expected, ended, disowned,
    guardModule: ctx.AutoDOMTabGuard,
    driven: false,
    left: new Set(), // tabs taken out of a window AutoDOM made for them
    watched: false, // does the page tell of the user's input?
    wait: (ms) => (time += ms),
    timersRun: () => Promise.all(timers.splice(0).map((fn) => fn())),
    // One tool from start to end.
    did: (tool, params) => guard.begin(7, tool, params)(),
    // A whole navigation. by: webRequest's initiator, none for the browser's own.
    load(url, { type = "link", qualifiers = [], by } = {}) {
      w.starts(url, by);
      w.commits(url, type, qualifiers);
    },
    starts(url, by) {
      guard.onNavigation("started", { tabId: 7, frameId: 0, url });
      guard.onNavigation("request", { tabId: 7, frameId: 0, url, initiator: by }, { tabActive: Promise.resolve(tabs.get(7).active) });
    },
    commits(url, type = "link", qualifiers = []) {
      tabs.get(7).url = url;
      guard.onNavigation("committed", { tabId: 7, frameId: 0, url, transitionType: type, transitionQualifiers: qualifiers });
    },
    changes(kind, url, qualifiers = []) {
      tabs.get(7).url = url;
      guard.onNavigation(kind, { tabId: 7, frameId: 0, url, transitionType: "link", transitionQualifiers: qualifiers }, { tabActive: Promise.resolve(tabs.get(7).active) });
    },
    // Resolves with p; whatever it waits for by the clock is over at once.
    async pump(p) {
      let done = false;
      p.finally(() => (done = true)).catch(() => {});
      while (!done) {
        await new Promise((r) => setImmediate(r));
        for (const fn of timers.splice(0)) fn();
      }
      const r = await p;
      return r && plain(r);
    },
    check: (call, session = A) => w.pump(guard.check(session, 7, call)),
    run: (tool, fn, params = {}) => w.pump(guard.run(A, 7, tool, params, fn)),
    fails: () => guard.onNavigation("failed", { tabId: 7, frameId: 0 }),
  };
  return w;
}

// The session has read its page a while ago; nothing of its runs.
async function settled(options) {
  const w = world(options);
  assert.equal(await w.check(), null);
  w.did("click");
  w.wait(5000);
  return w;
}

function assertNavigated(r, to = TWO) {
  assert.ok(r, "nothing was found");
  assert.deepEqual([r.code, r.stop, r.from, r.to], ["TAB_NAVIGATED", true, ONE, to]);
  assert.ok(r.error.startsWith("TAB_NAVIGATED: ") && r.error.includes(ONE) && r.error.includes(to), r.error);
}

test("a link its own click opened is the session's", async () => {
  const w = await settled();
  const end = w.guard.begin(7, "click");
  w.load(TWO, { by: PAGE });
  assert.equal(await w.check(), null);
  end();
  w.wait(2900);
  w.load(ONE, { by: PAGE });
  assert.equal(await w.check(), null, "also shortly after it");
});

test("a slow answer to its own click is the session's, however late it comes", async () => {
  const w = await settled();
  w.did("click");
  w.starts(TWO, PAGE);
  w.wait(20000);
  w.commits(TWO);
  assert.equal(await w.check(), null);
});

test("whatever loads while its own navigate runs is the session's", async () => {
  const w = await settled();
  const end = w.guard.begin(7, "navigate");
  for (const [type, qualifiers] of [["link", []], ["reload", []], ["link", ["forward_back"]]]) {
    w.load(TWO, { type, qualifiers });
    assert.equal(await w.check(), null, type);
  }
  end();
  w.load(TWO, { type: "reload" });
  assert.equal(await w.check(), null, "navigate {action:'reload', waitUntil:'none'} returns before it loads");
});

test("a client redirect is the page's own", async () => {
  const w = await settled();
  w.load(TWO, { qualifiers: ["client_redirect"], by: PAGE });
  assert.equal(await w.check(), null);
});

test("an address set from outside is not excused by the redirect it meets", async () => {
  const w = await settled();
  w.load(TWO, { qualifiers: ["server_redirect"] });
  assertNavigated(await w.check());
});

test("a page that moves on by itself in a background tab is the page's own; in a visible one it may be the user's click", async () => {
  const w = await settled();
  w.load(TWO, { by: PAGE });
  assert.equal(await w.check(), null);
  w.load(ONE, { by: PAGE });
  assert.equal(await w.check(), null);
  w.tabs.get(7).active = true;
  w.load(TWO, { by: PAGE });
  assertNavigated(await w.check());
});

for (const kind of ["fragment", "history"]) {
  test(`${kind} change with nothing running: ignored in a background tab, found in a visible one`, async () => {
    const w = await settled();
    w.changes(kind, `${ONE}#a`);
    assert.equal(await w.check(), null);
    w.changes(kind, ONE);
    w.tabs.get(7).active = true;
    w.changes(kind, ONE);
    assert.equal(await w.check(), null, "same address");
    w.changes(kind, TWO);
    assertNavigated(await w.check());
  });
}

test("a navigation while it only waits is something else's, and told once", async () => {
  const w = await settled();
  const end = w.guard.begin(7, "wait_for_text");
  w.load(TWO, { by: "chrome-extension://abc" });
  assertNavigated(await w.check());
  assert.equal(await w.check(), null, "the new page is the expected one now");
  end();
});

test("one that began before the session's click is not the click's", async () => {
  const w = await settled();
  w.starts(TWO);
  const end = w.guard.begin(7, "click");
  w.commits(TWO);
  end();
  assertNavigated(await w.check());
});

test("the address bar, a bookmark, reload and back are the user's even right after its click", async () => {
  for (const [type, qualifiers] of [["typed", ["from_address_bar"]], ["auto_bookmark", []], ["generated", ["from_address_bar"]], ["reload", []], ["link", ["forward_back"]]]) {
    const w = await settled();
    w.did("click");
    w.load(TWO, { type, qualifiers });
    assertNavigated(await w.check());
  }
  const w = await settled();
  w.guard.begin(7, "click");
  w.load(TWO, { type: "typed", qualifiers: ["from_address_bar"] });
  assertNavigated(await w.check());
});

test("a click on the page's own Back or Reload button is the session's", async () => {
  for (const [type, qualifiers] of [["reload", []], ["link", ["forward_back"]]]) {
    const w = await settled();
    const end = w.guard.begin(7, "click");
    w.load(TWO, { type, qualifiers });
    end();
    assert.equal(await w.check(), null, type);
  }
});

test("several changes are one finding, from the page it knew to the one that is there", async () => {
  const w = await settled();
  w.load(TWO);
  w.load(`${PAGE}/three`, { qualifiers: ["client_redirect"], by: PAGE });
  assertNavigated(await w.check(), `${PAGE}/three`);
});

test("frames and prerendered pages are no navigation of the tab", async () => {
  const w = await settled();
  const d = { tabId: 7, url: TWO, transitionType: "link", transitionQualifiers: [] };
  w.guard.onNavigation("committed", { ...d, frameId: 4 });
  w.guard.onNavigation("committed", { ...d, frameId: 0, documentLifecycle: "prerender" });
  assert.equal(await w.check(), null);
});

test("a tab it never worked on may still be loading its first page", async () => {
  const w = world();
  w.load(TWO);
  assert.equal(await w.check(), null);
});

test("tools for which the page does not matter are let through; the finding waits, unless they leave the page", async () => {
  const w = await settled();
  w.load(TWO);
  for (const tool of ["open_new_tab", "switch_tab", "list_tabs", "pin_tab", "finish_session"]) {
    assert.equal(await w.check({ tool, params: {} }), null, tool);
  }
  assertNavigated(await w.check({ tool: "navigate", params: { action: "back" } }));
  w.load(ONE);
  assert.equal(await w.check({ tool: "navigate", params: { url: TWO } }), null);
  const end = w.guard.begin(7, "navigate");
  w.load(TWO);
  end();
  assert.equal(await w.check(), null, "it left the page the finding was about");
});

test("a closed tab is TAB_CLOSED, also for tools that skip navigations", async () => {
  const w = await settled();
  w.tabs.delete(7);
  for (const tool of ["click", "list_tabs", "navigate"]) {
    const r = await w.check({ tool, params: { url: TWO } });
    assert.deepEqual([r.code, r.stop, r.from], ["TAB_CLOSED", true, ONE]);
  }
});

test("a tab taken out of its group, or pinned, is TAB_MOVED and disowned", async () => {
  for (const change of [{ groupId: -1 }, { groupId: 5 }, { pinned: true }]) {
    const w = await settled();
    Object.assign(w.tabs.get(7), change);
    const r = await w.check({ tool: "list_tabs" });
    assert.deepEqual([r.code, r.stop], ["TAB_MOVED", true], JSON.stringify(change));
    assert.deepEqual(w.disowned, [[A, 7]]);
  }
});

test("a tab that never was in a group is not moved", async () => {
  const w = await settled();
  w.expected.clear();
  Object.assign(w.tabs.get(7), { groupId: -1, pinned: true });
  assert.equal(await w.check(), null);
  assert.deepEqual(w.disowned, []);
});

test("the user's tab is given up without waiting for a call, and the session told at the next one", async () => {
  const w = await settled();
  w.tabs.get(7).groupId = -1;
  w.guard.onTabUpdated(7, { groupId: -1 });
  w.tabs.get(7).groupId = 1;
  await w.timersRun();
  assert.deepEqual(w.disowned, [], "only on its way to another window");
  w.tabs.get(7).groupId = -1;
  w.guard.onTabUpdated(7, { groupId: -1 });
  await w.timersRun();
  assert.deepEqual(w.disowned, [[A, 7]]);
  assert.equal(w.guard.tellTaken(B, 7), null, "nobody else is told");
  assert.equal((await w.check()).code, "TAB_MOVED");
  assert.equal((await w.check()).code, "TAB_IN_USE", "once");
});

test("another session's tab is TAB_IN_USE", async () => {
  const w = await settled();
  const r = await w.check({}, B);
  assert.deepEqual([r.code, r.stop], ["TAB_IN_USE", true]);
  assert.ok(!r.error.includes(A) && !r.error.includes(ONE), r.error);
});

test("a session that has ended is SESSION_UNKNOWN, with or without a tab", async () => {
  const w = await settled();
  w.ended.add(A);
  assert.deepEqual([(await w.check()).code, (await w.check()).stop], ["SESSION_UNKNOWN", true]);
  assert.equal((await w.guard.check(A, null)).code, "SESSION_UNKNOWN");
});

test("a finding is of the session that had the tab then: the next holder starts afresh", async () => {
  const w = await settled();
  w.load(TWO);
  w.holders.set(7, B);
  assert.equal(await w.check({}, B), null);
  assert.equal(w.guard.actedRecently(7), false, "nor are the first one's actions its own");
});

test("actedRecently: while an acting tool runs and 3 s after, not for reads", async () => {
  const w = await settled();
  assert.equal(w.guard.actedRecently(7), false);
  w.did("extract_text");
  assert.equal(w.guard.actedRecently(7), false);
  const end = w.guard.begin(7, "click");
  w.wait(9000);
  assert.equal(w.guard.actedRecently(7), true);
  end();
  w.wait(2999);
  assert.equal(w.guard.actedRecently(7), true);
  w.wait(1);
  assert.equal(w.guard.actedRecently(7), false);
});

test("run: nothing runs on a page something else opened", async () => {
  const w = await settled();
  w.load(TWO);
  let ran = 0;
  const tool = async () => ({ ran: ++ran });
  assertNavigated(await w.run("click", tool));
  assert.equal(ran, 0);
  assert.deepEqual(await w.run("click", tool), { ran: 1 });
});

test("run: what a read brought back from another page is dropped, an action's result is not", async () => {
  const w = await settled();
  const read = await w.guard.run(A, 7, "extract_text", {}, async () => (w.load(TWO), { text: "other page" }));
  assertNavigated(read);
  assert.doesNotMatch(JSON.stringify(read), /other page/);
  assert.deepEqual(await w.guard.run(A, 7, "click", {}, async () => (w.load(ONE, { by: PAGE }), { ok: true })), { ok: true });
  const failed = await w.guard.run(A, 7, "wait_for_text", {}, async () => {
    w.tabs.delete(7);
    throw new Error("No tab with id: 7.");
  });
  assert.equal(failed.code, "TAB_CLOSED");
  const v = await settled();
  const told = await v.guard.run(A, 7, "extract_text", {}, async () => (v.tabs.delete(7), { error: "Frame with ID 0 was removed." }));
  assert.equal(told.code, "TAB_CLOSED", "also when the tool answers with the browser's error");
});

test("run: closing a tab the user took leaves it open", async () => {
  const w = await settled();
  w.tabs.set(8, { id: 8, url: TWO, groupId: -1 });
  w.holders.set(8, A);
  w.expected.set(8, 1);
  let closed = false;
  const r = await w.run("close_tab", async () => (closed = true), { tabId: 8 });
  assert.deepEqual([r.code, closed], ["TAB_MOVED", false]);
});

test("run: a call that was refused, or waits for the user, makes no later navigation the session's", async () => {
  for (const refused of [
    { error: "Blocked by administrator policy.", blocked: true },
    { approvalRequired: true, tool: "navigate" },
    { error: "USER_TAKEOVER: wait.", takeover: true },
  ]) {
    for (const [tool, params] of [["navigate", { url: TWO }], ["navigate", { action: "reload" }], ["click", {}]]) {
      const w = await settled();
      assert.deepEqual(await w.run(tool, async () => refused, params), refused);
      w.load(TWO);
      assertNavigated(await w.check());
    }
  }
});

test("run: a click that was refused does not hide what the user did just before it", async () => {
  const w = await settled({ created: true });
  w.tabs.get(7).active = w.watched = true;
  w.guard.onActivated(7);
  await new Promise((r) => setImmediate(r)); // the page tells of input from here on
  w.guard.userInput(7);
  w.wait(400);
  await w.run("click", async () => ({ approvalRequired: true, pageChanged: true }));
  w.wait(4000);
  w.load(TWO, { by: PAGE });
  assertNavigated(await w.check());
});

test("the page's watcher tells of a click into a frame, not of the focus going to the side panel", async () => {
  for (const [where, focused, told] of [["a frame of the page", true, 1], ["the side panel or a prompt", false, 0]]) {
    const on = {};
    const sent = [];
    const ctx = {
      Date, setTimeout: (fn) => fn(),
      addEventListener: (type, fn) => (on[type] = fn),
      chrome: { runtime: { sendMessage: async (m) => sent.push(m) } },
      document: { activeElement: { tagName: "IFRAME" }, hasFocus: () => focused },
    };
    ctx.globalThis = ctx;
    vm.runInNewContext(src, ctx);
    ctx.AutoDOMTabGuard.pageWatchInput();
    on.blur({ isTrusted: true });
    assert.equal(sent.length, told, where);
  }
});

// ── review round 1 ──────────────────────────────────────────────────────

test("C2: a page the user opened is still told when it changes its own address right after the session's action", async () => {
  for (const goOn of [
    (w) => w.changes("history", `${TWO}#x`),
    (w) => w.load(`${TWO}#x`, { by: PAGE }),
    (w) => w.load(`${TWO}#x`, { qualifiers: ["client_redirect"], by: PAGE }),
  ]) {
    const w = await settled();
    w.did("click");
    w.load(TWO, { type: "typed", qualifiers: ["from_address_bar"] });
    goOn(w);
    assertNavigated(await w.check(), `${TWO}#x`);
  }
});

test("C2: its own navigate, begun after the outside one, does settle it", async () => {
  const w = await settled();
  w.load(TWO);
  const end = w.guard.begin(7, "navigate", { url: ONE });
  w.load(ONE);
  end();
  assert.equal(await w.check(), null);
});

test("I1: a navigation from outside that is on its way is waited for", async () => {
  const w = await settled();
  w.starts(TWO);
  const checking = w.guard.check(A, 7, { tool: "click" });
  await new Promise((r) => setImmediate(r));
  w.commits(TWO);
  assertNavigated(await checking);
});

test("I1: one that fails, or takes long, does not hold the session up", async () => {
  const w = await settled();
  w.starts(TWO);
  const checking = w.guard.check(A, 7);
  await new Promise((r) => setImmediate(r));
  w.fails();
  assert.equal(await checking, null);
  w.starts(TWO);
  assert.equal(await w.check(), null, "the old page is still there");
  w.commits(TWO);
  assertNavigated(await w.check());
});

test("I1: the session's own navigation, or the page's in the background, is not waited for", async () => {
  const w = await settled();
  w.did("click");
  w.starts(TWO, PAGE);
  assert.equal(await w.guard.check(A, 7), null);
  w.commits(TWO);
  w.wait(5000);
  w.starts(ONE, PAGE);
  assert.equal(await w.guard.check(A, 7), null);
});

test("I1: an action during which the page was changed says so, and that it may have reached the new page", async () => {
  const w = await settled();
  const r = await w.run("click", async () => {
    w.load(TWO, { type: "typed", qualifiers: ["from_address_bar"] });
    return { ok: true };
  });
  assertNavigated(r);
  assert.match(r.error, /may have reached the new page/);
  assert.doesNotMatch(r.error, /Nothing was done/);
  assert.equal(await w.check(), null, "told");
  const thrown = await w.run("click", async () => {
    w.load(ONE, { type: "typed", qualifiers: ["from_address_bar"] });
    throw new Error("Frame was removed");
  });
  assert.equal(thrown.code, "TAB_NAVIGATED");
});

test("I3: a tab that is only on its way between two places is not given up", async () => {
  const w = await settled();
  w.tabs.get(7).groupId = -1;
  const checking = w.guard.check(A, 7);
  await new Promise((r) => setImmediate(r));
  w.tabs.get(7).groupId = 1;
  assert.equal(await w.pump(checking), null);
  assert.deepEqual(w.disowned, []);
});

test("I4: an address that changed without an event is a navigation nobody explained", async () => {
  const w = await settled();
  w.tabs.get(7).url = TWO;
  assertNavigated(await w.check());
  assert.equal(await w.check(), null);
  w.did("click");
  w.tabs.get(7).url = ONE;
  assert.equal(await w.check(), null, "right after its own click it is the click's");
});

test("I4: an event that comes a moment after the address is what counts", async () => {
  const w = await settled();
  w.starts(TWO, PAGE);
  w.tabs.get(7).url = TWO;
  const checking = w.guard.check(A, 7);
  await new Promise((r) => setImmediate(r));
  w.commits(TWO);
  assert.equal(await w.pump(checking), null, "the page's own, in the background");
});

test("I4: expect() sets the page a restarted worker's session was on", async () => {
  const w = world();
  w.guard.expect(7, ONE);
  assert.equal(await w.check(), null);
  const other = world();
  other.guard.expect(7, TWO);
  const r = await other.check();
  assert.deepEqual([r.code, r.from, r.to], ["TAB_NAVIGATED", TWO, ONE]);
});

test("M1: reload and back are the session's only during a click, a key, a page script or its own navigate", async () => {
  for (const [tool, own] of [["click", true], ["press_key", true], ["execute_code", true], ["evaluate_script", true], ["navigate", true], ["scroll", false], ["hover", false], ["type_text", false], ["wait_for_navigation", false], ["wait_for_new_tab", false]]) {
    for (const how of [{ type: "reload" }, { qualifiers: ["forward_back"] }]) {
      const w = await settled();
      const end = w.guard.begin(7, tool, {});
      w.load(TWO, how);
      end();
      assert.equal((await w.check())?.code, own ? undefined : "TAB_NAVIGATED", `${tool} ${JSON.stringify(how)}`);
    }
  }
  const w = await settled();
  w.did("navigate", { url: ONE });
  w.load(ONE, { type: "reload" });
  assert.equal((await w.check())?.code, "TAB_NAVIGATED", "a reload after navigate {url} is not its doing");
});

test("M2: browser_tabs counts as the tool it stands for", async () => {
  const w = await settled();
  w.load(TWO);
  for (const action of ["select", "new", "list"]) assert.equal(await w.check({ tool: "browser_tabs", params: { action } }), null, action);
  assertNavigated(await w.check({ tool: "browser_tabs", params: { action: "close" } }));
});

test("M3: the page of a tab another session had is not told", async () => {
  const w = await settled();
  w.holders.set(7, B);
  w.tabs.delete(7);
  assert.deepEqual([(await w.check({}, B)).code, (await w.check({}, B)).from], ["TAB_CLOSED", undefined]);
  w.holders.set(7, A);
  await settled();
  const v = await settled();
  v.guard.forget(7, { closed: true });
  v.tabs.delete(7);
  assert.equal((await v.check({}, B)).from, undefined, "nor after it closed");
  assert.equal((await v.check()).from, ONE);
});

test("M4: a reload is called that", async () => {
  const w = await settled();
  w.load(ONE, { type: "reload" });
  const r = await w.check();
  assert.deepEqual([r.code, r.from, r.to], ["TAB_NAVIGATED", ONE, ONE]);
  assert.match(r.error, /reloaded/);
  assert.doesNotMatch(r.error, / from https/);
});

test("a tab's first page may still be on its way when the session turns to it", async () => {
  const w = world();
  w.tabs.get(7).url = "";
  w.did("switch_tab");
  w.commits(TWO);
  assert.equal(await w.check(), null);
});

test("a workflow run that is stopped leaves the finding for the session's next call", async () => {
  const w = await settled();
  w.load(TWO);
  const r = await w.pump(w.guard.check(A, 7, { keep: true }));
  assertNavigated(r);
  assertNavigated(await w.check());
  w.load(ONE);
  await w.run("workflow_run", async () => w.guard.check(A, 7, { keep: true }));
  assert.equal(await w.check(), null, "unless the call that ran it was told");
});

test("a load that was asked for from outside is not the click's, although one is running", async () => {
  const outside = "chrome-extension://abc";
  const w = await settled();
  const end = w.guard.begin(7, "click");
  w.load(TWO, { by: outside });
  end();
  assertNavigated(await w.check());
  const own = await settled();
  own.did("navigate", { url: TWO });
  own.load(TWO, { by: outside });
  assert.equal(await own.check(), null, "navigate {waitUntil:'none'} has returned by then");
});

// ── loads that fail, and events in another order ────────────────────────

const DEAD = "http://127.0.0.1:9/dead";
const OUTSIDE = "chrome-extension://abc";
const told = async (w, call) => {
  const r = await w.check(call);
  return r && [r.code, r.from, r.to];
};
// What Chrome sends for an address nobody answers: no commit, but the tab shows it.
function dies(w, by, during = () => {}) {
  w.starts(DEAD, by);
  during();
  w.tabs.get(7).url = DEAD;
  w.guard.onNavigation("failed", { tabId: 7, frameId: 0, url: DEAD, error: "net::ERR_CONNECTION_REFUSED" });
}

test("a page that does not load is the session's when its navigate or click asked for it", async () => {
  for (const [tool, by] of [["navigate", OUTSIDE], ["click", PAGE]]) {
    const w = await settled();
    const end = w.guard.begin(7, tool, { url: DEAD });
    dies(w, by);
    end();
    w.wait(3600);
    assert.equal(await told(w, { tool: "navigate", params: { action: "reload" } }), null, tool);
    assert.equal(await told(w, { tool: "take_screenshot" }), null, tool);
  }
  const slow = await settled();
  slow.did("click");
  dies(slow, PAGE, () => slow.wait(20000));
  assert.equal(await told(slow), null, "also when it takes long to fail");
});

test("one that something else asked for is not", async () => {
  const w = await settled();
  dies(w, OUTSIDE);
  assert.deepEqual(await told(w), ["TAB_NAVIGATED", ONE, DEAD]);
  assert.equal(await told(w), null);
});

test("a download leaves the page as it is, also behind a redirect, and later changes are still seen", async () => {
  const w = await settled();
  w.starts(`${PAGE}/srv`, OUTSIDE);
  w.guard.onNavigation("request", { tabId: 7, frameId: 0, url: `${PAGE}/file`, initiator: OUTSIDE, requestId: "r1" }, { tabActive: false });
  w.guard.onNavigation("failed", { tabId: 7, frameId: 0, url: `${PAGE}/file`, error: "net::ERR_ABORTED" });
  assert.equal(await w.guard.check(A, 7), null, "nothing to wait for");
  w.wait(5000);
  w.tabs.get(7).url = TWO;
  assertNavigated(await w.check());
});

const ORDERS = {
  "request, started, committed": ["request", "started", "committed"],
  "started, request, committed": ["started", "request", "committed"],
  "started, committed, request": ["started", "committed", "request"],
  "started, request, started again, the first one aborted, committed": ["started", "request", "started", "failed", "committed"],
};
for (const [name, order] of Object.entries(ORDERS)) {
  test(`whose load it is does not depend on the order of its events: ${name}`, async () => {
    const play = async (by, { prepare = () => () => {}, answersAfter = 0 } = {}) => {
      const w = await settled();
      const end = prepare(w);
      const at = order.indexOf("committed");
      for (const [i, kind] of order.entries()) {
        if (i === (order.includes("failed") ? at - 2 : at)) w.wait(answersAfter);
        if (kind === "committed") w.tabs.get(7).url = TWO;
        w.guard.onNavigation(
          kind,
          { tabId: 7, frameId: 0, url: TWO, initiator: by, requestId: "r1", error: "Error code 2152398850", transitionType: "link", transitionQualifiers: [] },
          { tabActive: Promise.resolve(false) },
        );
      }
      end();
      return told(w);
    };
    const click = (w) => w.guard.begin(7, "click");
    assert.equal(await play(PAGE), null, "the page's own, in the background");
    assert.deepEqual(await play(OUTSIDE), ["TAB_NAVIGATED", ONE, TWO], "from outside");
    assert.deepEqual(await play(OUTSIDE, { prepare: click }), ["TAB_NAVIGATED", ONE, TWO], "from outside, during a click");
    assert.equal(await play(PAGE, { prepare: click }), null, "the click's");
    assert.equal(await play(PAGE, { prepare: (w) => (w.did("click"), () => {}), answersAfter: 20000 }), null, "the click's, answered late");
    assert.equal(await play(OUTSIDE, { prepare: (w) => w.guard.begin(7, "navigate", { url: TWO }) }), null, "its own navigate's");
  });
}

test("a workflow run stopped in a tab of its own settles nothing about the session's tab", async () => {
  const w = await settled();
  await w.run("workflow_run", async () => {
    w.load(TWO);
    return { code: "TAB_NAVIGATED", stop: true, error: "x", tabId: 99 };
  });
  assertNavigated(await w.check());
});

test("its own navigate settles an untold finding also when that page does not load", async () => {
  const w = await settled();
  w.load(TWO, { by: OUTSIDE });
  assert.equal(await w.check({ tool: "navigate", params: { url: DEAD } }), null);
  const end = w.guard.begin(7, "navigate", { url: DEAD });
  dies(w, OUTSIDE);
  end();
  w.wait(5000);
  assert.equal(await told(w), null);
});

test("a reload from outside that fails is told, although the address stays; the session's own is not", async () => {
  const reloadFails = (w, by, error = "net::ERR_CONNECTION_REFUSED") => {
    w.starts(ONE, by);
    w.guard.onNavigation("failed", { tabId: 7, frameId: 0, url: ONE, error });
  };
  const w = await settled();
  reloadFails(w, undefined);
  assert.deepEqual(await told(w), ["TAB_NAVIGATED", ONE, ONE]);
  reloadFails(w, undefined);
  assert.equal(await told(w), null, "Chrome tries an error page again by itself: nothing changed");
  w.load(ONE, { type: "reload" });
  assert.deepEqual(await told(w), ["TAB_NAVIGATED", ONE, ONE], "until it loads");

  const stopped = await settled();
  reloadFails(stopped, undefined, "net::ERR_ABORTED");
  assert.equal(await told(stopped), null, "the page is still there");

  const own = await settled();
  own.did("navigate", { action: "reload" });
  reloadFails(own, OUTSIDE);
  assert.equal(await told(own), null);
});

test("a redirected load whose requests are told of after its commit is judged like any other", async () => {
  for (const [by, code] of [[OUTSIDE, "TAB_NAVIGATED"], [PAGE, undefined]]) {
    const w = await settled();
    const end = w.guard.begin(7, "click");
    const say = (kind, url) => w.guard.onNavigation(kind, { tabId: 7, frameId: 0, url, initiator: by, requestId: "r1", transitionType: "link", transitionQualifiers: ["server_redirect"] }, { tabActive: false });
    say("started", `${PAGE}/srv`);
    w.tabs.get(7).url = TWO;
    say("committed", TWO);
    say("request", `${PAGE}/srv`);
    say("request", TWO);
    end();
    assert.equal((await told(w))?.[0], code, by);
    w.wait(5000);
    assert.equal(await w.guard.check(A, 7), null, "nothing is left to wait for");
  }
});

// ── a tab the session created goes to the user with the page they open in it ──

const TYPED = { type: "typed", qualifiers: ["from_address_bar"] };
const tick = () => new Promise((r) => setTimeout(r, 0));

test("a page the user opens in a created tab makes the tab theirs at once, and the session is told once", async () => {
  const w = await settled({ created: true });
  w.load(TWO, TYPED);
  await tick();
  assert.deepEqual(w.disowned, [[A, 7]], "without waiting for a call");
  const r = await w.check({ tool: "navigate", params: { url: ONE } });
  assert.deepEqual([r.code, r.stop, r.from, r.to], ["TAB_NAVIGATED", true, ONE, TWO]);
  assert.match(r.error, /page the user opened/);
  assert.match(r.error, /pin_tab \{tabId:7\} only if the user asks/);
  assert.equal((await w.check()).code, "TAB_IN_USE");
});

test("a tab the user lent stays with the session, and it may navigate it", async () => {
  const w = await settled();
  w.load(TWO, TYPED);
  assertNavigated(await w.check());
  assert.deepEqual(w.disowned, []);
  assert.equal(await w.check({ tool: "navigate", params: { url: ONE } }), null);
});

test("a reload by the user leaves a created tab with the session: the page is still its own", async () => {
  const w = await settled({ created: true });
  w.load(ONE, { type: "reload" });
  assert.equal((await w.check()).code, "TAB_NAVIGATED");
  assert.deepEqual(w.disowned, []);
});

test("an address typed into a created tab that was still blank is the user's page too", async () => {
  const w = world({ created: true });
  w.tabs.get(7).url = "about:blank";
  w.did("open_new_tab");
  w.commits("about:blank");
  w.wait(9000);
  w.load(TWO, TYPED);
  await w.check();
  assert.deepEqual(w.disowned, [[A, 7]]);
});

test("its own navigate does not replace a page the user is opening", async () => {
  const w = await settled({ created: true });
  w.starts(TWO, undefined);
  const r = await w.check({ tool: "navigate", params: { url: `${PAGE}/three` } });
  assert.deepEqual([r?.code, r?.to], ["TAB_NAVIGATED", TWO]);
  assert.deepEqual(w.disowned, [[A, 7]]);
});

test("in front, a page that moves on by itself is told from the user by their input", async () => {
  const flows = {
    load: (w) => w.load(TWO, { by: PAGE }),
    route: (w) => w.changes("history", TWO),
  };
  for (const [name, go] of Object.entries(flows)) {
    const play = async ({ watched = true, before = () => {} }) => {
      const w = await settled({ created: true });
      w.tabs.get(7).active = true;
      w.watched = watched;
      w.guard.onActivated(7);
      await tick();
      before(w);
      go(w);
      const r = await w.check();
      return r?.code ?? null;
    };
    assert.equal(await play({}), null, `${name}: nobody touched the page`);
    assert.equal(await play({ before: (w) => (w.guard.userInput(7), w.wait(200)) }), "TAB_NAVIGATED", `${name}: the user just did`);
    assert.equal(await play({ before: (w) => (w.guard.userInput(7), w.wait(60000)) }), null, `${name}: long ago`);
    assert.equal(await play({ watched: false }), "TAB_NAVIGATED", `${name}: nothing is known`);
    assert.equal(await play({ before: (w) => (w.did("click"), w.wait(1000), w.guard.userInput(7)) }), "TAB_NAVIGATED", `${name}: the user, right after the session's click`);
    assert.equal(await play({ before: (w) => (w.guard.userInput(7), w.wait(1000), w.did("click")) }), null, `${name}: the session, right after the user's click`);
    assert.equal(
      await play({ before: (w) => { const end = w.guard.ownInput(7); w.guard.userInput(7); end(); w.wait(40); w.guard.userInput(7); w.wait(5000); } }),
      null,
      `${name}: input AutoDOM is sending is the session's`,
    );
  }
  const w = await settled({ created: true });
  w.tabs.get(7).active = w.watched = true;
  w.guard.onActivated(7);
  await tick();
  w.load(TWO, TYPED);
  assert.equal((await w.check()).code, "TAB_NAVIGATED", "the address bar needs no input in the page");
});

test("usersPage: asked right before a tab is closed", async () => {
  const is = (w) => w.pump(w.guard.usersPage(7).then((users) => ({ users }))).then((r) => r.users);
  const own = await settled({ created: true });
  assert.equal(await is(own), false);
  own.did("click");
  own.load(TWO, { by: PAGE });
  assert.equal(await is(own), false);
  const missed = await settled({ created: true });
  missed.tabs.get(7).url = TWO;
  assert.equal(await is(missed), true, "an address nobody explained");
  const loading = await settled({ created: true });
  loading.starts(TWO, undefined);
  assert.equal(await is(loading), true, "it is only on its way");
  const other = await settled({ created: true });
  other.holders.set(7, "mcp_1");
  other.did("extract_text");
  other.guard.expect(7, ONE);
  other.load(TWO, TYPED);
  assert.equal(await is(other), true);
  assert.deepEqual(other.disowned, [["mcp_1", 7]], "a client without a session loses the tab too");
  assert.equal(other.guard.tellTaken("mcp_1", 7), null, "and is told nothing");
});

test("an event that woke the worker: what was there before is not known, so what comes from outside is the user's", async () => {
  const w = world({ created: true });
  w.guard.expect(7, TWO); // the restore already saw the new page
  w.tabs.get(7).url = TWO;
  w.guard.onNavigation("committed", { tabId: 7, frameId: 0, url: TWO, transitionType: "typed", transitionQualifiers: ["from_address_bar"] }, { early: true });
  await tick();
  assert.deepEqual(w.disowned, [[A, 7]]);
});

test("a tab that is no longer in the window AutoDOM made for it was taken by the user", async () => {
  const w = await settled({ created: true });
  w.expected.delete(7); // it left its group with that window
  assert.equal(await w.check(), null);
  w.left.add(7);
  assert.equal((await w.check()).code, "TAB_MOVED");
  assert.deepEqual(w.disowned, [[A, 7]]);
});

test("a tab opened from a lent one: the session's only when it is known that the user did not open it", async () => {
  const play = async ({ active = true, watched = true, before = () => {} }) => {
    const w = await settled();
    w.tabs.get(7).active = active;
    w.watched = watched;
    w.guard.onActivated(7);
    await tick();
    w.did("click");
    w.wait(1000);
    before(w);
    w.wait(500);
    w.tabs.set(8, { id: 8, url: TWO, windowId: 1 });
    w.holders.set(8, A);
    await w.pump(w.guard.onChild({ id: 8, openerTabId: 7, windowId: 1 }));
    return w.disowned.some(([, id]) => id === 8);
  };
  assert.equal(await play({}), false, "the session's click");
  assert.equal(await play({ before: (w) => w.guard.userInput(7) }), true, "the user's click after it");
  assert.equal(await play({ watched: false }), true, "the page cannot tell");
  assert.equal(await play({ active: false, watched: false }), false, "nobody can have clicked in the background");
});

test("a load of the page's that Firefox ends and starts again when its answer comes is still the page's", async () => {
  const w = await inFront();
  const nav = (kind, more) => w.guard.onNavigation(kind, { tabId: 7, frameId: 0, url: TWO, ...more }, { tabActive: true });
  nav("started");
  nav("request", { requestId: "9", originUrl: "https://one.test/" });
  await w.pump(new Promise((r) => setTimeout(r, 20)));
  nav("failed", { error: "NS_BINDING_ABORTED" });
  nav("started");
  w.tabs.get(7).url = TWO;
  nav("committed", { transitionType: "link", transitionQualifiers: [] });
  await w.pump(new Promise((r) => setTimeout(r, 300)));
  assert.deepEqual(w.disowned, []);
});

test("a tab opened from a created tab: the page's or the session's joins, the user's does not", async () => {
  const play = async ({ active = false, watched = true, tab = {}, before = () => {} }) => {
    const w = await settled({ created: true });
    w.tabs.get(7).active = active;
    w.watched = watched;
    w.guard.onActivated(7);
    await tick();
    before(w);
    w.tabs.set(8, { id: 8, url: TWO, windowId: 1, ...tab });
    w.holders.set(8, A);
    await w.pump(w.guard.onChild({ id: 8, openerTabId: 7, windowId: 1, ...tab }));
    return w.disowned.some(([, id]) => id === 8);
  };
  assert.equal(await play({}), false, "from the background");
  assert.equal(await play({ active: true }), false, "nobody touched the page");
  assert.equal(await play({ active: true, before: (w) => w.did("click") }), false, "the session's click");
  assert.equal(await play({ active: true, before: (w) => w.guard.userInput(7) }), true, "the user's click");
  assert.equal(await play({ tab: { active: true, pendingUrl: "chrome://newtab/" } }), true, "a new tab opened beside it");
});

test("a tab the browser gives a new id keeps what is known of it", async () => {
  const w = await settled({ created: true });
  const moves = (from, to) => {
    w.tabs.set(to, { ...w.tabs.get(from), id: to });
    w.tabs.delete(from);
    if (w.holders.has(from)) w.holders.set(to, w.holders.get(from));
    w.holders.delete(from);
    w.expected.set(to, 1);
    w.guard.replaced(to, from);
  };
  moves(7, 70);
  assert.equal(await w.pump(w.guard.check(A, 70)), null);
  w.tabs.get(70).url = TWO;
  w.guard.onNavigation("committed", { tabId: 70, frameId: 0, url: TWO, transitionType: "typed", transitionQualifiers: ["from_address_bar"] });
  await tick();
  assert.deepEqual(w.disowned, [[A, 70]]);
  moves(70, 71);
  assert.equal((await w.pump(w.guard.check(A, 71))).code, "TAB_NAVIGATED", "not told yet when the id changed");
});

// ── judge(): every combination of what is known, in the order that decides ──

test("judge: the whole table", () => {
  const { judge } = world().guardModule;
  const names = ["driven", "typed", "touched", "back", "front", "navigate", "retraced", "pressing", "acted", "watched"];
  const seen = { user: 0, session: 0, page: 0 };
  for (let bits = 0; bits < 1 << names.length; bits++) {
    const f = Object.fromEntries(names.map((n, i) => [n, !!(bits & (1 << i))]));
    for (const byPage of [true, false, null]) {
      const whose = judge({ ...f, byPage });
      const say = JSON.stringify({ ...f, byPage });
      seen[whose]++;
      // Written as what the user is owed, not as the code does it.
      if (f.driven) assert.equal(whose, "session", say);
      else if (f.typed) assert.equal(whose, "user", `typed: ${say}`);
      else if (f.touched && !f.navigate) assert.equal(whose, "user", `touched: ${say}`);
      else if (f.back && f.front && !f.navigate && !f.retraced && !f.pressing) assert.equal(whose, "user", `went back: ${say}`);
      else if (f.navigate) assert.equal(whose, "session", `navigate: ${say}`);
      else if (f.back ? f.retraced || f.pressing : f.acted && byPage !== false) assert.equal(whose, "session", `its input: ${say}`);
      else if (byPage === true && (!f.front || f.watched)) assert.equal(whose, "page", `by itself: ${say}`);
      else assert.equal(whose, "user", `not known: ${say}`);
      if (byPage === false && !f.driven && !f.navigate && !(f.back && (f.retraced || f.pressing))) assert.equal(whose, "user", `from outside: ${say}`);
    }
  }
  assert.ok(Object.values(seen).every((n) => n > 10), JSON.stringify(seen));
});

const inFront = async (options = {}) => {
  const w = await settled({ created: true });
  w.tabs.get(7).active = true;
  w.watched = options.watched ?? true;
  w.guard.onActivated(7);
  await tick();
  return w;
};
const theirs = (w) => w.disowned.some(([, id]) => id === 7);

test("C1: a created tab the session never worked in: a link the user follows there is theirs", async () => {
  const w = world({ created: true });
  w.guard.onHeld(7);
  await tick();
  w.tabs.get(7).active = w.watched = true;
  w.guard.onActivated(7);
  await tick();
  w.wait(2000);
  w.guard.userInput(7);
  w.load(TWO, { by: PAGE });
  await w.check();
  assert.equal(theirs(w), true);
});

test("a created tab's first page is its own, however its events and the answer about it are ordered", async () => {
  for (const how of ["events after", "commit missed", "answered late"]) {
    const w = world({ created: true });
    w.tabs.get(7).url = how === "commit missed" ? ONE : "";
    w.guard.onHeld(7);
    if (how === "events after") await tick();
    if (how !== "commit missed") w.load(ONE);
    await w.check();
    assert.equal(theirs(w), false, how);
  }
});

test("C2: the user clicks, then looks at another tab while the page moves on", async () => {
  const w = await inFront();
  w.guard.userInput(7);
  w.wait(1500);
  w.tabs.get(7).active = false;
  w.starts(TWO, PAGE);
  assert.equal((await w.check({ tool: "navigate", params: { url: ONE } })).code, "TAB_NAVIGATED", "already while it is on its way");
  assert.equal(theirs(w), true);
  const later = await inFront();
  later.guard.userInput(7);
  later.wait(1500);
  later.tabs.get(7).active = false;
  later.load(TWO, { by: PAGE });
  await later.check();
  assert.equal(theirs(later), true);
});

test("C3: location.replace() after the user's click is theirs", async () => {
  const w = await inFront();
  w.guard.userInput(7);
  w.load(TWO, { by: PAGE, qualifiers: ["client_redirect"] });
  await w.check();
  assert.equal(theirs(w), true);
});

test("C4: an address the user types while the session's navigate still loads is theirs, and so is a load it did not ask for", async () => {
  for (const [how, by] of [[TYPED, undefined], [{}, OUTSIDE]]) {
    const w = await inFront();
    const end = w.guard.begin(7, "navigate", { url: `${PAGE}/slow` });
    w.starts(`${PAGE}/slow`, OUTSIDE);
    w.load(TWO, { ...how, by });
    await w.check();
    end();
    assert.equal(theirs(w), true, JSON.stringify(how));
  }
  const own = await inFront();
  const end = own.guard.begin(7, "navigate", { url: TWO.replace("https:", "http:") });
  own.load(TWO, { by: OUTSIDE });
  end();
  assert.equal(await own.check(), null, "the browser went to https by itself");
});

test("I2, N2: input while a tool waits, looks for its target or runs a script is the user's", async () => {
  for (const [tool, users] of [["wait_for_navigation", true], ["wait_for_new_tab", true], ["wait_for_popup", true], ["wait_for_text", true], ["click", true], ["type_text", true], ["execute_async_script", true]]) {
    const w = await inFront();
    const end = w.guard.begin(7, tool, {});
    w.wait(400); // it looks for its target, or its script runs on
    w.guard.userInput(7);
    w.load(TWO, { by: PAGE });
    end();
    await w.check();
    assert.equal(theirs(w), users, tool);
  }
});

test("I4: the page's own slow move in front does not cost the session its tab when it navigates meanwhile", async () => {
  const w = await inFront();
  w.starts(TWO, PAGE);
  assert.equal(await w.check({ tool: "navigate", params: { url: ONE } }), null);
  assert.equal(theirs(w), false);
});

test("a page that moves on before its watcher has answered: too soon for anybody to have clicked", async () => {
  const w = await inFront();
  w.guard.onNavigation("started", { tabId: 7, frameId: 0, url: TWO });
  w.guard.onNavigation("request", { tabId: 7, frameId: 0, url: TWO, initiator: PAGE }, { tabActive: true });
  w.commits(TWO);
  w.load(`${PAGE}/hopped`, { by: PAGE }); // at once, in the same turn
  await w.check();
  assert.equal(theirs(w), false);
  const unwatched = await inFront({ watched: false });
  unwatched.wait(1000);
  unwatched.load(TWO, { by: PAGE });
  await unwatched.check();
  assert.equal(theirs(unwatched), true);
});

test("R2: while the user drives the tab for the session, what they open is the session's", async () => {
  const w = await inFront();
  w.driven = true;
  w.guard.userInput(7);
  w.load(TWO, TYPED);
  assert.equal(await w.check(), null);
  w.starts(`${PAGE}/last`, PAGE);
  await w.pump(w.guard.handedOver(7));
  w.driven = false;
  w.commits(`${PAGE}/last`);
  assert.equal(await w.check(), null, "also what was still loading when it ended");
  assert.equal(theirs(w), false);
  w.wait(5000);
  w.load(ONE, TYPED);
  await w.check();
  assert.equal(theirs(w), true, "after that the rule is back");
});

test("a page nobody knows after a restart stays open", async () => {
  const w = world({ created: true });
  w.guard.expect(7, null);
  assert.equal((await w.pump(w.guard.usersPage(7).then((users) => ({ users })))).users, true);
});

test("N2: what a tool did after the user's input is the tool's, and so are the soft signs a page script leaves", async () => {
  const w = await inFront();
  const end = w.guard.begin(7, "click", {});
  w.guard.userInput(7);
  w.wait(300);
  w.guard.acted(7); // it found the target now
  w.guard.userInput(7, { soft: true });
  w.load(TWO, { by: PAGE });
  end();
  assert.equal(await w.check(), null);
  assert.equal(theirs(w), false);
  w.wait(5000);
  w.guard.userInput(7, { soft: true });
  w.load(ONE, { by: PAGE });
  await w.check();
  assert.equal(theirs(w), true, "with no tool running they are the user's");
});

test("N3: input on the page the session has left since says nothing about the new one", async () => {
  for (const goOn of [(w) => w.changes("history", `${TWO}?t=1`), (w) => w.load(`${TWO}?t=1`, { by: PAGE })]) {
    const w = await inFront();
    w.guard.userInput(7);
    w.wait(1000);
    const end = w.guard.begin(7, "navigate", { url: TWO });
    w.load(TWO, { by: OUTSIDE });
    end();
    w.wait(200);
    goOn(w);
    assert.equal(await w.check(), null);
    assert.equal(theirs(w), false);
  }
  const during = await inFront();
  const end = during.guard.begin(7, "navigate", { url: TWO });
  during.starts(TWO, OUTSIDE);
  during.wait(500);
  during.guard.userInput(7);
  during.commits(TWO);
  end();
  await during.check();
  during.wait(500);
  during.load(`${PAGE}/link`, { by: PAGE });
  await during.check();
  assert.equal(theirs(during), true, "input that came after it began still counts");
});

test("N4: the user reloads, then the page changes its own address: still the session's", async () => {
  const w = await inFront();
  w.load(ONE, { type: "reload" });
  await tick();
  w.wait(200);
  w.changes("history", `${ONE}?t=1`);
  const r = await w.check();
  assert.equal(r.code, "TAB_NAVIGATED");
  assert.match(r.error, /reloaded/);
  assert.equal(theirs(w), false);
  w.load(ONE, { type: "reload" });
  w.wait(200);
  w.guard.userInput(7);
  w.load(TWO, { by: PAGE });
  await w.check();
  assert.equal(theirs(w), true, "a link the user follows after it is theirs");
});

test("N1: a tab the user has taken over is never closed; one they show a workflow in, when they opened something there", async () => {
  const is = (w) => w.pump(w.guard.usersPage(7).then((users) => ({ users }))).then((r) => r.users);
  const taken = await inFront();
  taken.driven = "takeover";
  assert.equal(await is(taken), "takeover");
  const agents = await inFront();
  agents.driven = "recording";
  agents.did("click");
  agents.load(TWO, { by: PAGE });
  assert.equal(await is(agents), false, "only the agent worked in it");
  const shown = await inFront();
  shown.driven = "recording";
  shown.guard.userInput(7);
  shown.load(TWO, { by: PAGE });
  assert.equal(shown.marks.get(7), "opened", "the tab's record keeps that");
  await shown.pump(shown.guard.handedOver(7));
  shown.driven = false;
  assert.equal(shown.marks.get(7), undefined, "handed back it is the session's");
  shown.marks.set(7, "takeover"); // from before the extension was reloaded
  const end = shown.guard.begin(7, "navigate", { url: ONE });
  shown.load(ONE, { by: OUTSIDE });
  end();
  await shown.check();
  assert.equal(shown.marks.get(7), undefined, "and so is a page it opens itself");
});

test("a call that waits for a page that is gone is answered when the tab becomes the user's", async () => {
  for (const tool of ["execute_async_script", "extract_text"]) {
    const w = await inFront();
    const running = w.guard.run(A, 7, tool, {}, () => new Promise(() => {})); // Chrome never answers for that page
    await tick();
    w.wait(400);
    w.guard.userInput(7);
    w.load(TWO, { by: PAGE });
    const r = await w.pump(running);
    assert.deepEqual([r.code, r.theirs], ["TAB_NAVIGATED", true], tool);
  }
});

test("a lent tab: a call that waits for a page the user has left is answered, and the tab stays with the session", async () => {
  for (const how of [{ by: PAGE }, { type: "typed", qualifiers: ["from_address_bar"] }]) {
    const w = await settled();
    w.tabs.get(7).active = w.watched = true;
    w.guard.onActivated(7);
    const running = w.guard.run(A, 7, "execute_async_script", {}, () => new Promise(() => {}));
    await tick();
    w.wait(4000);
    if (how.by) w.guard.userInput(7);
    w.load(TWO, how);
    const r = await w.pump(running);
    assert.deepEqual([r.code, r.theirs], ["TAB_NAVIGATED", undefined]);
    assert.equal(theirs(w), false);
  }
});

test("input counts from when it happened, not from when it is told of", async () => {
  const w = await inFront();
  const sent = w.guard.ownInput(7);
  w.wait(40);
  sent();
  w.wait(30);
  w.guard.userInput(7, { at: 6030 }); // while it was being sent, told of 40 ms later
  w.load(TWO, { by: PAGE });
  assert.equal(await w.check(), null);
  const other = await inFront();
  other.guard.ownInput(7)();
  other.wait(120);
  other.guard.userInput(7);
  other.load(TWO, { by: PAGE });
  await other.check();
  assert.equal(theirs(other), true, "a click 120 ms after AutoDOM's is the user's");
});

test("a script whose page is left by nobody in particular gets an answer too; other tools go on waiting", async () => {
  const w = await settled();
  const script = w.guard.run(A, 7, "execute_code", {}, () => new Promise(() => {}));
  await tick();
  w.load(TWO, { by: PAGE });
  assert.match((await w.pump(script)).error, /page was left/);
  let loaded;
  const navigate = w.guard.run(A, 7, "navigate", { url: ONE }, () => new Promise((r) => (loaded = r)));
  await tick();
  w.load(ONE, { by: OUTSIDE });
  await w.timersRun();
  loaded({ ok: true });
  assert.deepEqual(await w.pump(navigate), { ok: true });
});

test("run() never answers undefined: a lent tab where the user types an address while navigate loads, or a tool without a result", async () => {
  const w = await settled();
  const navigate = w.guard.run(A, 7, "navigate", { url: ONE }, () => new Promise(() => {}));
  await tick();
  w.load(TWO, TYPED);
  assertNavigated(await w.pump(navigate));
  assert.equal(theirs(w), false, "it was lent, so the session keeps it");
  for (const tool of ["click", "navigate", "extract_text", "execute_code", "list_tabs"]) {
    assert.match((await w.run(tool, async () => undefined, { url: ONE })).error, /no answer/, tool);
  }
});

test("no stop message passes on a secret of an address", async () => {
  const before = "https://example.com/one?token=s3cret-a";
  const after = "https://example.com/two#access_token=s3cret-b&tab=1";
  const clean = (r) => assert.ok(r && !JSON.stringify(r).includes("s3cret") && r.error.includes("REDACTED"), JSON.stringify(r));
  const on = async (options) => {
    const w = world(options);
    w.tabs.get(7).url = before;
    assert.equal(await w.check(), null);
    w.did("click");
    w.wait(5000);
    return w;
  };
  let w = await on();
  w.load(after);
  const moved = await w.check();
  clean(moved);
  assert.equal(moved.code, "TAB_NAVIGATED");
  assert.ok(!moved.error.includes("go back with navigate"), "a masked address cannot be gone back to by url");

  w = await on({ created: true });
  w.load(after);
  clean(await w.check());

  w = await on();
  w.tabs.get(7).groupId = -1;
  clean(await w.check());

  w = await on();
  w.tabs.delete(7);
  clean(await w.check());
});
