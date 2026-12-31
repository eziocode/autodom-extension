// A private window has cookies of its own. In Chromium nothing on the tab says so, and
// chrome.cookies takes the normal windows' cookies unless it is told the store.
import test from "node:test";
import assert from "node:assert/strict";
import { loadSw, plain } from "./helpers/sw-harness.mjs";

const URL_ = "https://crm.test/lead/7";
const cookie = (name, value, storeId) => ({ name, value, storeId, domain: "crm.test", hostOnly: true, path: "/", secure: true, session: true });

// Both windows are signed in to the same site, as different users.
async function start({ incognito = true, stores, scripts, local } = {}) {
  const jar = [cookie("sid", "the user's", "0"), cookie("theme", "dark", "0"), cookie("sid", "private", "1")];
  const fetched = [];
  const caches = [];
  const matches = (q) => (c) => c.storeId === (q.storeId ?? "0") && (q.name == null || c.name === q.name);
  const sw = loadSw({
    tab: { incognito },
    local,
    scripts,
    globals: {
      fetch: async (url, init) => {
        fetched.push(init?.credentials);
        caches.push(init?.cache);
        return new Response("body", { headers: { "content-type": "text/plain" } });
      },
    },
    setup(chrome) {
      chrome.extension.isAllowedIncognitoAccess = async () => true;
      chrome.cookies = {
        getAllCookieStores: async () => stores ?? [{ id: "0", tabIds: incognito ? [] : [1] }, { id: "1", tabIds: incognito ? [1] : [] }],
        getAll: async (q) => jar.filter(matches(q)).map((c) => ({ ...c })),
        get: async (q) => jar.find(matches(q)) ?? null,
        set: async ({ name, value, storeId = "0" }) => {
          const at = jar.findIndex(matches({ name, storeId }));
          if (at >= 0) jar.splice(at, 1);
          jar.push(cookie(name, value, storeId));
          return jar.at(-1);
        },
        remove: async (q) => {
          const at = jar.findIndex(matches(q));
          return at < 0 ? null : jar.splice(at, 1)[0];
        },
      };
    },
  });
  await new Promise((r) => setTimeout(r, 25));
  await sw.tool("pin_tab", { tabId: 1 });
  const call = async (...args) => plain((await sw.tool(...args)).result);
  const values = (storeId) => Object.fromEntries(jar.filter((c) => c.storeId === storeId).map((c) => [c.name, c.value]));
  return { sw, call, values, fetched, caches };
}
const USERS = { sid: "the user's", theme: "dark" };

test("Chromium: in an incognito tab the cookie tools use that window's cookies only", async () => {
  const { call, values } = await start();
  assert.deepEqual((await call("get_cookies", {})).cookies.map((c) => c.name), ["sid"]);
  assert.equal((await call("set_cookie", { name: "theme", value: "light" })).success, true);
  assert.deepEqual([values("0"), values("1")], [USERS, { sid: "private", theme: "light" }]);
  await call("delete_cookie", { name: "sid" });
  assert.deepEqual([values("0"), values("1")], [USERS, { theme: "light" }]);
  assert.equal((await call("clear_cookies", {})).cleared, 1);
  assert.deepEqual([values("0"), values("1")], [USERS, {}]);
});

test("Chromium: a normal tab keeps to the normal cookies", async () => {
  const { call, values } = await start({ incognito: false });
  assert.equal((await call("clear_cookies", {})).cleared, 2);
  assert.deepEqual([values("0"), values("1")], [{}, { sid: "private" }]);
});

test("no store is known for the incognito tab: an error, never the normal cookies", async () => {
  const { call, values } = await start({ stores: [{ id: "0", tabIds: [] }] });
  for (const [tool, params] of [["get_cookies", {}], ["set_cookie", { name: "sid", value: "x" }], ["delete_cookie", { name: "sid" }], ["clear_cookies", {}]]) {
    assert.match((await call(tool, params)).error ?? "", /incognito/, tool);
  }
  assert.deepEqual(values("0"), USERS);
});

test("undo data of a cookie names the incognito store", async () => {
  const { sw } = await start();
  const pre = plain(await sw.run(`chrome.tabs.get(1).then((tab) => _undoPreState("set_cookie", { name: "sid" }, tab))`));
  assert.equal(pre.storeId, "1");
  assert.equal(pre.cookies[0].previous.value, "private");
  // A click that adds a cookie: which store it went to has to be known.
  const click = { tool: "click", params: {}, before: { url: URL_, cookieNames: [] }, after: { url: URL_, cookieNames: ["new"] } };
  const opsFor = (pre) => plain(sw.run(`AutoDOMWorkflow.undoOpsForToolCall(${JSON.stringify({ ...click, pre })}).ops`)).filter((op) => op.type === "cookies");
  assert.deepEqual(opsFor({ storeId: "1" }).map((op) => op.storeId), ["1"]);
  assert.deepEqual(opsFor({ error: "could not read the cookies before the call" }), []);
});

