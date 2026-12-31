// One risk table for the server and the extension. The server holds destructive
// calls in confirm mode; the extension applies the user's approval rules and the
// chat agent's prompts. A tool that is riskier on one side slips past the other.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import * as server from "../server/tool-tiers.js";
import { startBridge } from "./helpers/fake-bridge.mjs";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const ctx = { chrome: { storage: {} }, setTimeout, clearTimeout, URL };
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(read("../extension/background/action-gate.js"), ctx);
const Gate = ctx.AutoDOMActionGate;

const registered = [...new Set([...read("../server/index.js").matchAll(/^\s*name: "([a-z0-9_]+)",$/gm)].map((m) => m[1]))];
const handled = [...read("../extension/background/service-worker.js").matchAll(/^\s*\["([a-z0-9_]+)", tool[A-Z]/gm)].map((m) => m[1]);

// Calls whose risk depends on what they are asked to do.
const BY_PARAMS = [
  ["fetch_page_source", { url: "https://a.test/" }, "read"],
  ["fetch_page_source", { url: "https://a.test/", method: "head" }, "read"],
  ["fetch_page_source", { url: "https://a.test/", method: "POST" }, "destructive"],
  ["browser_fetch_raw", { url: "https://a.test/", body: "a=1" }, "destructive"],
  ["verify_artifact_counts", { url: "https://a.test/" }, "read"],
  ["verify_artifact_counts", { url: "https://a.test/", method: "DELETE" }, "destructive"],
  ["get_cookies", {}, "read"],
  ["get_cookies", { values: true }, "destructive"],
  ["har_start", {}, "write"],
  ["har_start", { includeSensitive: true }, "destructive"],
  ["network_rules", {}, "read"],
  ["network_rules", { action: "list" }, "read"],
  ["network_rules", { action: "add" }, "destructive"],
  ["iframe_interact", { action: "extract_text" }, "read"],
  ["iframe_interact", { action: "click" }, "write"],
  ["shadow_interact", {}, "read"],
  ["shadow_interact", { action: "type" }, "write"],
  ["browser_tabs", {}, "read"],
  ["browser_tabs", { action: "select" }, "write"],
  ["browser_tabs", { action: "NEW" }, "destructive"],
  ["browser_tabs", { action: "something" }, "destructive"],
];

test("the server and the extension hold the same table", () => {
  const names = (tools) => Object.entries(tools).map(([risk, list]) => [risk, list.trim().split(/\s+/)]);
  assert.deepEqual(names({ ...Gate.toolRisk.TOOLS }), names(server.TOOLS));
  // The server's own calls.
  for (const [tool, tier] of [["__session_live", "read"], ["__diagnostics", "read"], ["__get_pinned_tab", "read"], ["__finish_session", server.getToolTier("finish_session")]]) {
    assert.deepEqual([server.getToolTier(tool), Gate.tierOf(tool)], [tier, tier], tool);
  }
  const all = names(server.TOOLS).flatMap(([, list]) => list);
  assert.equal(new Set(all).size, all.length, "a tool is listed twice");
});

test("every tool is listed, and both sides agree on its tier", () => {
  assert.ok(registered.length >= 157 && handled.length > 80, `${registered.length} registered, ${handled.length} handled`);
  const missing = [...registered, ...handled].filter((name) => !server.TOOL_TIERS.has(name));
  assert.deepEqual([...new Set(missing)], []);
  for (const name of server.TOOL_TIERS.keys()) {
    assert.equal(Gate.tierOf(name, {}), server.getToolTier(name, {}), name);
  }
});

test("calls whose risk depends on their parameters", () => {
  for (const [tool, params, tier] of BY_PARAMS) {
    const label = `${tool} ${JSON.stringify(params)}`;
    assert.equal(server.getToolTier(tool, params), tier, `server: ${label}`);
    assert.equal(Gate.tierOf(tool, params), tier, `extension: ${label}`);
  }
  assert.equal(server.getToolTier("a_tool_nobody_listed"), "write");
  assert.equal(Gate.tierOf("a_tool_nobody_listed"), "write");
});

test("what leaves the page, changes what a site stores or reaches files is destructive", () => {
  for (const name of [
    "navigate", "open_new_tab", "close_tab", "switch_tab", "set_cookie", "set_storage", "upload_file", "handle_dialog",
    "fill_form", "run_code", "script_save", "execute_code",
  ]) {
    assert.equal(server.TOOL_TIERS.get(name), "destructive", name);
  }
});

test("confirm mode holds the tools the two tables disagreed on, and page.eval", async (t) => {
  const seen = [];
  const bridge = await startBridge((msg) => (seen.push(msg.tool), { success: true }), { AUTODOM_CONFIRM_MODE: "true" });
  t.after(() => bridge.stop());
  for (const [tool, args] of [
    ["open_new_tab", { url: "https://a.test/" }],
    ["set_cookie", { name: "a", value: "b" }],
    ["set_storage", { key: "a", value: "b" }],
    ["close_tab", { tabId: 1 }],
    ["run_code", { code: "return await page.eval(() => document.title)" }],
  ]) {
    const held = await bridge.call(tool, args);
    assert.equal(held.confirmRequired, true, `${tool}: ${JSON.stringify(held)}`);
  }
  assert.deepEqual(seen, [], "nothing reached the browser");
  const looks = await bridge.call("get_page_info", {});
  assert.equal(looks.confirmRequired, undefined, "reads are not held");
});
