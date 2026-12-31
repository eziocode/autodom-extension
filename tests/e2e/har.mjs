// Does a HAR keep a secret that a page sends or gets?
//
//   node tests/e2e/har.mjs [--headed] [--extension-dir <dir>]
//
// A page in a throwaway Chrome sends each body with fetch() while AutoDOM
// records. Prints `case | result` rows; exits 1 when the .har file has a secret.
// Last, a block rule: a request with a very long address must not reach the site.
import { mkdirSync, readFileSync } from "node:fs";
import http from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import * as chrome from "./chrome.mjs";
import { copyForPort } from "./extension.mjs";
import { freePort, McpClient } from "./mcp-client.mjs";
import { removeDir, tempDir, track } from "./processes.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const { values: options } = parseArgs({
  options: { headed: { type: "boolean", default: false }, "extension-dir": { type: "string", default: join(ROOT, "extension") } },
});

const FORM = "application/x-www-form-urlencoded";
const json = JSON.stringify({ user: "ada", password: "hunter2" });
const big = `[${'{"name":"ada","token":"hunter2"},'.repeat(40_000)}`;
// name: [what the page runs, what the entry must still say]
const cases = {
  "JSON as text/plain": [`fetch("/a", { method: "POST", body: ${JSON.stringify(json)} })`, '"user":"ada"'],
  "form as JSON": [`fetch("/a", { method: "POST", headers: { "content-type": "application/json" }, body: "user=ada&password=hunter2" })`, "user=ada"],
  "form without a type": [`fetch("/a", { method: "POST", body: new TextEncoder().encode("user=ada&password=hunter2") })`, "user=ada"],
  multipart: [`(() => { const f = new FormData(); f.append("user", "ada"); f.append("password", "hunter2"); return fetch("/a", { method: "POST", body: f }); })()`, 'name=\\"user\\"'],
  "HTML form as text/plain": [`new Promise((done) => {
    document.body.innerHTML = '<iframe name=f></iframe><form method=post action="/a" target=f enctype="text/plain"><input name="full name" value=ada><input name=password value=hunter2></form>';
    document.querySelector("iframe").addEventListener("load", () => done({ text: async () => "" }));
    document.querySelector("form").submit();
  })`, "full name=ada"],
  "GraphQL response": [`fetch("/graphql", { method: "POST", headers: { "content-type": "application/graphql+json" }, body: '{"query":"q","variables":{"password":"hunter2"}}' })`, '"id":7'],
  "OAuth form response": [`fetch("/oauth")`, "scope=repo"],
  "JSON response as text/plain": [`fetch("/text")`, '"n":1'],
  "guarded JSON response": [`fetch("/guard")`, ")]}'"],
  "long cut JSON response": [`fetch("/big")`, "truncated"],
  "secret in Referer": [`fetch("/a", { referrerPolicy: "unsafe-url" })`, "/page?token=REDACTED"],
  "secret in Location": [`fetch("/go")`, "/a?token=REDACTED"],
};
const answers = {
  "/graphql": ["application/graphql-response+json", '{"data":{"login":{"token":"hunter2","id":7}}}'],
  "/oauth": [FORM, "access_token=hunter2&scope=repo&token_type=bearer"],
  "/text": ["text/plain", '{"access_token":"hunter2","n":1}'],
  "/guard": ["application/json", `)]}'\n{"token":{"value":"hunter2"},"n":1}`],
  "/big": ["application/json", big],
};

const reached = [];
const site = http.createServer((req, res) => {
  const path = req.url.split("?")[0];
  reached.push(path);
  req.resume().on("end", () => {
    if (path === "/go") res.writeHead(302, { location: "/a?token=hunter2" });
    else if (answers[path]) res.writeHead(200, { "content-type": answers[path][0] });
    else res.writeHead(200, { "content-type": path === "/page" ? "text/html" : "text/plain", "referrer-policy": "no-referrer" });
    res.end(answers[path]?.[1] ?? (path === "/page" ? "<!doctype html><title>HAR</title>" : "ok"));
  });
});
await new Promise((r) => site.listen(0, "127.0.0.1", r));
const pageUrl = `http://127.0.0.1:${site.address().port}/page?token=hunter2`;

