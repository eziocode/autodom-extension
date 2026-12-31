// What a tool result says in `note` reaches the agent, also from the tools whose text is
// built from selected fields, and from a script that does not return it. The extension
// marks what must be told (`__tell`); server/dialog-notes.js looks after it.
import "./helpers/isolate.cjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { startBridge } from "./helpers/fake-bridge.mjs";

const NOTE = "This page may have read the real location.";
const SNAP = { mode: "interactive", tabId: 1, url: "https://crm.test/", snapshot: 'Page: Lead\n@e1 button "Save"' };
const SHOT = { screenshot: "data:image/jpeg;base64,AAAA", width: 10, height: 10 };
const times = (text, part) => text.split(part).length - 1;

async function bridge(t, answer) {
  const b = await startBridge((msg) => answer(msg));
  t.after(() => b.stop());
  // The whole reply: what is added comes as a block of its own.
  return async (name, args) => (await b.callRaw(name, args)).content.map((block) => block.text ?? "").join("\n");
}

test("take_snapshot prints the note in every mode", async (t) => {
  const call = await bridge(t, ({ params }) => (params.mode === "tree" ? { title: "Lead", tree: { tag: "body" }, note: NOTE } : { ...SNAP, note: NOTE }));
  for (const mode of ["interactive", "diff", "ax", "tree"]) assert.equal(times(await call("take_snapshot", { mode }), NOTE), 1, mode);
});

test("take_screenshot prints the note", async (t) => {
  const call = await bridge(t, () => ({ ...SHOT, note: NOTE }));
  assert.equal(times(await call("take_screenshot", {}), NOTE), 1);
});

test("the snapshot asked for with an action prints its own", async (t) => {
  const call = await bridge(t, ({ tool }) => (tool === "click" ? { success: true } : { ...SNAP, note: NOTE }));
  assert.equal(times(await call("click", { selector: "#a", snapshot: "full" }), NOTE), 1);
});

test("what must be told is told by any tool, once, and without its mark", async (t) => {
  const answers = {
    get_page_info: { title: "Lead", note: NOTE },
    get_network_requests: { requests: [{ method: "GET", url: "https://crm.test/a", status: 200, type: "xhr" }], note: NOTE },
    workflow_get: { ok: true, workflow: { name: "W", steps: [] }, note: NOTE },
    take_screenshot: { ...SHOT, note: NOTE },
    take_snapshot: { ...SNAP, note: NOTE },
  };
  const call = await bridge(t, ({ tool }) => ({ ...answers[tool], __tell: NOTE }));
  for (const [tool, args] of [["get_page_info", {}], ["get_network_requests", {}], ["workflow_view", { id: "w" }], ["take_screenshot", {}], ["take_snapshot", {}]]) {
    const text = await call(tool, args);
    assert.equal(times(text, NOTE), 1, `${tool}: ${text}`);
    assert.doesNotMatch(text, /__tell/, tool);
  }
});

test("a script that keeps the result to itself, and a batch", async (t) => {
  const call = await bridge(t, ({ tool }) => (tool === "take_screenshot" ? { ...SHOT, note: NOTE, __tell: NOTE } : { success: true, note: NOTE, __tell: NOTE }));
  const script = await call("run_code", { code: `await autodom.navigate({ url: "https://crm.test/" }); return 1;` });
  assert.equal(times(script, NOTE), 1, script);
  assert.doesNotMatch(script, /__tell/);
  assert.match(await call("batch_actions", { actions: [{ tool: "take_screenshot", params: {} }] }), new RegExp(NOTE));
});

test("a note that need not be told is not added", async (t) => {
  const call = await bridge(t, () => ({ ok: true, workflow: { name: "W", steps: [] }, note: "by the way" }));
  assert.doesNotMatch(await call("workflow_view", { id: "w" }), /by the way/);
});
