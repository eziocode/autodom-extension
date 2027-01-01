// What reaches the logs on disk: the audit log and the tool error log keep what
// was done and where, never what was typed or what a site stores.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { errorForLog, redactToolCall, redactText } from "../server/redact.js";
import { appendAudit, appendToolError, auditFileFor, secureAudit, toolErrorLogFile } from "../server/automation-store.js";

const S = "s3cr3t-Value";
const POSIX = process.platform !== "win32";
const mode = async (p) => ((await stat(p)).mode & 0o777).toString(8);

// [tool, params, what must stay readable]
const CASES = [
  ["type_text", { selector: "#password", text: S }, ["#password"]],
  ["type_text", { ref: "@e12", text: S, clear: true }, ["@e12"]],
  ["type_by_index", { index: 4, text: S }, ["4"]],
  ["browser_type", { target: "#pw", text: S }, ["#pw"]],
  ["fill_form", { fields: [{ selector: "#user", value: S }, { selector: "#pw", value: S }] }, ["#user", "#pw"]],
  ["fill_form", { fields: { "#pw": S } }, ["#pw"]],
  ["select_option", { selector: "#plan", value: S }, ["#plan"]],
  ["select_option", { selector: "#plan", text: S }, ["#plan"]],
  ["browser_select_option", { target: "#plan", values: [S] }, ["#plan"]],
  ["set_cookie", { name: "session", value: S, domain: "x.test" }, ["session", "x.test"]],
  ["set_storage", { key: "auth", value: S }, []],
  ["set_storage", { key: "auth", value: { nested: [S] } }, []],
  ["set_attribute", { selector: "#a", attribute: "data-x", value: S }, ["data-x"]],
  ["iframe_interact", { iframeSelector: "#f", action: "type", text: S }, ["#f", "type"]],
  ["iframe_interact", { action: "fill_form", fields: [{ selector: "#pw", value: S }] }, ["#pw"]],
  ["shadow_interact", { action: "type", piercingSelector: "x-a", value: S }, ["x-a"]],
  ["handle_dialog", { action: "accept", promptText: S }, ["accept"]],
  ["fetch_page_source", { url: "https://x.test/api", method: "POST", body: S, headers: { "X-Custom": S } }, ["x.test/api", "POST", "X-Custom"]],
  ["fetch_page_source", { url: `https://x.test/api?access_token=${S}&page=2`, method: "POST" }, ["page=2"]],
  ["navigate", { url: `https://user:${S}@x.test/cb?code=${S}#id_token=${S}` }, ["x.test/cb"]],
  ["network_rules", { action: "add", rules: [{ urlPattern: "*/api", body: S, json: { a: S }, headers: { h: S }, setRequestHeaders: { Auth: S } }] }, ["*/api"]],
  ["workflow_run", { id: "wf_login", variables: { user: S, pin: 1234567 } }, ["wf_login"]],
  ["workflow_run_many", { runs: [{ id: "wf_a", variables: { user: S } }] }, ["wf_a"]],
  ["schedule_create", { name: "daily", variables: { user: S } }, ["daily"]],
  ["workflow_save", { workflow: `# Login\n1. Type "${S}"` }, []],
  ["workflow_save", { workflow: { id: "wf_b", steps: [{ action: "type", value: S }] } }, ["wf_b"]],
  ["webmcp_call_tool", { name: "pay", arguments: { card: S, note: S } }, ["pay", "note"]],
  ["batch_actions", { actions: [{ tool: "type_text", args: { selector: "#pw", text: S } }, { tool: "click", params: { text: "Save" } }] }, ["#pw", "Save"]],
  ["batch_actions", { actions: [{ name: "fill_form", params: { fields: [{ selector: "#pw", value: S }] } }] }, ["#pw"]],
  ["execute_code", { code: `login({ password: "${S}" })` }, ["login("]],
  ["execute_code", { code: `fetch("/a", { headers: { Authorization: "Bearer ${S}" } })` }, ["fetch("]],
  ["a_tool_added_later", { text: S, value: S }, []],
];

test("typed text, form values, cookies, bodies and secret URL parts are masked; targets stay", () => {
  for (const [tool, params, keep] of CASES) {
    const out = JSON.stringify(redactToolCall(tool, params).params);
    assert.ok(!out.includes(S), `${tool} leaks: ${out}`);
    assert.ok(!out.includes("1234567"), `${tool} leaks a number: ${out}`);
    for (const k of keep) assert.ok(out.includes(k), `${tool} lost ${k}: ${out}`);
  }
});

test("visible labels stay readable for tools that only look for text", () => {
  for (const tool of ["click", "browser_click", "double_click", "wait_for_text", "deep_query", "shadow_interact"]) {
    assert.equal(redactToolCall(tool, { text: "Sign in" }).params.text, "Sign in", tool);
  }
  assert.equal(redactToolCall("iframe_interact", { action: "click", text: "Sign in" }).params.text, "Sign in");
});

test("press_key: named keys stay, a single typed character does not", () => {
  for (const tool of ["press_key", "key_down", "key_up", "browser_press_key"]) {
    assert.equal(redactToolCall(tool, { key: "Enter" }).params.key, "Enter");
    assert.equal(redactToolCall(tool, { key: "Control+A" }).params.key, "Control+A");
    assert.equal(redactToolCall(tool, { key: "h" }).params.key, "[key]");
    assert.equal(redactToolCall(tool, { key: "7" }).params.key, "[key]");
  }
});

