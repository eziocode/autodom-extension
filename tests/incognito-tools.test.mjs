// `incognito` on the tools that open a tab, in the service worker of both builds.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { toFirefoxManifest } from "../scripts/firefox-manifest.mjs";
import { event, loadSw, plain } from "./helpers/sw-harness.mjs";

const A = "ses_aaaaaaaaaaaaaaaa";
const WHY = { incognito: true, incognitoReason: "user asked" };

// Window 1 is a normal one, window 2 an incognito one; each shows a page of the user's.
async function world({ gecko = false, last = 1, isolation, local } = {}) {
  const tabs = new Map([
    [10, { id: 10, windowId: 1, index: 0, active: true, incognito: false, url: "https://user.test/", title: "User" }],
    [20, { id: 20, windowId: 2, index: 0, active: true, incognito: true, url: "https://secret.test/page", title: "Secret page" }],
  ]);
  const state = { allowed: true, last, stored: {} };
  let nextId = 100;
  const area = (name) => ({
    get: async (keys, cb) => {
      const out = Object.fromEntries([].concat(keys ?? Object.keys(state.stored)).filter((k) => k in (local || {})).map((k) => [k, local[k]]));
      if (typeof cb === "function") cb(out);
      return out;
    },
    set: async (o, cb) => {
      for (const [k, v] of Object.entries(o)) state.stored[`${name} ${k}`] = structuredClone(plain(v));
      if (typeof cb === "function") cb();
    },
    remove: async () => {},
  });
  const windowOf = (id, populate) => ({ id, type: "normal", incognito: id === 2, focused: id === state.last, ...(populate && { tabs: [...tabs.values()].filter((t) => t.windowId === id) }) });
  const sw = loadSw({
    gecko,
    noTabGroups: true,
    setup(c) {
      c.storage = { local: area("local"), session: area("session"), onChanged: event() };
      c.extension.isAllowedIncognitoAccess = async () => state.allowed;
      c.windows = {
        onCreated: event(), onRemoved: event(), onFocusChanged: event(),
        get: async (id, o) => windowOf(id, o?.populate),
        getAll: async (o) => [1, 2].map((id) => windowOf(id, o?.populate)),
        getLastFocused: async () => windowOf(state.last),
        update: async (id) => windowOf(id),
      };
      Object.assign(c.tabs, {
        get: async (id) => {
          if (!tabs.has(id)) throw new Error(`No tab with id: ${id}`);
          return { ...tabs.get(id) };
        },
        query: async (q = {}) => [...tabs.values()].filter((t) => (q.active == null || t.active === q.active) && (!q.currentWindow || t.windowId === state.last) && (q.windowId == null || t.windowId === q.windowId)).map((t) => ({ ...t })),
        create: async ({ url, windowId = state.last }) => {
          const tab = { id: nextId++, windowId, index: 1, active: false, incognito: windowId === 2, url, title: "", status: "complete" };
          tabs.set(tab.id, tab);
          return { ...tab };
        },
        update: async (id, props) => {
          Object.assign(tabs.get(id), props.url ? { url: props.url } : {});
          return { ...tabs.get(id) };
        },
        remove: async (id) => void tabs.delete(id),
        goBack: async () => {},
      });
    },
  });
  await new Promise((r) => setTimeout(r, 25));
  let started = false;
  const call = async (tool, params = {}) => {
    const fields = isolation === false ? { isolation: false } : {};
    const { result } = await sw.tool(tool, params, A, { session: { start: !started }, ...fields });
    started = true;
    return plain(result);
  };
  const opened = () => [...tabs.values()].filter((t) => t.id >= 100);
  return { sw, state, tabs, call, opened };
}
const NAV = { url: "https://a.test/", waitUntil: "none" };

for (const gecko of [false, true]) {
  const kind = gecko ? "Firefox" : "Chromium";

  test(`${kind}: navigate and open_new_tab with incognito open there and say why; the session stays`, async () => {
    for (const [tool, params] of [["navigate", NAV], ["browser_navigate", NAV], ["open_new_tab", { url: "https://a.test/" }], ["browser_tabs", { action: "new", url: "https://a.test/" }]]) {
      const w = await world({ gecko });
      const r = await w.call(tool, { ...params, ...WHY });
      assert.deepEqual([r.error, r.incognito, r.incognitoReason, r.__private], [undefined, true, "user asked", true], tool);
      assert.deepEqual(w.opened().map((t) => t.windowId), [2], tool);
      await w.call("open_new_tab", { url: "https://b.test/" });
      assert.deepEqual(w.opened().map((t) => t.windowId), [2, 2], tool);
    }
  });

  test(`${kind}: access off: INCOGNITO_OFF with the setting's name, and nothing opens`, async () => {
    for (const [tool, params] of [["navigate", NAV], ["open_new_tab", { url: "https://a.test/" }]]) {
      const w = await world({ gecko });
      w.state.allowed = false;
      const r = await w.call(tool, { ...params, ...WHY });
      assert.equal(r.code, "INCOGNITO_OFF");
      assert.equal(r.stop, true, "what was sent after it does not run on another tab");
      assert.match(r.error, gecko ? /Run in Private Windows/ : /Allow in Incognito/);
      assert.equal(w.opened().length, 0);
    }
  });
}

