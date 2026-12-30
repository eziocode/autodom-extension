// A native dialog counts as named to the agent only when the agent hears of it. The
// extension counts it when its reply leaves; server/dialog-notes.js looks after what
// becomes of that reply: a script can keep it, a long result is cut, a client gives up.
// The second half drives the real server: a fake extension answers, and TOOL_CANCEL for
// a finished call is how it is told that nobody heard.
import box from "./helpers/isolate.cjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDialogNotes } from "../server/dialog-notes.js";
import { startBridge } from "./helpers/fake-bridge.mjs";

const SAVE = { type: "confirm", message: "Save draft?" };
const DELETE = { type: "confirm", message: 'Delete  "everything"?' };
const later = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (ready) => {
  for (let i = 0; i < 1000 && !ready(); i++) await later(10);
};

test("what the text shows is not repeated, in whatever form the JSON is printed", () => {
  const notes = createDialogNotes().start();
  notes.heard("click", { success: true, page_changes: { dialog: DELETE } }, () => {});
  for (const text of [JSON.stringify({ result: { dialog: DELETE } }), JSON.stringify([{ dialog: { ...DELETE, default_prompt: "x" } }], null, 2)]) {
    assert.deepEqual(notes.missingFrom(text), []);
  }
  for (const text of ["", "Delete", JSON.stringify({ dialog: SAVE })]) {
    assert.deepEqual(notes.missingFrom(text), [`This native dialog opened and was not answered: ${JSON.stringify(DELETE)}`]);
  }
});

test("a dialog that the text shows in another way is not repeated either", () => {
  const notes = createDialogNotes().start();
  notes.heard("click", { success: true, page_changes: { dialog: DELETE } }, () => {});
  const click = { success: true, page_changes: { dialog: DELETE } };
  const script = (result, more) => JSON.stringify({ ok: true, result, runId: "code_1_a", ...more });
  for (const [what, text] of [
    ["its result as a string", script(JSON.stringify(click))],
    ["the same, printed", script({ said: JSON.stringify(click, null, 2) })],
    ["twice a string", script(JSON.stringify(JSON.stringify([click])))],
    ["in the log", script(1, { logs: [JSON.stringify({ error: "DIALOG_OPEN", dialog: DELETE })] })],
    ["what a call threw", JSON.stringify({ ok: false, error: { name: "ToolError", message: "navigate: DIALOG_OPEN", details: { dialog: DELETE, hint: "" } } })],
    ["before a snapshot", `${JSON.stringify(click)}\n--- snapshot ---\nPage`],
    ["DIALOG_OPEN before other text", `${JSON.stringify({ error: "DIALOG_OPEN", dialog: DELETE }, null, 2)}\nPage`],
  ]) {
    assert.deepEqual(notes.missingFrom(text), [], what);
    assert.deepEqual(notes.missingFrom([text, "a note"]), [], what);
  }
  for (const [what, text] of [
    // The words alone may be anything: a button's label, an entry of a list.
    ["the message by itself", script(DELETE.message)],
    ["the message and its type", script(DELETE)],
    ["the words of a refusal", script(`ToolError: Another one is open: confirm "${DELETE.message}".`)],
    ["an answer", script({ success: true, action: "accept", dialog: DELETE })],
    ["an answer before other text", `${JSON.stringify({ success: true, action: "accept", dialog: DELETE })}\nPage`],
    ["the message among other text", script(`I saw ${DELETE.message} there`)],
    ["the message somewhere inside", script({ button: DELETE.message })],
    ["the message, but the script failed", JSON.stringify({ ok: false, result: DELETE.message, runId: "code_1_a" })],
    ["the message of another tool", JSON.stringify({ ok: true, result: DELETE.message })],
    ["another type", script({ page_changes: { dialog: { ...DELETE, type: "alert" } } })],
    ["another space in it", script({ page_changes: { dialog: { ...DELETE, message: 'Delete "everything"?' } } })],
    ["cut in the middle", script(JSON.stringify(click)).slice(0, 90)],
  ]) {
    assert.equal(notes.missingFrom(text).length, 1, what);
  }
  const empty = createDialogNotes().start();
  empty.heard("click", { page_changes: { dialog: { type: "alert", message: "" } } }, () => {});
  assert.equal(empty.missingFrom(script("")).length, 1, "an empty text says nothing of a dialog");
});

