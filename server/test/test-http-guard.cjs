// The optional HTTP ports (--http-port, --mcp-http-port) answer nobody without a
// token, and never a web page: loopback Host, known Origin, then a bearer token.
//
// Usage:  node server/test/test-http-guard.cjs
const http = require("http");
const { startBridge, checker, META } = require("./bridge-harness.cjs");

const TOKEN = "test-http-token-0123456789abcdef";
const { check, done } = checker();

// http.request, not fetch: fetch cannot set Host or Origin freely.
function req(port, method, path, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => {
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    // A refused upload may reset the socket after the answer was sent.
    r.on("error", (e) => (e.code === "EPIPE" || e.code === "ECONNRESET" ? resolve({ status: e.code }) : reject(e)));
    if (body !== undefined) r.write(body);
    r.end();
  });
}
const auth = (t = TOKEN) => ({ Authorization: `Bearer ${t}` });

async function rest() {
  const PORT = 19861;
  const HTTP = 19862;
  const h = await startBridge({ port: PORT, args: ["--http-port", String(HTTP)], env: { AUTODOM_HTTP_TOKEN: TOKEN } });
  try {
    const calls = () => h.frames.length;
    const post = (tool, headers, body = "{}") => req(HTTP, "POST", `/tools/${tool}`, { headers, body });

    let before = calls();
    let r = await post("get_page_info", {});
    check("REST: no token is 401", r.status === 401 && calls() === before, r);
    r = await post("get_page_info", auth("wrong"));
    check("REST: wrong token is 401", r.status === 401 && calls() === before, r);
    r = await req(HTTP, "POST", `/tools/get_page_info?token=${TOKEN}`, { body: "{}" });
    check("REST: a token in the URL is not accepted", r.status === 401 && calls() === before, r);
    r = await post("get_page_info", { ...auth(), Origin: "https://site.test" });
    check("REST: a web page's Origin is 403 even with the token", r.status === 403 && calls() === before, r);
    r = await post("get_page_info", { ...auth(), Origin: "null" });
    check("REST: Origin null is 403", r.status === 403 && calls() === before, r);
    // Any add-on in Firefox has such an origin. The browser port asks it for a proof; here there is none.
    r = await post("get_page_info", { ...auth(), Origin: "moz-extension://22222222-2222-4222-8222-222222222222" });
    check("REST: the origin of a Firefox add-on is 403 even with the token", r.status === 403 && calls() === before, r);
    r = await post("get_page_info", { ...auth(), Host: "site.test" });
    check("REST: a foreign Host is 403", r.status === 403 && calls() === before, r);
    r = await req(HTTP, "OPTIONS", "/tools/get_page_info", { headers: { Origin: "https://site.test" } });
    check("REST: preflight from a web page is 403", r.status === 403 && !r.headers["access-control-allow-origin"], r);
    r = await req(HTTP, "GET", "/tools");
    check("REST: listing tools needs the token", r.status === 401, r.status);

    r = await req(HTTP, "GET", "/health");
    check("REST: /health is open and sends no CORS header", r.status === 200 && !r.headers["access-control-allow-origin"], r);

    before = calls();
    r = await post("get_page_info", auth());
    check("REST: the right token runs the tool", r.status === 200 && r.json?.result?.success === true && calls() === before + 1, r);
    before = calls();
    r = await post("__finish_session", auth());
    check("REST: a name that is not a listed tool is 404", r.status === 404 && calls() === before, r);
    r = await post("click_at_coordinates", auth(), JSON.stringify({ x: "abc" }));
    check("REST: bad arguments are 400", r.status === 400 && calls() === before, r);
    r = await post("get_page_info", auth(), "[1]");
    check("REST: a body that is not an object is 400", r.status === 400 && calls() === before, r);
    r = await post("get_page_info", auth(), "x".repeat(5 * 1024 * 1024));
    check("REST: a 5 MiB body is refused", [413, "EPIPE", "ECONNRESET"].includes(r.status) && calls() === before, r.status);
  } finally {
    await h.stop();
  }
}

async function noToken() {
  const PORT = 19863;
  const HTTP = 19864;
  const MCP = 19865;
  const h = await startBridge({
    port: PORT,
    args: ["--http-port", String(HTTP), "--mcp-http-port", String(MCP)],
    env: { AUTODOM_HTTP_TOKEN: "   " },
  });
  try {
    for (const [label, port, path] of [["REST", HTTP, "/tools/get_page_info"], ["MCP", MCP, "/mcp"]]) {
      const r = await req(port, "POST", path, { body: "{}", headers: { Authorization: "Bearer    " } });
      check(`${label}: with no token configured every call is 401 and says what to set`, r.status === 401 && /AUTODOM_HTTP_TOKEN/.test(r.text), r);
    }
    check("no call reached the browser", h.frames.length === 0, h.frames.length);
  } finally {
    await h.stop();
  }
}

async function mcp() {
  const PORT = 19866;
  const MCP = 19867;
  const h = await startBridge({ port: PORT, args: ["--mcp-http-port", String(MCP)], env: { AUTODOM_HTTP_TOKEN: TOKEN } });
  const list = (headers) =>
    req(MCP, "POST", "/mcp", {
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/list",
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } }),
    });
  try {
    let r = await list({});
    check("MCP: no token is 401 with a Bearer challenge", r.status === 401 && /^Bearer/.test(r.headers["www-authenticate"] || ""), r);
    r = await list({ Origin: "http://localhost:6274" });
    check("MCP: a loopback page still needs the token", r.status === 401, r.status);
    r = await list({ ...auth(), Origin: "https://site.test" });
    check("MCP: a web page's Origin is 403", r.status === 403, r.status);
    r = await list({ ...auth(), Host: "site.test" });
    check("MCP: a foreign Host is 403", r.status === 403, r.status);
    r = await list(auth());
    check("MCP: the right token lists tools", r.status === 200 && /take_snapshot/.test(r.text), r.status);
    r = await req(MCP, "OPTIONS", "/mcp", { headers: { Origin: "http://localhost:6274" } });
    check(
      "MCP: preflight from a loopback page passes and allows Authorization",
      r.status === 204 && r.headers["access-control-allow-origin"] === "http://localhost:6274" && /authorization/i.test(r.headers["access-control-allow-headers"] || ""),
      r,
    );
    r = await req(MCP, "GET", "/health");
    check("MCP: /health is open", r.status === 200, r.status);
  } finally {
    await h.stop();
  }
}

Promise.all([rest(), noToken(), mcp()]).then(done, (e) => {
  console.error(e);
  process.exit(1);
});
