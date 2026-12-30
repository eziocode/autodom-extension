// Cookies and logged-in fetches reach sites the user is signed in to. On the site a
// session works on they run; cookie values and other sites need the user's approval.
import test from "node:test";
import assert from "node:assert/strict";
import { loadSw, plain } from "./helpers/sw-harness.mjs";

const JAR = [
  { name: "sid", value: "s3cr3t-session-value", domain: ".crm.test", path: "/", secure: true, httpOnly: true },
  { name: "theme", value: "dark", domain: "crm.test", path: "/", secure: false, httpOnly: false },
];

async function start({ rules, managed, fetchTo } = {}) {
  const asked = [];
  const sw = loadSw({
    local: rules ? { "autodom.approvalRules": rules } : undefined,
    globals: {
      fetch: async (url, init) => {
        asked.push({ url: String(url), credentials: init?.credentials });
        const r = new Response("secret body", { headers: { "content-type": "text/plain" } });
        Object.defineProperty(r, "url", { value: fetchTo || String(url) });
        return r;
      },
    },
    setup(chrome) {
      chrome.cookies = {
        getAll: async (q) => (asked.push({ cookies: q.url }), JAR),
        set: async (c) => (asked.push({ set: c.url }), c),
        remove: async (c) => (asked.push({ remove: c.url }), c),
      };
      if (managed) chrome.storage.managed = { get: async () => managed };
    },
  });
  await new Promise((r) => setTimeout(r, 25));
  await sw.tool("pin_tab", { tabId: 1 });
  asked.length = 0;
  const call = async (tool, params, extra) => plain((await sw.tool(tool, params, extra)).result);
  return { sw, call, asked };
}
const asks = (r) => r.approvalRequired === true;

test("cookie values are hidden unless the user approves", async () => {
  const { call } = await start();
  const r = await call("get_cookies", {});
  assert.equal(r.count, 2);
  assert.deepEqual(r.cookies.map((c) => c.name), ["sid", "theme"]);
  assert.ok(!JSON.stringify(r).includes("s3cr3t") && !JSON.stringify(r).includes("dark"), JSON.stringify(r));
  assert.match(r.cookies[0].value, /hidden.*20/);
  assert.match(r.note, /values:true/);

  const held = await call("get_cookies", { values: true });
  assert.ok(asks(held), JSON.stringify(held));
  assert.equal(held.domain, "crm.test");
  const shown = await call("get_cookies", { values: true }, { confirmed: true, approvedFor: held.shown });
  assert.equal(shown.cookies[0].value, "s3cr3t-session-value");
});

test("an approval holds for that site and session, and ends with it", async () => {
  const { sw, call } = await start();
  assert.ok(asks(await call("get_cookies", { url: "https://bank.test/" })));
  await call("get_cookies", { url: "https://bank.test/" }, { confirmed: true });
  assert.equal(asks(await call("get_cookies", { url: "https://bank.test/x" })), false, "same site, same session");
  assert.ok(asks(await call("get_cookies", { url: "https://bank.test/", values: true })), "its values are another question");
  assert.ok(asks(await call("get_cookies", { url: "https://other.test/" })), "another site");
  assert.ok(asks(await call("get_cookies", { url: "https://bank.test/" }, { clientId: "someone-else" })), "another session");
  sw.ctx.__gone = { clientId: "codex" };
  await sw.run("_onWsConn_CLIENT_GONE(__gone)");
  assert.ok(asks(await call("get_cookies", { url: "https://bank.test/" })), "after the session ended");
});

test("a recording with nothing masked asks as well", async () => {
  const { sw } = await start();
  const need = (params) => plain(sw.run(`AutoDOMActionGate.siteDataNeed("har_start", ${JSON.stringify(params)}, "https://crm.test/")`));
  assert.equal(need({}), null);
  assert.equal(need({ includeSensitive: true }).host, "crm.test");
  assert.ok(asks(plain((await sw.tool("har_start", { includeSensitive: true })).result)));
});