test("a dialog that has closed needs no note; one with the same text that is open does", () => {
  const all = createDialogNotes();
  const notes = all.start();
  const back = [];
  const heard = (callId, dialog, dialogState, tool = "click", result = { page_changes: { dialog } }) =>
    notes.heard(tool, result, () => back.push(callId), { callId, dialogState });
  heard(1, SAVE, "open");
  all.closed([1, 99]);
  assert.deepEqual(notes.missingFrom(""), []);
  heard(2, SAVE, "open");
  heard(3, SAVE, "open"); // the same text in another tab, or the next one of the page
  all.closed([2]);
  assert.equal(notes.missingFrom("").length, 1);
  // The answer to a third with that text. Its end was told by itself.
  heard(4, SAVE, "closed", "handle_dialog", { success: true, dialog: SAVE });
  assert.equal(notes.missingFrom("").length, 1);
  heard(5, DELETE, "closed"); // gone before the reply left
  assert.equal(notes.missingFrom("").length, 1);
  notes.end();
  assert.deepEqual(back, [3]);
  all.closed([3]); // after the end: nothing
});

test("an answered dialog needs no telling; one named twice is taken back twice", () => {
  const notes = createDialogNotes().start();
  const back = [];
  notes.heard("click", { page_changes: { dialog: SAVE } }, () => back.push("save"));
  notes.heard("handle_dialog", { success: true, dialog: SAVE }, () => back.push("answer"));
  notes.heard("click", { page_changes: { dialog: DELETE } }, () => back.push("click"));
  notes.heard("get_page_info", { error: "DIALOG_OPEN", dialog: DELETE }, () => back.push("info"));
  notes.heard("get_page_info", { title: "none" }, () => back.push("none"));
  assert.equal(notes.missingFrom("").length, 1);
  notes.end();
  assert.deepEqual(back, ["click", "info"]);
  notes.heard("click", { page_changes: { dialog: SAVE } }, () => back.push("late"));
  assert.deepEqual(back.slice(2), ["late"], "after the end nobody hears of anything");
});

test("a script that ends with nobody waiting for it takes its dialogs back", async () => {
  const notes = createDialogNotes({ collectMs: 5 });
  const back = [];
  notes.script("a").heard("click", { page_changes: { dialog: SAVE } }, () => back.push("a"));
  notes.scriptEnded("a");
  notes.script("b").heard("click", { page_changes: { dialog: SAVE } }, () => back.push("b"));
  const call = notes.start();
  notes.scriptEnded("b");
  notes.run(call, () => notes.report("b"));
  assert.equal(call.missingFrom("").length, 1);
  call.told();
  await later(20);
  assert.deepEqual(back, ["a"]);
});

// ─── Through the server ──────────────────────────────────────

// answers: tool → the result, or a function that makes it.
async function bridge(t, answers, options) {
  const cancelled = [];
  const b = await startBridge(async (msg) => {
    const answer = answers[msg.tool];
    return (typeof answer === "function" ? await answer(msg) : answer) ?? { success: true };
  }, {}, options);
  t.after(() => b.stop());
  b.ws.on("message", (data) => {
    const msg = JSON.parse(String(data));
    if (msg.type === "TOOL_CANCEL") cancelled.push([b.frames.find((f) => f.id === msg.id)?.tool, msg.reason]);
  });
  const textOf = async (name, args) => (await b.callRaw(name, args)).content.map((c) => c.text);
  return { ...b, cancelled, textOf };
}
const opens = (dialog) => ({ success: true, interrupted: "dialog", page_changes: { dialog } });
const NOTE = /^This native dialog opened and was not answered: \{"type":"confirm","message":"Save draft\?"\}$/;