test("a session that works in a normal tab: navigate with the other value and a reason gets a new tab", async () => {
  const w = await world();
  const first = await w.call("navigate", NAV);
  assert.equal(first.incognito, undefined, "nothing was asked, nothing is said");
  assert.equal((await w.call("navigate", { ...NAV, incognito: true })).code, "INCOGNITO_REASON");
  assert.equal(w.opened().length, 1);
  const r = await w.call("navigate", { ...NAV, ...WHY });
  assert.deepEqual([r.incognito, r.autoCreatedTab], [true, true]);
  assert.deepEqual(w.opened().map((t) => t.windowId), [1, 2]);
  assert.equal((await w.call("navigate", { ...NAV, ...WHY })).autoCreatedTab, undefined, "it is there already");
  assert.equal((await w.call("get_pinned_tab")).incognito, true);
  const back = await w.call("navigate", { ...NAV, incognito: false, incognitoReason: "user asked" });
  assert.equal(back.incognito, false);
  assert.deepEqual(w.opened().map((t) => t.windowId), [1, 2, 1]);
});

test("the user is in an incognito window and nothing is said: incognito, and the reply says so; false wins", async () => {
  const w = await world({ last: 2 });
  assert.match((await w.call("navigate", NAV)).incognitoReason, /used last/);
  const other = await world({ last: 2 });
  assert.equal((await other.call("navigate", { ...NAV, incognito: false })).incognito, false);
  assert.deepEqual(other.opened().map((t) => t.windowId), [1]);
});

test("in a batch: the first step, and a later one", async () => {
  const w = await world();
  await w.call("batch_actions", { actions: [{ tool: "navigate", args: { ...NAV, ...WHY } }] });
  assert.deepEqual(w.opened().map((t) => t.windowId), [2]);
  const later = await world();
  await later.call("batch_actions", { actions: [{ tool: "navigate", args: NAV }, { tool: "navigate", args: { ...NAV, ...WHY } }] });
  assert.deepEqual(later.opened().map((t) => t.windowId), [1, 2]);
});

test("isolation off: the same two parameters; without them the tab in front is used as ever", async () => {
  const w = await world({ isolation: false });
  const r = await w.call("open_new_tab", { url: "https://a.test/", ...WHY });
  assert.deepEqual([r.error, r.incognito], [undefined, true]);
  assert.deepEqual(w.opened().map((t) => t.windowId), [2]);
  const own = await world({ isolation: false });
  assert.match((await own.call("pin_tab", { tabId: 20 })).note, /incognito:false/);
  assert.equal((await own.call("open_new_tab", { url: "https://a.test/" })).incognito, true, "it chose an incognito tab");
  const front = await world({ isolation: false, last: 2 });
  await front.call("open_new_tab", { url: "https://a.test/" });
  assert.deepEqual([own, front].map((x) => x.opened().map((t) => t.windowId)), [[2], [1]], "never because the user is there");
  const off = await world({ isolation: false });
  off.state.allowed = false;
  assert.equal((await off.call("open_new_tab", { url: "https://a.test/", ...WHY })).code, "INCOGNITO_OFF");
  assert.equal((await off.call("navigate", { ...NAV, ...WHY })).code, "INCOGNITO_OFF");
  assert.equal(off.opened().length, 0);
  assert.equal(off.tabs.get(10).url, "https://user.test/");
});

test("every list shows the user's incognito tab to a normal session, marked, and tells the server", async () => {
  const w = await world();
  await w.call("navigate", NAV);
  for (const [tool, params, tabsOf] of [
    ["list_tabs", { all: true }, (r) => r.tabs],
    ["browser_tabs", { action: "list", all: true }, (r) => r.tabs],
    ["list_popups", {}, (r) => r.windows.flatMap((x) => x.tabs)],
    ["batch_actions", { actions: [{ tool: "list_tabs", args: { all: true } }] }, (r) => r.results[0].result.tabs],
  ]) {
    const r = await w.call(tool, params);
    const tab = tabsOf(r).find((t) => t.id === 20);
    assert.deepEqual([tab.url, tab.title, tab.incognito], ["https://secret.test/page", "Secret page", true], tool);
    assert.equal(r.__private, "seen", tool);
    assert.equal(tabsOf(r).find((t) => t.id === 10).incognito === true, false, tool);
  }
  assert.equal((await w.call("list_tabs")).__private, undefined, "its own tabs only");
  assert.equal((await w.call("switch_tab", { tabId: 20 })).code, "TAB_IN_USE", "seeing is not touching");
});

test("nothing of an incognito tab is stored by the extension, also after a normal session has listed it", async () => {
  const w = await world();
  await w.call("navigate", NAV);
  await w.call("list_tabs", { all: true });
  const refused = await w.call("workflow_save", { workflow: { name: "Secret page", steps: [{ action: "navigate", url: "https://x.test/" }] } });
  assert.equal(refused.code, "INCOGNITO_NOT_SAVED");
  assert.equal((await w.call("workflow_save", { workflow: { name: "Mine", steps: [{ action: "navigate", url: "https://x.test/" }] } })).ok, true);
  await w.call("navigate", { url: "https://hidden.test/", waitUntil: "none", ...WHY });
  assert.equal((await w.call("workflow_record_start")).code, "INCOGNITO_NOT_SAVED");
  await new Promise((r) => setTimeout(r, 700));
  const text = JSON.stringify(w.state.stored);
  assert.doesNotMatch(text, /secret\.test|Secret page|hidden\.test/);
  assert.match(text, new RegExp(`{"id":"${A}","incognito":true}`));
});

test("both packages: one copy of the extension serves both kinds of window", () => {
  const manifest = JSON.parse(readFileSync(new URL("../extension/manifest.json", import.meta.url), "utf8"));
  assert.equal(manifest.incognito, "spanning");
  assert.equal(toFirefoxManifest(manifest).incognito, "spanning");
});
