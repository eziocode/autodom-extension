// Where an agent may send a tab: websites. A local file only when the user opened files up to
// the extension in Chrome, and never a hidden file or a key.
import test from "node:test";
import assert from "node:assert/strict";
import { plain, ready } from "./helpers/sw-harness.mjs";

async function worker({ files = false, gecko = false } = {}) {
  const sw = await ready({ gecko });
  const went = [];
  sw.chrome.extension = { isAllowedFileSchemeAccess: (cb) => (cb ? cb(files) : Promise.resolve(files)) };
  const update = sw.chrome.tabs.update;
  sw.chrome.tabs.update = async (...a) => {
    const o = a.at(-1);
    if (o?.url) went.push(o.url);
    return typeof update === "function" ? (await update(...a).catch?.(() => null)) || { id: 1, url: o?.url } : { id: 1, url: o?.url };
  };
  const create = sw.chrome.tabs.create;
  sw.chrome.tabs.create = async (o) => {
    if (o?.url) went.push(o.url);
    return typeof create === "function" ? (await create(o)) || { id: 9, url: o?.url } : { id: 9, url: o?.url };
  };
  return { sw, went, go: async (tool, params) => plain((await sw.tool(tool, params)).result) };
}

test("websites and an empty page", async () => {
  const w = await worker();
  for (const url of ["https://a.test/x", "http://localhost:3000/", "about:blank", "HTTPS://A.TEST/"]) {
    const r = await w.go("navigate", { url, waitUntil: "none" });
    assert.equal(r.error, undefined, `${url}: ${JSON.stringify(r)}`);
  }
  assert.equal(w.went.length, 4);
});

for (const gecko of [false, true]) test(`nothing else, whichever tool asks (${gecko ? "Firefox" : "Chromium"})`, async () => {
  const w = await worker({ files: true, gecko });
  for (const url of [
    "javascript:alert(1)", " javascript:alert(1)", "java\nscript:alert(1)", "data:text/html,<h1>x</h1>", "blob:https://a.test/1", "chrome://settings", "chrome-extension://" + "a".repeat(32) + "/x.html",
    "view-source:https://a.test/", "about:srcdoc", "filesystem:https://a.test/", "devtools://devtools/x", "ftp://a.test/",
    "moz-extension://22222222-2222-4222-8222-222222222222/x.html", "about:config", "about:reader?url=https://a.test/", "resource://gre/",
  ]) {
    for (const [tool, params] of [["navigate", { url, waitUntil: "none" }], ["open_new_tab", { url }], ["batch_actions", { actions: [{ tool: "navigate", params: { url, waitUntil: "none" } }] }]]) {
      const r = JSON.stringify(await w.go(tool, params));
      assert.match(r, /http|not allowed/, `${tool} ${url}: ${r}`);
    }
  }
  assert.deepEqual(w.went, []);
});

test("tools that fetch an address or start something there, and workflow steps", async () => {
  const w = await worker();
  let fetched = 0;
  w.sw.ctx.fetch = async () => ((fetched += 1), new Response("x"));
  for (const [tool, params] of [
    ["fetch_page_source", { url: "file:///etc/hosts", credentials: "omit" }],
    ["browser_fetch_raw", { url: "file:///etc/hosts", credentials: "omit" }],
    ["har_start", { url: "data:text/html,x" }],
    ["workflow_record_start", { url: "javascript:alert(1)" }],
    ["browser_tabs", { action: "new", url: "data:text/html,x" }],
  ]) {
    assert.match(JSON.stringify(await w.go(tool, params)), /takes http/, tool);
  }
  const run = JSON.stringify(await w.go("workflow_run", { workflow: { id: "wf_x", name: "x", steps: [{ action: "navigate", url: "data:text/html,x" }] } }));
  assert.match(run, /takes http/, run);
  assert.equal(fetched, 0);
  assert.deepEqual(w.went.filter((u) => u !== "about:blank"), []);
});

test("a local file: only with Chrome's switch, and the answer says where it is", async () => {
  const off = await worker();
  const no = await off.go("navigate", { url: "file:///Users/ana/site/index.html", waitUntil: "none" });
  assert.match(no.error, /Allow access to file URLs/);
  assert.deepEqual(off.went, []);
  const on = await worker({ files: true });
  assert.equal((await on.go("navigate", { url: "file:///Users/ana/site/index.html", waitUntil: "none" })).error, undefined);
  for (const url of ["file:///Users/ana/.ssh/config", "file:///Users/ana/.env", "file:///Users/ana/%2Essh/config", "file:///Users/ana/Documents/server.pem", "file:///Users/ana/Documents/id_rsa"]) {
    assert.match((await on.go("navigate", { url, waitUntil: "none" })).error, /hidden|private/, url);
  }
  assert.equal(on.went.length, 1);
});

test("Firefox opens no local file for an add-on, and says so", async () => {
  const w = await worker({ files: true, gecko: true });
  for (const [tool, params] of [["navigate", { url: "file:///Users/ana/site/index.html", waitUntil: "none" }], ["open_new_tab", { url: "file:///Users/ana/.env" }]]) {
    const r = await w.go(tool, params);
    assert.match(r.error, new RegExp(`^${tool} is not possible in Firefox: add-ons cannot open local files`));
    assert.equal(r.blocked, true);
  }
  assert.deepEqual(w.went, []);
});

test("the chat agent is held to the same", async () => {
  const w = await worker();
  const r = plain(await w.sw.run('executeAgentTool("navigate", { url: "data:text/html,x" }, _makeCallContext({ origin: "agent", tabId: 1, windowId: 1 }))'));
  assert.match(JSON.stringify(r), /http/);
  assert.deepEqual(w.went, []);
});
