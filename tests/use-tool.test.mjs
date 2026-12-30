// use_tool: the tools the lean list leaves out, one call at a time, for a
// model that does not write run_code scripts. Against the real server with a
// fake extension: the inner tool runs as if called by name (lenient
// arguments, holds, output shaping), and failures say so with isError.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { startBridge } from "./helpers/fake-bridge.mjs";

const text = (r) => r?.content?.find((c) => c.type === "text")?.text ?? "";
const all = (r) => (r?.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");

test("no arguments: one line per tool that is not in the list; query narrows it", async (t) => {
  const bridge = await startBridge(() => ({ success: true }));
  t.after(() => bridge.stop());
  const listed = new Set(await bridge.tools());
  assert.ok(listed.has("use_tool") && !listed.has("get_cookies"), "the lean list is in force");

  const index = String(await bridge.call("use_tool", {}));
  assert.match(index, /^\d+ tools not in your list\./);
  assert.match(index, /\nget_cookies: /);
  assert.match(index, /\ndrag_and_drop: /);
  assert.doesNotMatch(index, /\nclick: /, "tools already listed are left out");
  assert.doesNotMatch(index, /\nuse_tool: /);
  assert.doesNotMatch(index, /\nbrowser_click: /, "the Playwright aliases duplicate core tools");
  const lines = index.split("\n").slice(1);
  assert.ok(lines.every((l) => l.length < 160), "one short line each");
  assert.ok(index.length < 14000, `the index is ${index.length} characters`);

  const cookies = String(await bridge.call("use_tool", { query: "cookie" }));
  assert.match(cookies, /matching "cookie"/);
  assert.ok(cookies.split("\n").length < 12);
  assert.match(cookies, /\ndelete_cookie: /);
});

test("{name}: the tool's parameters; {name, args}: the call, with the usual lenient arguments", async (t) => {
  const seen = [];
  const bridge = await startBridge((msg) => (seen.push(msg), { success: true, tag: "DIV" }));
  t.after(() => bridge.stop());

  const described = await bridge.call("use_tool", { name: "double_click" });
  assert.equal(described.tool, "double_click");
  assert.ok("selector" in described.parameters.properties);
  assert.equal(seen.length, 0, "describing a tool does not call it");

  // `element` is another tool's word for `selector`; "false" is a string.
  const r = await bridge.callRaw("use_tool", { name: "double_click", args: { element: "#row", observe: "false" } });
  assert.equal(r.isError, undefined);
  const frame = seen.find((m) => m.tool === "double_click");
  assert.deepEqual(frame.params, { selector: "#row", observe: false });
  assert.match(text(r), /"success":true/);
  assert.match(all(r), /arguments adjusted/, "what was renamed is said, as for a direct call");

  // A tool that takes nothing is simply called.
  await bridge.call("use_tool", { name: "list_iframes" });
  assert.ok(seen.some((m) => m.tool === "list_iframes"));
});

test("a wrong name or wrong arguments is an error that says what to do", async (t) => {
  const seen = [];
  const bridge = await startBridge((msg) => (seen.push(msg), { success: true }));
  t.after(() => bridge.stop());

  let r = await bridge.callRaw("use_tool", { name: "cookie_get" });
  assert.equal(r.isError, true);
  const unknown = JSON.parse(text(r));
  assert.match(unknown.error, /Unknown tool: cookie_get/);
  assert.match(unknown.tools, /get_cookies: /, "near names are offered");

  r = await bridge.callRaw("use_tool", { name: "delete_cookie", args: {} });
  assert.equal(r.isError, true);
  const bad = JSON.parse(text(r));
  assert.match(bad.error, /Invalid arguments for delete_cookie: name/);
  assert.ok("name" in bad.parameters.properties, "the parameters come with the error");

  r = await bridge.callRaw("use_tool", { name: "use_tool", args: {} });
  assert.equal(r.isError, true, "it does not call itself");
  assert.equal(seen.length, 0);
});

test("a call held for approval through use_tool is confirmed like any other and runs the inner tool", async (t) => {
  const seen = [];
  const bridge = await startBridge((msg) => {
    seen.push(msg);
    // The extension's approval rule asks first; the confirmed call goes through.
    if (msg.tool === "delete_cookie" && !msg.confirmed) {
      return { approvalRequired: true, tool: "delete_cookie", tier: "destructive", domain: "crm.test", message: "Your rule asks first." };
    }
    return { success: true, removed: msg.params?.name };
  });
  t.after(() => bridge.stop());

  const raw = await bridge.callRaw("use_tool", { name: "delete_cookie", args: { name: "sid" } });
  assert.equal(raw.isError, undefined, "a held call is not a failure");
  const held = JSON.parse(text(raw));
  assert.equal(held.confirmRequired, true, JSON.stringify(held));
  assert.equal(held.tool, "delete_cookie", "the hold names the tool that will run");
  await bridge.approve(held.confirmId);
  const done = await bridge.call("confirm_action", { confirmId: held.confirmId });
  assert.doesNotMatch(JSON.stringify(done), /"error"/, JSON.stringify(done));
  const calls = seen.filter((m) => m.tool === "delete_cookie");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].params, { name: "sid" }, "the approved call carries the held arguments");
  assert.ok(!seen.some((m) => m.tool === "use_tool"), "use_tool itself never reaches the extension");
});

test("isError marks a failed result, for a direct call too, and not a success", async (t) => {
  const bridge = await startBridge((msg) => (msg.tool === "click" ? { error: "Element not found: #gone", hint: "take_snapshot" } : { success: true }));
  t.after(() => bridge.stop());
  const failed = await bridge.callRaw("click", { selector: "#gone" });
  assert.equal(failed.isError, true);
  assert.match(text(failed), /Element not found/);
  const fine = await bridge.callRaw("scroll", { direction: "down" });
  assert.equal(fine.isError, undefined);
  const viaUse = await bridge.callRaw("use_tool", { name: "get_page_info" });
  assert.equal(viaUse.isError, undefined);
});
