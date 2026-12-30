// AUTODOM_ALLOWED_DOMAINS / AUTODOM_BLOCKED_DOMAINS through the real server, in both
// ways it runs: owning the port itself, and as a worker behind a broker (the default).
//
//   1. A blocked target never reaches the browser, cookie reads and raw fetches included.
//   2. Every other call carries the limits and its tier, so the extension can check
//      the page in the tab.
//   3. Behind a broker the worker's own limits apply, not those of whoever started
//      the broker, and one client's limits do not reach another client.
//   4. A worker too old to send limits gets the broker's.
//   5. A browser too old to check pages is refused, except for what the server can judge.
//
// Usage:  node server/test/test-domain-policy.cjs
const fs = require("fs");
const path = require("path");
const WebSocket = require("ws");
const { startBridge, makeRoot, checker, sleep } = require("./bridge-harness.cjs");

const { check, done } = checker();
const last = (h) => h.frames[h.frames.length - 1];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function owner() {
  const h = await startBridge({ port: 19851, env: { AUTODOM_BLOCKED_DOMAINS: "blocked.test, *.evil.test, bad host!" } });
  try {
    for (const [tool, args] of [
      ["navigate", { url: "https://blocked.test/" }],
      ["navigate", { url: "HTTPS://a.evil.test" }],
      ["use_tool", { name: "open_new_tab", args: { url: "https://blocked.test/" } }],
      ["use_tool", { name: "set_cookie", args: { name: "a", value: "b", url: "https://blocked.test/" } }],
      ["use_tool", { name: "get_cookies", args: { url: "https://blocked.test/" } }],
      ["use_tool", { name: "fetch_page_source", args: { url: "https://blocked.test/x" } }],
    ]) {
      const before = h.frames.length;
      const r = await h.call(tool, args);
      check(`owner: ${JSON.stringify(args)} is refused`, r.blocked === true && h.frames.length === before, r);
    }
    await h.call("click", { selector: "#a" });
    check("owner: a click carries the limits and its tier", same(last(h).domains, { allow: [], block: ["blocked.test", "evil.test"] }) && last(h).tier === "write", last(h));
    check("owner: an entry that is not a domain is reported", /bad host!/.test(h.err), h.err.slice(-300));
  } finally {
    await h.stop();
  }
}

async function brokered() {
  const PORT = 19852;
  const root = makeRoot();
  const common = { AUTODOM_BROKER: "1", AUTODOM_BROKER_ORPHAN_EXIT_MS: "1500" };
  const a = await startBridge({ port: PORT, root, env: { ...common, AUTODOM_BLOCKED_DOMAINS: "blocked.test" } });
  const b = await startBridge({ port: PORT, root, link: false, env: { ...common, AUTODOM_ALLOWED_DOMAINS: "ok.test" } });
  const c = await startBridge({ port: PORT, root, link: false, env: common });
  try {
    let before = a.frames.length;
    let r = await a.call("navigate", { url: "https://blocked.test/" });
    check("broker: client A's blocked domain is refused", r.blocked === true && a.frames.length === before, r);
    await a.call("click", { selector: "#a" });
    check("broker: client A's click carries A's limits", same(last(a).domains, { allow: [], block: ["blocked.test"] }), last(a));

    before = a.frames.length;
    r = await b.call("navigate", { url: "https://other.test/" });
    check("broker: client B's allowlist is applied", r.blocked === true && a.frames.length === before, r);
    await b.call("navigate", { url: "https://ok.test/" });
    check("broker: client B's allowed domain opens", last(a).params.url === "https://ok.test/", last(a));

    r = await c.call("navigate", { url: "https://blocked.test/" });
    check("broker: client C, without limits, is not held to A's", !r.blocked && last(a).params.url === "https://blocked.test/", r);
    check("broker: client C's frame carries no limits", last(a).domains === undefined, last(a));

    // A worker from before this change: a token holder whose frame has no `domains`.
    const lock = JSON.parse(fs.readFileSync(path.join(root, "tmp", `autodom-bridge-${PORT}.json`), "utf8"));
    const old = new WebSocket(`ws://127.0.0.1:${PORT}`, { headers: { Authorization: `Bearer ${lock.token}` } });
    await new Promise((res, rej) => old.once("open", res).once("error", rej));
    const ask = (tool, params) =>
      new Promise((res) => {
        old.on("message", function on(d) {
          const m = JSON.parse(d);
          if (m.type === "TOOL_RESULT" && m.id === 7) old.off("message", on), res(m.result);
        });
        old.send(JSON.stringify({ type: "INTERNAL_PROXY_CALL", clientId: "mcp_old", id: 7, tool, params, timeoutMs: 5000 }));
      });
    before = a.frames.length;
    r = await ask("navigate", { url: "https://blocked.test/" });
    check("broker: an older worker gets the broker's limits", r.blocked === true && a.frames.length === before, r);
    old.terminate();
  } finally {
    await c.stop({ keepRoot: true });
    await b.stop({ keepRoot: true });
    await a.stop({ keepRoot: true });
    await sleep(2500); // the broker exits once nobody is attached
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function oldBrowser() {
  const PORT = 19853;
  const h = await startBridge({ port: PORT, features: null, env: { AUTODOM_BLOCKED_DOMAINS: "blocked.test" } });
  try {
    for (const [tool, args] of [["click", { selector: "#a" }], ["use_tool", { name: "workflow_run", args: { id: "w" } }]]) {
      const before = h.frames.length;
      const r = await h.call(tool, args);
      check(`old browser: ${args.name || tool} is refused and says why`, r.blocked === true && /update/i.test(r.error) && h.frames.length === before, r);
    }
    await h.call("navigate", { url: "https://ok.test/" });
    check("old browser: a target the server can judge still works", last(h)?.tool === "navigate", last(h));
    await h.call("extract_text", {});
    check("old browser: reads still work", last(h)?.tool === "extract_text", last(h));
  } finally {
    await h.stop();
  }
}

Promise.all([owner(), brokered(), oldBrowser()]).then(done, (e) => {
  console.error(e);
  process.exit(1);
});