test("server: a script that keeps a dialog to itself: the reply names it", async (t) => {
  const { textOf, cancelled } = await bridge(t, { click: opens(SAVE), handle_dialog: { success: true, action: "accept", dialog: SAVE } });
  const kept = await textOf("run_code", { code: `await autodom.click({ selector: "#a" }); return "done";` });
  assert.equal(kept.length, 2, JSON.stringify(kept));
  assert.equal(JSON.parse(kept[0]).result, "done");
  assert.match(kept[1], NOTE);
  assert.equal((await textOf("run_code", { code: `return await autodom.click({ selector: "#a" });` })).length, 1, "it passed the dialog on");
  assert.equal((await textOf("run_code", { code: `await autodom.click({ selector: "#a" }); await autodom.handle_dialog({ action: "accept" }); return 1;` })).length, 1, "it answered it");
  assert.equal((await textOf("click", { selector: "#a" })).length, 1, "a plain call is as before");
  assert.deepEqual(cancelled, []);
});

test("server: no note for a dialog that has closed, whoever closed it; one for each that is open", async (t) => {
  let close = () => {};
  const click = (msg) => ((msg.frame.dialogState = "open"), (close = () => b.send({ type: "DIALOG_CLOSED", ids: [msg.id] })), opens(SAVE));
  const b = await bridge(t, { click, get_page_info: () => (close(), {}) });
  const second = await startBridge(null, {}, { join: b, timeoutMs: 60000 });
  t.after(() => second.stop());
  for (const callRaw of [b.callRaw, second.callRaw]) {
    const run = async (code) => (await callRaw("run_code", { code })).content.map((c) => c.text);
    assert.equal((await run(`await autodom.click({ selector: "#a" }); await autodom.get_page_info({}); return 1;`)).length, 1);
    const [, note, ...more] = await run(`await autodom.click({ selector: "#a" }); await autodom.get_page_info({}); await autodom.click({ selector: "#a" }); return 1;`);
    assert.match(note, NOTE);
    assert.equal(more.length, 0);
  }
  assert.deepEqual(b.cancelled, []);
});

test("server: a script that returns the same words as the open dialog: the reply names it", async (t) => {
  const { textOf } = await bridge(t, { click: opens(SAVE) });
  const texts = await textOf("run_code", { code: `await autodom.click({ selector: "#a" }); return "Save draft?";` });
  assert.equal(JSON.parse(texts[0]).result, "Save draft?");
  assert.match(texts[1] || "", NOTE);
});

test("server: a dialog in the part of a long result that is cut is added", async (t) => {
  const { textOf } = await bridge(t, { click: opens(SAVE), get_page_info: { title: "x".repeat(60000) } });
  const actions = [{ tool: "get_page_info" }, { tool: "click", params: { selector: "#a" } }, { tool: "get_page_info" }];
  const [text, note] = await textOf("batch_actions", { actions });
  assert.match(text, /recall/);
  assert.doesNotMatch(text, /Save draft/);
  assert.match(note, NOTE);
});

test("server: a script or batch the client gives up on: what it was told is taken back", async (t) => {
  let going;
  const { rpc, cancelled, frames, textOf } = await bridge(t, { click: opens(SAVE), get_page_info: () => new Promise((r) => (going = r)) });
  for (const [name, args] of [
    ["run_code", { code: `await autodom.click({ selector: "#a" }); await autodom.get_page_info({});` }],
    ["batch_actions", { actions: [{ tool: "click", params: { selector: "#a" } }, { tool: "get_page_info" }] }],
  ]) {
    cancelled.length = frames.length = 0;
    const abandoned = rpc("tools/call", { name, arguments: args }).catch(() => {});
    while (!frames.some((f) => f.tool === "get_page_info")) await later(5);
    await rpc.cancelLast();
    await until(() => cancelled.length === 2);
    assert.deepEqual(cancelled.toSorted(), [["click", "not_delivered"], ["get_page_info", "client_cancelled"]], name);
    going({});
    void abandoned;
  }
  assert.equal((await textOf("click", { selector: "#a" })).length, 1);
});

