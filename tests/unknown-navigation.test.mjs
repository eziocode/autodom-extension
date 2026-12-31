// A step back or forward of which nobody knows whether it worked: { action, loaded: false,
// note }, without `success` and without `error`. Wherever the server makes "ok" or "not ok"
// of a reply it is not ok, and the note is passed on.
import box from "./helpers/isolate.cjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startBridge } from "./helpers/fake-bridge.mjs";
import { freePort } from "./helpers/free-port.mjs";
import { createSiteMemory } from "../server/site-memory.js";

const NOTE = "A page is still loading after 300 ms. It is not known whether that is the previous one: call wait_for_navigation, then get_page_info.";
const UNKNOWN = { action: "back", loaded: false, note: NOTE };
const SLOW = { success: true, action: "back", loaded: false, note: "A page is still loading after 300 ms; call wait_for_navigation to keep waiting." };
const back = { action: "back" };

async function bridge(t, navigate, env) {
  const b = await startBridge(async (msg) => (msg.tool === "navigate" ? navigate : { success: true, title: "X" }), env);
  t.after(() => b.stop());
  return b;
}

test("batch_actions stops there, a run_code script gets an exception, a plain call the flag", async (t) => {
  const b = await bridge(t, UNKNOWN);
  const actions = [{ tool: "navigate", params: back }, { tool: "get_page_info" }];
  const [step, stopped, ...rest] = await b.call("batch_actions", { actions, stopOnError: true });
  assert.equal(step.result.note, NOTE);
  assert.equal(stopped?.stopped, true, JSON.stringify(stopped));
  assert.ok(stopped.reason.includes(NOTE), stopped.reason);
  assert.deepEqual([rest, b.frames.map((f) => f.tool)], [[], ["navigate"]]);

  const code = `try { await autodom.navigate({ action: "back" }); return "went on"; } catch (e) { return [e.name, e.message]; }`;
  assert.deepEqual((await b.call("run_code", { code })).result, ["ToolError", `navigate: ${NOTE}`]);

  for (const [name, args] of [["navigate", back], ["use_tool", { name: "navigate", args: back }]]) {
    const raw = await b.callRaw(name, args);
    assert.equal(raw.isError, true, name);
    assert.deepEqual(JSON.parse(raw.content[0].text), UNKNOWN, "the reply itself stays as it is");
  }
});

test("a step that is known and only slow is a success everywhere", async (t) => {
  const b = await bridge(t, SLOW);
  const replies = await b.call("batch_actions", { actions: [{ tool: "navigate", params: back }, { tool: "get_page_info" }], stopOnError: true });
  assert.deepEqual(replies.map((r) => r.tool), ["navigate", "get_page_info"]);
  assert.equal((await b.call("run_code", { code: `return (await autodom.navigate({ action: "back" })).loaded;` })).result, false);
  assert.equal((await b.callRaw("navigate", back)).isError, undefined);
});

test("the HTTP interface answers with an error status", async (t) => {
  const port = await freePort();
  const token = "t".repeat(40);
  await bridge(t, UNKNOWN, { AUTODOM_HTTP_PORT: String(port), AUTODOM_HTTP_TOKEN: token });
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const reply = await fetch(`http://127.0.0.1:${port}/tools/navigate`, { method: "POST", headers, body: JSON.stringify(back) });
  assert.deepEqual([reply.status, await reply.json()], [502, { error: NOTE }]);
});

// Asks an agent that drives a CLI, whose answers are given. Returns its reply and the prompt of a turn.
async function askCli(b, mode, answers) {
  const dir = mkdtempSync(join(box.tmp, "cli-"));
  const cli = join(dir, "cli.cjs");
  writeFileSync(cli, `#!${process.execPath}
const fs = require("fs"), n = fs.readdirSync(${JSON.stringify(dir)}).length - 1;
fs.writeFileSync(${JSON.stringify(dir)} + "/prompt-" + n, fs.readFileSync(0));
console.log(${JSON.stringify(answers.map((a) => JSON.stringify(a)))}[n] || '{"done":true,"steps":[]}');`, { mode: 0o755 });
  const reply = await new Promise((resolve) => {
    b.ws.on("message", (data) => {
      const msg = JSON.parse(String(data));
      if (msg.type === "AI_CHAT_RESPONSE" && msg.id === 1) resolve(msg);
    });
    b.send({ type: "AI_CHAT_REQUEST", id: 1, context: { url: "https://x.test/", title: "X" }, conversationHistory: [], text: "fill the form and create a lead", mode, provider: "cli", providerConfig: { provider: "cli", cliKind: "custom", cliBinary: cli } });
  });
  return { reply, prompt: (n) => readFileSync(join(dir, `prompt-${n}`), "utf8") };
}

test("the agents that drive a CLI: a batch with a failed step has failed, and the model reads all of it", { skip: process.platform === "win32" }, async (t) => {
  const click = { step: 1, tool: "click", args: {}, result: { ok: false, error: "Element not found: #x" } };
  for (const [results, ok] of [[[{ step: 0, tool: "scroll", result: { ok: true } }, click], false], [[{ step: 0, tool: "scroll", result: { ok: true } }], true]]) {
    const batch = { ok, executed: results.length, skipped: 0, results };
    const b = await startBridge(async (msg) => (msg.tool === "batch_actions" ? batch : { success: true }));
    t.after(() => b.stop());
    const { reply, prompt } = await askCli(b, "one tool at a time", [{ action: "tool", tool: "batch_actions", params: { actions: [{ tool: "scroll" }] } }, { action: "final", response: "Done" }]);
    assert.equal(reply.toolCalls?.find((c) => c.tool === "batch_actions")?.ok, ok, JSON.stringify(reply));
    if (!ok) assert.match(prompt(1), /Element not found: #x/);
  }
});

test("the agents that drive a CLI: the step has failed, and the plan stops", { skip: process.platform === "win32" }, async (t) => {
  for (const [mode, answers] of [
    ["vision-plan", [{ done: false, steps: [{ tool: "navigate", args: back }, { tool: "scroll", args: {} }] }, { done: true, steps: [] }]],
    ["one tool at a time", [{ action: "tool", tool: "navigate", params: back }, { action: "final", response: "Done" }]],
  ]) {
    const b = await bridge(t, UNKNOWN);
    const { reply, prompt } = await askCli(b, mode, answers);
    const step = reply.toolCalls?.find((c) => c.tool === "navigate");
    assert.equal(step?.ok, false, `${mode}: ${JSON.stringify(reply)}`);
    assert.equal(reply.toolCalls.some((c) => c.tool === "scroll"), false, "the plan stops there");
    assert.ok(prompt(1).includes("It is not known whether that is the previous one"), mode);
  }
});

test("what is known of a site does not count it as a visit", async () => {
  const home = mkdtempSync(join(box.tmp, "site-"));
  const memory = createSiteMemory({ home, env: {}, flushMs: -1 });
  const origin = "https://x.test";
  for (const result of [UNKNOWN, SLOW]) await memory.observe({ origin, tool: "navigate", params: back, result });
  assert.equal((await memory.read(origin)).visits, 1);
});