test("a masked value is removed from the error text of the same call", () => {
  const r = redactToolCall("select_option", { selector: "#city", value: 'O"Brien-9' }, 'No option "O\\"Brien-9" (O"Brien-9) in #city');
  assert.ok(!/Brien/.test(r.error), r.error);
  assert.match(r.error, /#city/);
  // Values too short to mean anything are not hunted for in the error.
  assert.equal(redactToolCall("type_text", { text: "a" }, "a tab failed").error, "a tab failed");
});

test("free text: bearer tokens, JWTs, key=value secrets and card numbers", () => {
  // Built here, not written out: secret scanners report a literal token, even a made-up one.
  const jwt = ['{"alg":"HS256"}', '{"sub":"1"}', "signature"].map((s) => Buffer.from(s).toString("base64url")).join(".");
  const out = redactText(`Bearer abc.def-1 ${jwt} api_key=zzz9 "password": "hunter2" 4111 1111 1111 1111 https://x.test/?sig=q1w2&ok=1`);
  for (const bad of ["abc.def-1", jwt, "zzz9", "hunter2", "4111", "q1w2"]) assert.ok(!out.includes(bad), `${bad} in ${out}`);
  assert.match(out, /ok=1/);
  assert.equal(redactText("Element not found: #token-list .row"), "Element not found: #token-list .row");
});

test("odd input never throws and never leaks", () => {
  const loop = { value: S };
  loop.self = loop;
  for (const p of [null, undefined, S, 5, [], [{ value: S }], loop, { fields: null }, { actions: "x" }, { actions: [null, S] }]) {
    const out = redactToolCall("fill_form", p);
    assert.ok(!(JSON.stringify(out.params) ?? "").includes(S));
  }
});

test("the audit log on disk: masked, 0600 in a 0700 folder, older loose files tightened", async () => {
  const home = await mkdtemp(join(tmpdir(), "autodom-redact-"));
  try {
    const dir = join(home, "audit");
    await mkdir(dir, { recursive: true });
    const old = join(dir, "2026-01-01.jsonl");
    await writeFile(old, "{}\n");
    if (POSIX) await Promise.all([chmod(dir, 0o755), chmod(old, 0o644)]);
    await secureAudit(home);
    await appendAudit({ tool: "type_text", tier: "write", decision: "error", error: `could not type ${S}`, params: { selector: "#pw", text: S } }, home);
    const file = auditFileFor(Date.now(), home);
    const raw = await readFile(file, "utf8");
    assert.ok(!raw.includes(S), raw);
    assert.match(raw, /"selector":"#pw"/);
    if (POSIX) {
      assert.equal(await mode(dir), "700");
      assert.equal(await mode(file), "600");
      assert.equal(await mode(old), "600");
    }
    assert.equal(await readFile(old, "utf8"), "{}\n", "content already on disk is left as it was");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("the tool error log: under AUTODOM_HOME, private, and never larger than about 2 MiB", async () => {
  const home = await mkdtemp(join(tmpdir(), "autodom-errlog-"));
  try {
    const file = toolErrorLogFile(home);
    assert.equal(file, join(home, "logs", "tool-errors.log"));
    await appendToolError("one\n", home);
    if (POSIX) {
      assert.equal(await mode(file), "600");
      assert.equal(await mode(join(home, "logs")), "700");
    }
    await appendFile(file, "x".repeat(1024 * 1024));
    await appendToolError("two\n", home);
    assert.equal(await readFile(file, "utf8"), "two\n");
    assert.deepEqual((await readdir(join(home, "logs"))).sort(), ["tool-errors.log", "tool-errors.log.1"]);
    await appendFile(file, "y".repeat(1024 * 1024));
    await appendToolError("three\n", home);
    assert.deepEqual((await readdir(join(home, "logs"))).sort(), ["tool-errors.log", "tool-errors.log.1"], "one old file is kept");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("an error is logged by its kind and place, never by its message", () => {
  const quoted = (() => { try { JSON.parse("hunter2 is no JSON"); } catch (err) { return err; } })();
  assert.match(quoted.message, /hunter2/, "what this is about");
  assert.equal(errorForLog(quoted), "SyntaxError");
  const long = new Error("hunter2\n    at the page (https://a.test/hunter2)");
  for (const err of [quoted, long]) {
    const text = errorForLog(err, { stack: true });
    assert.match(text, /^\w*Error\n\s+at /);
    assert.doesNotMatch(text, /hunter2/);
  }
  assert.equal(errorForLog(Object.assign(new Error("hunter2"), { status: 400 })), "Error, HTTP 400");
  assert.equal(errorForLog(new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } })), "TypeError, ECONNREFUSED");
  for (const odd of ["hunter2", null, undefined, { name: "hunter2 and more", code: "hunter2 x" }]) assert.equal(errorForLog(odd, { stack: true }), "error");
});

test("the words of a chat question in AutoDOM's own look at the page are masked", () => {
  const code = `const MAX_TEXT = 12000;\n    const QUERY_HINTS = ["summarize","divorce-lawyer","my_invoice"];\n    const after = [1];`;
  const { params, error } = redactToolCall("execute_code", { code, timeout: 20000 }, `failed in ${code}`);
  for (const text of [params.code, String(error)]) assert.doesNotMatch(text, /summarize|divorce|invoice/);
  assert.match(params.code, /MAX_TEXT = 12000;\n {4}const QUERY_HINTS = \[REDACTED\];\n {4}const after = \[1\];/);
});
