// An upload sends a file from the user's machine to a site: every one asks, for the
// IDE's agent and the chat agent alike, unless the user has a rule that names it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadSw, plain } from "./helpers/sw-harness.mjs";

const HERE = { site: "crm.test", tabId: 1 }; // the page a held call was approved for

const CV = "/u/me/Documents/cv.pdf";
async function start(rules) {
  const sw = loadSw({
    local: rules ? { "autodom.approvalRules": rules } : undefined,
    cdp: { "Runtime.evaluate": () => ({ result: { objectId: "o1" } }), "Runtime.callFunctionOn": () => ({ result: { value: "multiple" } }) },
  });
  await new Promise((r) => setTimeout(r, 25));
  await sw.tool("pin_tab", { tabId: 1 });
  sw.cdp.length = 0;
  return { sw, call: async (params, extra) => plain((await sw.tool("upload_file", { selector: "#f", ...params }, extra)).result), sent: () => sw.cdp.filter((c) => c.method === "DOM.setFileInputFiles") };
}

test("every upload asks, names the file and the site, and an approval is for one upload", async () => {
  const { call, sent } = await start();
  const held = await call({ files: [CV] });
  assert.equal(held.approvalRequired, true, JSON.stringify(held));
  assert.equal(held.domain, "crm.test");
  assert.ok(held.message.includes(CV) && held.message.includes("crm.test"), held.message);
  assert.equal(sent().length, 0);
  assert.equal((await call({ files: [CV] }, { confirmed: true, approvedFor: HERE })).success, true);
  assert.equal((await call({ files: [CV] })).approvalRequired, true, "again for the next one");
  assert.equal((await call({ filePath: CV })).approvalRequired, true);
  assert.equal(sent().length, 1, "only the approved one reached the page");
});

test("a hidden or key file is not uploaded, approved or not", async () => {
  const { call, sent } = await start();
  for (const files of [["/u/me/.ssh/id_rsa"], [CV, "/u/me/Documents/server.pem"], ["/u/me/Documents/.env"]]) {
    const r = await call({ files }, { confirmed: true, approvedFor: HERE });
    assert.match(r.error, /private file/, files.join());
  }
  assert.equal(sent().length, 0);
});

test("a rule that names upload_file is a standing yes; a broad allow is not", async () => {
  const broad = await start([{ match: "*", tier: "any", policy: "allow" }]);
  assert.equal((await broad.call({ files: [CV] })).approvalRequired, true);
  const named = await start([{ match: "crm.test", tier: "any", policy: "allow", tools: ["upload_file"] }]);
  assert.equal((await named.call({ files: [CV] })).success, true);
});

test("/rules can name tools, so a user can write that rule", async () => {
  const src = readFileSync(new URL("../extension/content/chat-panel.js", import.meta.url), "utf8");
  const from = src.indexOf("async function _handleRulesCommand(command)");
  const body = src.slice(from, src.indexOf("\n  }\n", from) + 4);
  const saved = [];
  const said = [];
  let rules = [];
  const handle = new Function("callTool", "addMessage", "_pushHistory", `${body}; return _handleRulesCommand;`)(
    async (tool, params) => (tool === "approval_rules_set" ? (saved.push(params.rules), { ok: true, rules: params.rules }) : { rules }),
    (_who, text) => said.push(text),
    () => {},
  );
  await handle({ op: "add", args: ["allow", "github.com", "any", "upload_file,get_cookies"] });
  assert.deepEqual(saved[0], [{ policy: "allow", match: "github.com", tier: "any", tools: ["upload_file", "get_cookies"] }]);
  await handle({ op: "add", args: ["deny", "bank.com"] });
  assert.deepEqual(saved[1], [{ policy: "deny", match: "bank.com", tier: "write" }]);
  rules = saved[0];
  await handle({ op: "list", args: [] });
  assert.match(said.at(-1), /\*\*allow\*\* upload_file, get_cookies on `github\.com`/);
});

test("a batch in the browser cannot hold an upload", async () => {
  const { sw } = await start();
  const r = plain((await sw.tool("batch_actions", { actions: [{ tool: "upload_file", params: { selector: "#f", files: [CV] } }] }, { confirmed: true, approvedFor: HERE })).result);
  assert.equal(r.ok, false);
  assert.match(JSON.stringify(r), /cannot run tool: upload_file/);
});