test("only the session's own site and its subdomains run without asking", async () => {
  const { call, asked } = await start();
  for (const [tool, params, wants] of [
    ["fetch_page_source", { url: "https://crm.test/api" }, false],
    ["fetch_page_source", { url: "https://api.crm.test/x" }, false],
    ["browser_fetch_raw", { url: "https://bank.test/statement" }, true],
    ["verify_artifact_counts", { url: "https://bank.test/statement" }, true],
    ["fetch_page_source", { url: "https://evilcrm.test/" }, true],
    ["fetch_page_source", { url: "https://bank.test/", credentials: "omit" }, false],
    ["fetch_page_source", { url: "https://bank.test/", credentials: "same-origin" }, false],
    ["set_cookie", { name: "a", value: "b" }, false],
    ["set_cookie", { name: "a", value: "b", url: "https://bank.test/" }, true],
    ["delete_cookie", { name: "a", url: "https://bank.test/" }, true],
    ["clear_cookies", { url: "https://bank.test/" }, true],
    ["get_cookies", {}, false],
  ]) {
    asked.length = 0;
    const r = await call(tool, params);
    const label = `${tool} ${JSON.stringify(params)}: ${JSON.stringify(r).slice(0, 200)}`;
    assert.equal(asks(r), wants, label);
    assert.equal(asked.length, wants ? 0 : tool === "clear_cookies" ? 3 : 1, `requests: ${label}`);
  }
});

test("a rule that names the tool answers for the user; a deny rule covers the URL", async () => {
  const { call } = await start({
    rules: [
      { match: "bank.test", tier: "any", policy: "allow", tools: ["get_cookies"] },
      { match: "shop.test", tier: "any", policy: "deny" },
      { match: "*", tier: "any", policy: "allow" },
    ],
  });
  assert.equal((await call("get_cookies", { url: "https://bank.test/", values: true })).cookies[0].value, "s3cr3t-session-value");
  assert.ok(asks(await call("fetch_page_source", { url: "https://bank.test/" })), "the rule names another tool");
  assert.equal((await call("fetch_page_source", { url: "https://shop.test/" })).blocked, true);
});

test("block lists look at the URL a read names, and at where a fetch lands", async () => {
  const managed = { blockedUrlPatterns: ["bank.test"] };
  const a = await start({ managed });
  for (const [tool, params] of [
    ["get_cookies", { url: "https://bank.test/" }],
    ["fetch_page_source", { url: "https://bank.test/", credentials: "omit" }],
    ["verify_artifact_counts", { url: "https://bank.test/" }],
  ]) {
    const r = await a.call(tool, params, { confirmed: true });
    assert.match(r.error, /administrator policy/, tool);
  }
  assert.deepEqual(a.asked, [], "nothing was sent");

  const b = await start({ managed, fetchTo: "https://bank.test/landing" });
  const landed = await b.call("fetch_page_source", { url: "https://crm.test/go" });
  assert.match(landed.error, /redirected.*bank\.test/);
  assert.ok(!JSON.stringify(landed).includes("secret body"));

  const c = await start({ fetchTo: "https://blocked.test/landing" });
  const domains = { allow: [], block: ["blocked.test"] };
  const limited = await c.call("fetch_page_source", { url: "https://crm.test/go" }, { domains, tier: "read" });
  assert.match(limited.error, /redirected.*blocked\.test/);
  const direct = await c.call("get_cookies", { url: "https://blocked.test/" }, { domains, tier: "read", confirmed: true });
  assert.match(direct.error, /AUTODOM_BLOCKED_DOMAINS/);
});

test("the chat agent is asked too, and cannot be waved through by silent reads", async () => {
  const { sw } = await start();
  const prompts = [];
  sw.ctx.__notify = async (request) => {
    prompts.push(request);
    sw.run(`AutoDOMActionGate.deliverDecision(${JSON.stringify(request.requestId)}, { allowed: false })`);
  };
  const decide = (toolName, params) => {
    sw.ctx.__q = { notify: sw.ctx.__notify, origin: "https://crm.test", pageUrl: "https://crm.test/", toolName, params };
    return sw.run("AutoDOMActionGate.requestDecision(__q)");
  };
  assert.equal((await decide("get_cookies", {})).allowed, true);
  assert.equal((await decide("get_cookies", { values: true })).allowed, false);
  assert.equal((await decide("fetch_page_source", { url: "https://bank.test/" })).allowed, false);
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0].category, "destructive", "no 'always allow' for it");
});