test("server: an answer sent right after a script was given up comes after the take-back", async (t) => {
  const order = [];
  const { rpc, ws, frames } = await bridge(t, { click: opens(SAVE), get_page_info: () => new Promise(() => {}), handle_dialog: { success: true, dialog: SAVE } });
  ws.on("message", (data) => {
    const msg = JSON.parse(String(data));
    if (msg.type === "TOOL_CANCEL") order.push(`cancel ${frames.find((f) => f.id === msg.id)?.tool}`);
    if (msg.type === "TOOL_CALL") order.push(msg.tool);
  });
  for (const [next, running] of [["await autodom.get_page_info({})", "get_page_info"], ["await sleep(5000)", "click"], ["await sleep(5000)", "click"]]) {
    order.length = 0;
    void rpc("tools/call", { name: "run_code", arguments: { code: `await autodom.click({ selector: "#a" }); ${next};` } }).catch(() => {});
    while (!order.includes(running)) await later(5);
    await later(50);
    void rpc.cancelLast();
    await rpc("tools/call", { name: "handle_dialog", arguments: { action: "accept" } });
    assert.ok(order.indexOf("cancel click") > 0 && order.indexOf("cancel click") < order.indexOf("handle_dialog"), order.join());
  }
});

test("server: a call still running when its script has ended names nothing any more", async (t) => {
  let answer;
  const { textOf, cancelled } = await bridge(t, { click: () => new Promise((r) => (answer = r)) });
  const [text] = await textOf("run_code", { code: `autodom.click({ selector: "#a" }).catch(() => {}); await sleep(100); return 1;` });
  assert.equal(JSON.parse(text).result, 1);
  const before = cancelled.length;
  answer(opens(SAVE));
  await until(() => cancelled.length > before);
  assert.equal(cancelled.at(-1)?.[0], "click", JSON.stringify(cancelled));
  assert.ok(cancelled.length > before);
});

test("server: a reply that comes after the call was given up is taken back", async (t) => {
  let answer;
  const { rpc, frames, cancelled } = await bridge(t, { click: () => new Promise((r) => (answer = r)) });
  void rpc("tools/call", { name: "click", arguments: { selector: "#a" } }).catch(() => {});
  while (!frames.length) await later(5);
  await rpc.cancelLast();
  await until(() => cancelled.length === 1);
  answer(opens(SAVE)); // as if it had left before the cancel came
  await until(() => cancelled.length === 2);
  assert.deepEqual(cancelled, [["click", "client_cancelled"], ["click", "late_reply"]]);
});

test("server: a script paused for approval keeps what it knows, and tells it when it pauses", async (t) => {
  const { textOf, cancelled } = await bridge(t, {
    click: opens(SAVE),
    navigate: (msg) => (msg.confirmed ? opens(DELETE) : { approvalRequired: true, tool: "navigate", tier: "destructive", domain: "x.test", message: "ask" }),
    handle_dialog: { success: true, action: "accept", dialog: DELETE },
  });
  const code = `await autodom.click({ selector: "#a" }); await autodom.navigate({ url: "https://x.test/" }); await autodom.handle_dialog({ action: "accept" }); return 1;`;
  const [held, note] = await textOf("run_code", { code });
  assert.match(note, NOTE);
  const done = await textOf("confirm_action", { confirmId: JSON.parse(held).confirmId });
  assert.equal(done.length, 1, JSON.stringify(done));
  assert.equal(JSON.parse(done[0]).result, 1);
  assert.deepEqual(cancelled, []);
});