test("the raw fetch tools never send the normal windows' cookies from an incognito tab", async () => {
  for (const tool of ["fetch_page_source", "browser_fetch_raw", "verify_artifact_counts"]) {
    const { call, fetched } = await start();
    const r = await call(tool, { url: "https://bank.test/statement" }); // another site, and no question: no login is used
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.match(r.note, /without cookies/);
    const asked = await call(tool, { url: "https://crm.test/api", credentials: "include" });
    assert.match(asked.error, /incognito/);
    assert.deepEqual(fetched, ["omit"], tool);
  }
  const normal = await start({ incognito: false });
  const r = await normal.call("fetch_page_source", { url: "https://crm.test/api" });
  assert.deepEqual([normal.fetched, r.note], [["include"], undefined]);
});

test("the private tab closes after the check of a raw fetch: still no normal login", async () => {
  for (const local of [undefined, { isolationEnabled: false }]) {
    for (const credentials of [undefined, "include"]) {
      const { sw, call, fetched } = await start({ local });
      // Without isolation the normal tab in front is what is left.
      sw.tabs.set(2, { id: 2, windowId: 2, active: true, incognito: false, url: "https://bank.test/", status: "complete" });
      sw.run(`{ const check = _bridgePolicyCheck; _bridgePolicyCheck = async (...args) => { const r = await check(...args); __close(); return r; }; }`.replace("__close()", "chrome.__close()"));
      sw.chrome.__close = () => {
        sw.tabs.delete(1);
        sw.chrome.tabs.onRemoved.fire(1, {});
      };
      const r = await call("fetch_page_source", { url: "https://bank.test/statement", ...(credentials && { credentials }) });
      if (credentials) assert.match(r.error, /incognito/);
      assert.deepEqual(fetched, credentials ? [] : ["omit"], JSON.stringify(r));
    }
  }
});

test("a session whose private tab has closed fetches without the login, and asks nothing", async () => {
  const { sw, fetched, caches } = await start();
  const session = { session: { start: true } };
  const call = async (tool, params) => plain((await sw.tool(tool, params, "ses_00000000000000aa", session)).result);
  await sw.tool("unpin_tab", {});
  assert.equal((await call("pin_tab", { tabId: 1 })).pinned, true);
  sw.tabs.delete(1);
  sw.chrome.tabs.onRemoved.fire(1, {});
  assert.match((await call("extract_text", {})).error, /TAB_CLOSED/);
  const r = await call("fetch_page_source", { url: "https://bank.test/statement" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match((await call("fetch_page_source", { url: "https://bank.test/statement", credentials: "include" })).error, /incognito/);
  assert.deepEqual([fetched, caches], [["omit"], ["no-store"]]);
});

test("the chat asks nothing about a login for a raw fetch from an incognito tab", async () => {
  for (const incognito of [true, false]) {
    const { sw, fetched } = await start({ incognito });
    const asked = [];
    sw.ctx.__asked = asked;
    sw.run(`AutoDOMActionGate.requestDecision = async (request) => { __asked.push(!!AutoDOMActionGate.siteDataNeed(request.toolName, request.params, request.pageUrl)); return { allowed: true }; }`);
    const r = plain(await sw.run(`executeAgentTool("fetch_page_source", { url: "https://bank.test/statement" }, _makeCallContext({ origin: "agent", tabId: 1, windowId: 1 }))`));
    assert.deepEqual([asked, fetched], [[!incognito], [incognito ? "omit" : "include"]], JSON.stringify(r));
  }
});

test("without isolation: open_new_tab never opens in an incognito window by itself, navigate says where it is", async () => {
  const { sw, call } = await start({ local: { isolationEnabled: false } });
  const windows = [{ id: 1, type: "normal", incognito: true, focused: true }, { id: 2, type: "normal", incognito: false }];
  const [created, raised] = [[], []];
  sw.chrome.windows.getLastFocused = async () => ({ ...windows[0] });
  sw.chrome.windows.getAll = async () => windows;
  sw.chrome.windows.update = async (id, props) => void raised.push([id, props.focused]);
  sw.chrome.tabs.create = async (props) => {
    created.push(plain(props));
    const tab = { id: 50 + created.length, status: "complete", incognito: false, ...props };
    sw.tabs.set(tab.id, tab);
    return { ...tab };
  };
  sw.chrome.tabs.update = async (id, props) => Object.assign(sw.tabs.get(id), props);
  assert.match((await call("navigate", { url: "https://crm.test/x", waitUntil: "none" })).note, /incognito/);
  await call("unpin_tab", {});
  await sw.run(`AutoDOMTabGroup.release("codex", "finish_session")`); // a client that chose no incognito tab
  assert.equal((await call("open_new_tab", { url: "https://a.test/" })).success, true);
  assert.equal((await call("open_new_tab", { url: "https://b.test/", active: false })).success, true);
  assert.deepEqual(created, [{ url: "https://a.test/", active: true, windowId: 2 }, { url: "https://b.test/", active: false, windowId: 2 }]);
  assert.deepEqual(raised, [[2, true]], "a tab that is to be in front is not left behind the incognito window");
  await call("pin_tab", { tabId: 51 });
  assert.equal((await call("navigate", { url: "https://a.test/y", waitUntil: "none" })).note, undefined);
});
