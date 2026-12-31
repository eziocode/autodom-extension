// A private window has cookies of its own. In Chromium nothing on the tab says so, and
// chrome.cookies takes the normal windows' cookies unless it is told the store.
import test from "node:test";
import assert from "node:assert/strict";
import { loadSw, plain } from "./helpers/sw-harness.mjs";

const URL_ = "https://crm.test/lead/7";
const cookie = (name, value, storeId) => ({ name, value, storeId, domain: "crm.test", hostOnly: true, path: "/", secure: true, session: true });

// Both windows are signed in to the same site, as different users.
async function start({ incognito = true, stores, scripts } = {}) {
  const jar = [cookie("sid", "the user's", "0"), cookie("theme", "dark", "0"), cookie("sid", "private", "1")];
  const fetched = [];
  const matches = (q) => (c) => c.storeId === (q.storeId ?? "0") && (q.name == null || c.name === q.name);
  const sw = loadSw({
    tab: { incognito },
    scripts,
    globals: {
      fetch: async (url, init) => {
        fetched.push(init?.credentials);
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
  return { sw, call, values, fetched };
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