test("server: the same for a client that shares the bridge of another", async (t) => {
  let answer;
  const first = await bridge(t, { click: opens(SAVE), get_page_info: () => new Promise((r) => (answer = r)) });
  const second = await startBridge(null, {}, { join: first, timeoutMs: 60000 }); // joining takes seconds
  t.after(() => second.stop());
  assert.match((await second.callRaw("run_code", { code: `await autodom.click({ selector: "#a" }); return 1;` })).content[1].text, NOTE);
  assert.deepEqual(first.cancelled, []);
  void second.rpc("tools/call", { name: "run_code", arguments: { code: `await autodom.click({ selector: "#a" }); await autodom.get_page_info({});` } }).catch(() => {});
  while (!answer) await later(5);
  await second.rpc.cancelLast();
  await until(() => first.cancelled.length === 2);
  assert.deepEqual(first.cancelled.toSorted(), [["click", "not_delivered"], ["get_page_info", "client_cancelled"]]);
});

test("server: an approval asked of the user leaves a paused script what it knows", async (t) => {
  const { rpc, cancelled } = await bridge(t, {
    click: opens(SAVE),
    navigate: (msg) => (msg.confirmed ? { success: true } : { approvalRequired: true, tool: "navigate", tier: "destructive", domain: "x.test", message: "ask" }),
  }, { initialize: false });
  const _meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "asks", version: "1" },
    "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
  };
  const args = { name: "run_code", arguments: { code: `await autodom.click({ selector: "#a" }); await autodom.navigate({ url: "https://x.test/" }); return 1;` }, _meta };
  const { result: asked } = await rpc("tools/call", args);
  assert.equal(asked.resultType, "input_required", JSON.stringify(asked));
  await later(50);
  assert.deepEqual(cancelled, []);
  const { result } = await rpc("tools/call", { ...args, requestState: asked.requestState, inputResponses: { approve: { action: "accept", content: { approve: true } } } });
  assert.equal(JSON.parse(result.content[0].text).result, 1, JSON.stringify(result));
  assert.match(result.content[1].text, NOTE);
  assert.deepEqual(cancelled, []);
});

// A request from the chat panel. Resolves with its last reply.
async function chat({ ws, send }, id, request) {
  const reply = new Promise((resolve) => ws.on("message", (data) => {
    const msg = JSON.parse(String(data));
    if (msg.type === "AI_CHAT_RESPONSE" && msg.id === id) resolve(msg);
  }));
  send({ type: "AI_CHAT_REQUEST", id, context: { url: "https://x.test/", title: "X" }, conversationHistory: [], ...request });
  return reply;
}

test("server: a plan for a CLI, whose steps it sees only in short, is told of the dialog", { skip: process.platform === "win32" }, async (t) => {
  const b = await bridge(t, { click_by_index: opens(SAVE), take_snapshot: { snapshot: "Page" } });
  const dir = mkdtempSync(join(box.tmp, "cli-"));
  const answers = [{ done: false, steps: [{ tool: "click_by_index", args: { index: 1 } }] }, { done: true, steps: [] }].map((a) => JSON.stringify(a));
  const cli = join(dir, "cli.cjs");
  writeFileSync(cli, `#!${process.execPath}
const fs = require("fs"), n = fs.readdirSync(${JSON.stringify(dir)}).length - 1;
fs.writeFileSync(${JSON.stringify(dir)} + "/prompt-" + n, fs.readFileSync(0));
console.log(${JSON.stringify(answers)}[n]);`, { mode: 0o755 });
  const reply = await chat(b, 1, { text: "fill the form and create a lead", mode: "vision-plan", provider: "cli", providerConfig: { provider: "cli", cliKind: "custom", cliBinary: cli } });
  assert.match(reply.response || "", /^Done/, JSON.stringify(reply));
  const prompts = readdirSync(dir).filter((f) => f.startsWith("prompt-")).sort().map((f) => readFileSync(join(dir, f), "utf8"));
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(prompts[0], /Save draft/);
  assert.match(prompts[1].trim().split("\n").at(-1), NOTE);
  assert.deepEqual(b.cancelled, []);
});

test("server: a chat command that no model hears the result of names nothing", async (t) => {
  const b = await bridge(t, { click: opens(SAVE) });
  await chat(b, 1, { text: "click Save", provider: "ide" });
  await until(() => b.cancelled.length);
  assert.deepEqual([b.frames.map((f) => f.tool), b.cancelled], [["click"], [["click", "not_delivered"]]]);
});