const dir = tempDir("autodom-har-");
const home = join(dir, "home");
mkdirSync(join(home, "tmp"), { recursive: true });
let failures = 0;
let mcp;
let driver;
try {
  const port = await freePort();
  const extensionDir = copyForPort(resolve(options["extension-dir"]), join(dir, "extension"), port);
  mcp = new McpClient({ port, home, log: join(dir, "server.log"), onSpawn: track });
  await mcp.init();
  driver = await chrome.launch({ extensionDir, helper: { serverDir: join(ROOT, "server"), home, tmp: join(home, "tmp") }, headed: options.headed });
  await mcp.waitForExtension();
  const ok = (name, r) => {
    if (r.error) throw new Error(`${name}: ${r.error}`);
    return r.json;
  };
  ok("navigate", await mcp.call("navigate", { url: pageUrl }));
  ok("har_start", await mcp.call("har_start", { maxBodyBytes: 1024 * 1024 }));
  ok("navigate again", await mcp.call("navigate", { url: pageUrl }));
  for (const [name, [js]] of Object.entries(cases)) {
    ok("new segment", await mcp.call("har_start", { label: name }));
    await driver.page("/page").eval(`${js}.then((r) => r.text()).then(() => true)`);
  }
  ok("new segment", await mcp.call("har_start", { label: "blocked" }));
  ok("network_rules", await mcp.call("network_rules", { action: "add", rules: [{ urlPattern: "/blocked", do: "block" }] }));
  const blockedCalls = await driver.page("/page").eval(`Promise.all(["", "?a=".repeat(2700), "?token=hunter2&" + "a=?".repeat(1700)].map((q) => fetch("/blocked" + q).then(() => "reached", () => "blocked")))`);
  const stopped = ok("har_stop", await mcp.call("har_stop", { path: join(home, "Downloads", "e2e.har"), split: "none" }));
  const { log } = JSON.parse(readFileSync(stopped.path, "utf8"));
  const row = (name, good, text) => {
    if (!good) failures++;
    console.log(`${name} | ${good ? "ok" : `FAILED ${text.slice(0, 1500)}`}`);
  };
  Object.entries(cases).forEach(([name, [, keeps]], i) => {
    const entries = log.entries.filter((e) => e._autodom.segment === i + 1);
    const text = JSON.stringify(entries);
    const plain = text.replace(/"text":"([A-Za-z0-9+/=]{16,})"/g, (_, b) => Buffer.from(b, "base64").toString());
    row(name, entries.length > 0 && !/hunter2/.test(plain) && text.replaceAll('\\"', '"').includes(keeps.replaceAll('\\"', '"')), text);
  });
  const blocked = log.entries.filter((e) => e._autodom.segment === Object.keys(cases).length + 1);
  row("block rule with a long address", String(blockedCalls) === "blocked,blocked,blocked" && !reached.includes("/blocked"), JSON.stringify(blockedCalls));
  row("blocked requests in the HAR", blocked.length === 3 && blocked.every((e) => e._autodom.intercept?.do === "block") && !/hunter2/.test(JSON.stringify(blocked)), JSON.stringify(blocked));
  const rest = JSON.stringify({ pages: log.pages, steps: log._autodom.steps, actions: log._userActions, first: log.entries.filter((e) => e._autodom.segment === 0) });
  row("addresses of pages, steps and actions", log.pages.length > 0 && !/hunter2/.test(rest), rest);
} finally {
  await driver?.close().catch(() => {});
  await mcp?.close().catch(() => {});
  site.close();
  removeDir(dir);
}
console.log(`\n${failures ? `${failures} FAILED` : "all passed"}`);
process.exit(failures ? 1 : 0);
