// What each kind of MCP client is shown and how loosely it may call, against
// the real server with a fake extension behind it:
//
//   - tools/list per client: the useful tools first for all, a list that fits
//     for the clients with a hard limit, the whole list for the rest
//   - every listed schema is safe for the narrowest client (no keyword a
//     function-calling subset rejects), and no one tool's schema balloons
//   - a call a model fills a little differently still reaches the extension as
//     the tool documents it, and says what was adjusted
//   - autodom_diagnostics names the client and what it was shown
//
// The pieces are unit tested in tool-args.test.mjs and client-profile.test.mjs.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { startBridge as startLeanBridge } from "./helpers/fake-bridge.mjs";
import { CORE_ORDER, LEAN_BUDGET, MIN_BUDGET } from "../server/client-profile.js";

// Most of this file is about the whole list and how it is cut per client,
// which is what AUTODOM_TOOLS=full gives. The default (lean) list has its own
// section at the end and uses startLeanBridge.
const startBridge = (onToolCall, env = {}, opts) => startLeanBridge(onToolCall, { AUTODOM_TOOLS: "full", ...env }, opts);

const ok = (msg) => ({ success: true, tool: msg.tool, echoed: msg.params });
// Real clients send a name and a version (the protocol requires both).
const ask = async (clientInfo, env = {}) => {
  const bridge = await startBridge(ok, env, { clientInfo: { version: "1", ...clientInfo } });
  try {
    return { tools: await bridge.listTools(), instructions: bridge.instructions };
  } finally {
    await bridge.stop();
  }
};
const text = (r) => r?.content?.find((c) => c.type === "text")?.text ?? "";

// ── what is listed ──────────────────────────────────────────────────────

test("a client with no known limit gets every tool, the useful ones first", async () => {
  for (const name of ["claude-code", "codex-mcp-client", "my-custom-agent"]) {
    const { tools } = await ask({ name, version: "1" });
    assert.equal(tools.length, 138, name);
    assert.deepEqual(tools.slice(0, MIN_BUDGET).map((t) => t.name), CORE_ORDER.slice(0, MIN_BUDGET), name);
    assert.ok(tools.findIndex((t) => t.name === "drag_and_drop") < 24, `${name}: drag_and_drop is near the top`);
  }
});

test("Cursor gets a list that fits its limit, with what reaches the rest in it", async () => {
  const { tools } = await ask({ name: "cursor-vscode", version: "1" });
  assert.equal(tools.length, 30);
  const names = tools.map((t) => t.name);
  for (const need of ["navigate", "take_snapshot", "click", "hover", "drag_and_drop", "press_key", "finish_session", "confirm_action", "run_code", "code_api"]) {
    assert.ok(names.includes(need), need);
  }
  const run = tools.find((t) => t.name === "run_code");
  assert.match(run.description, /108 more tools are not listed/);
  assert.match(tools.find((t) => t.name === "code_api").description, /code_api returns every tool/);
  assert.doesNotMatch(tools.find((t) => t.name === "click").description, /not listed/, "only the two tools that reach the rest say so");
});

test("VS Code's Copilot gets a list under its 128-tool limit", async () => {
  const { tools } = await ask({ name: "Visual Studio Code", version: "1.100" });
  assert.equal(tools.length, 80);
  assert.ok(tools.length < 128);
});

test("the cut can be lifted, moved, or turned off by hand", async () => {
  assert.equal((await ask({ name: "cursor-vscode" }, { AUTODOM_LISTING_BUDGET: "full" })).tools.length, 138);
  assert.equal((await ask({ name: "cursor-vscode" }, { AUTODOM_CLIENT_PROFILE: "off" })).tools.length, 138);
  assert.equal((await ask({ name: "my-local-model-chat" }, { AUTODOM_LISTING_BUDGET: "40" })).tools.length, 40, "a small model asks for a short list");
  assert.equal((await ask({ name: "something-else" }, { AUTODOM_CLIENT: "cursor" })).tools.length, 30, "a client that does not say who it is can be told");
});

test("Code Mode only still lists just its tools, whatever the client", async () => {
  const { tools } = await ask({ name: "cursor-vscode" }, { AUTODOM_CODE_MODE: "only" });
  assert.ok(tools.length < 30);
  assert.ok(tools.some((t) => t.name === "run_code"));
});

// ── the schemas ─────────────────────────────────────────────────────────

const FORBIDDEN = ["$schema", "$ref", "$defs", "definitions", "prefixItems", "propertyNames", "patternProperties", "not", "allOf", "oneOf", "const", "if", "then", "else", "exclusiveMinimum", "exclusiveMaximum", "unevaluatedProperties"];
// A property that takes anything has no type; that is its meaning.
const UNTYPED_OK = new Set(["network_rules:json"]);

function walk(node, visit, path = "") {
  if (Array.isArray(node)) return node.forEach((n, i) => walk(n, visit, `${path}[${i}]`));
  if (!node || typeof node !== "object") return;
  visit(node, path);
  for (const [k, v] of Object.entries(node)) {
    if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {
      for (const [pk, pv] of Object.entries(v)) walk(pv, visit, `${path}.${pk}`);
    } else walk(v, visit, `${path}.${k}`);
  }
}

test("every listed schema is safe for a client that takes a narrow function-calling schema", async () => {
  const { tools } = await ask({ name: "my-custom-agent" });
  const problems = [];
  for (const t of tools) {
    if (!/^[a-z][a-z0-9_]*$/.test(t.name) || t.name.length > 40) problems.push(`${t.name}: name`);
    if (t.inputSchema?.type !== "object") problems.push(`${t.name}: root is not an object`);
    walk(t.inputSchema, (node, path) => {
      for (const key of FORBIDDEN) if (key in node && !path.endsWith(`.properties`)) problems.push(`${t.name}${path}: ${key}`);
      if (node.type === "array" && !node.items) problems.push(`${t.name}${path}: array without items`);
      if (node.properties) {
        for (const [pk, pv] of Object.entries(node.properties)) {
          const typed = pv && (pv.type || pv.anyOf || pv.enum);
          if (!typed && !UNTYPED_OK.has(`${t.name}:${pk}`)) problems.push(`${t.name}${path}.${pk}: no type`);
        }
      }
      if (node.anyOf) {
        const branches = node.anyOf.map((b) => b.type || (b.enum ? "enum" : "?"));
        if (branches.includes("?") || branches.some((b) => b === "anyOf")) problems.push(`${t.name}${path}: anyOf with an untyped branch`);
      }
    });
  }
  assert.deepEqual(problems, [], problems.join("\n"));
});

// What `session` and `task` add to a tool, in characters. The list has two limits:
// one for what the tools say themselves, one for what a model is really sent.
const SESSION_COST = 135;
const ownSize = (t) => JSON.stringify(t).length - (["code_api", "recall"].includes(t.name) ? 0 : SESSION_COST);
const sum = (tools, size) => tools.reduce((n, t) => n + size(t), 0);
const sentSize = (tools) => JSON.stringify(tools).length;

test("the list stays a size a small model can take", async () => {
  const { tools } = await ask({ name: "my-custom-agent" });
  const big = tools.filter((t) => ownSize(t) > 3600).map((t) => `${t.name} ${ownSize(t)}`);
  assert.deepEqual(big, [], "one tool's schema should not be most of a page");
  const total = sum(tools, ownSize);
  assert.ok(total < 105000, `the whole list is ${total} characters`);
  assert.ok(sentSize(tools) < 120500, `the whole list as sent is ${sentSize(tools)} characters`);
  const long = tools.filter((t) => (t.description || "").length > 1600).map((t) => t.name);
  assert.deepEqual(long, [], "descriptions stay short enough to read");
  const cursor = (await ask({ name: "cursor-vscode" })).tools;
  const cursorChars = sum(cursor, ownSize);
  assert.ok(cursorChars < 35000, `Cursor's list is ${cursorChars} characters over ${cursor.length} tools (about 8k tokens expected)`);
  assert.ok(sentSize(cursor) < 35000, `Cursor's list as sent is ${sentSize(cursor)} characters`);
});

test("every name in the priority order is a real tool", async () => {
  const { tools } = await ask({ name: "my-custom-agent" });
  const have = new Set(tools.map((t) => t.name));
  const missing = CORE_ORDER.filter((n) => !have.has(n));
  assert.deepEqual(missing, [], "a renamed or removed tool must leave CORE_ORDER too");
});

test("every tool but code_api and recall takes the session, and only there", async () => {
  const bridge = await startBridge(ok, { AUTODOM_SESSIONS: "strict", AUTODOM_PLAYWRIGHT_COMPAT: "1" });
  try {
    const tools = await bridge.listTools();
    const takes = (t) => ["session", "task"].filter((p) => t.inputSchema.properties[p]?.type === "string" && !(t.inputSchema.required || []).includes(p));
    assert.deepEqual(tools.filter((t) => takes(t).length !== 2).map((t) => t.name).sort(), ["code_api", "recall"]);
    assert.ok(tools.filter((t) => ["code_api", "recall"].includes(t.name)).every((t) => takes(t).length === 0));
    const { session, task } = tools.find((t) => t.name === "click").inputSchema.properties;
    assert.equal(session.description, "Your session id");
    assert.equal(task.description, "First call only: names the work");
    assert.ok(JSON.stringify({ session, task }).length <= SESSION_COST, "what every tool pays for it");

    // A script and use_tool run in the session of the call they are in.
    const api = JSON.stringify(await bridge.call("code_api", { tools: ["click", "list_tabs", "finish_session"] }));
    assert.match(api, /click/);
    assert.doesNotMatch(api, /\bsession\??:|\btask\??:/);
    const { parameters } = await bridge.call("use_tool", { name: "double_click" });
    assert.ok(!("session" in parameters.properties) && !("task" in parameters.properties));
  } finally {
    await bridge.stop();
  }
});

// ── how a call may be made ──────────────────────────────────────────────

test("a call another agent would phrase differently reaches the extension as documented", async () => {
  const calls = [];
  const bridge = await startBridge((msg) => (calls.push(msg), ok(msg)), {}, { clientInfo: { name: "codex-mcp-client", version: "1" } });
  try {
    const r = await bridge.callRaw("drag_and_drop", {
      source: "#title",
      target: "#slot",
      deltaY: "-80",
      requireEffect: "true",
      via: '[{"x":"1","y":"2"}]',
      modifiers: null,
      steps: "",
      colour: "red",
    });
    assert.ok(!r.isError, text(r));
    const frame = calls.find((c) => c.tool === "drag_and_drop");
    assert.ok(frame, "the extension was called");
    assert.deepEqual(frame.params, { sourceSelector: "#title", targetSelector: "#slot", deltaY: -80, requireEffect: true, via: [{ x: 1, y: 2 }] });
    const note = r.content.map((c) => c.text || "").join("\n");
    assert.match(note, /\[autodom\] arguments adjusted: source → sourceSelector; target → targetSelector; ignored unknown parameter "colour"/);
    // the tool's own result is first and whole
    assert.match(r.content[0].text, /"success":\s*true/);
  } finally {
    await bridge.stop();
  }
});

test("a call made as documented carries no note and is unchanged", async () => {
  const calls = [];
  const bridge = await startBridge((msg) => (calls.push(msg), ok(msg)), {}, { clientInfo: { name: "claude-code", version: "1" } });
  try {
    const r = await bridge.callRaw("drag_and_drop", { sourceSelector: "#a", deltaY: -80, requireEffect: false });
    assert.equal(r.content.length, 1);
    assert.doesNotMatch(text(r), /arguments adjusted/);
    assert.deepEqual(calls.find((c) => c.tool === "drag_and_drop").params, { sourceSelector: "#a", deltaY: -80, requireEffect: false });
  } finally {
    await bridge.stop();
  }
});

test("hover and click_at_coordinates take the usual other words", async () => {
  const calls = [];
  const bridge = await startBridge((msg) => (calls.push(msg), ok(msg)), {}, { clientInfo: { name: "gemini-cli-mcp-client", version: "1" } });
  try {
    await bridge.callRaw("hover", { element: "#menu", holdMs: "300", trusted: "true" });
    await bridge.callRaw("click_at_coordinates", { clientX: "10", clientY: 20, doubleClick: "false" });
    assert.deepEqual(calls.find((c) => c.tool === "hover").params, { selector: "#menu", holdMs: 300, trusted: true });
    assert.deepEqual(calls.find((c) => c.tool === "click_at_coordinates").params, { x: 10, y: 20, double: false, button: "left" });
  } finally {
    await bridge.stop();
  }
});

test("get_dom_details is listed, takes the usual other words for its parameters, and reaches the extension as documented", async () => {
  const calls = [];
  const bridge = await startBridge((msg) => (calls.push(msg), { success: true, links: [], nodes: [] }), {}, { clientInfo: { name: "codex-mcp-client", version: "1" } });
  try {
    const listed = await bridge.listTools();
    const tool = listed.find((t) => t.name === "get_dom_details");
    assert.ok(tool, "listed");
    assert.ok(["selector", "depth", "maxNodes", "maxLinks", "links", "related", "includeHidden"].every((k) => k in tool.inputSchema.properties));
    await bridge.callRaw("get_dom_details", { element: "#menu-btn", depth: "2", maxLinks: "10", includeHidden: "true", related: null });
    const frame = calls.find((c) => c.tool === "get_dom_details");
    assert.deepEqual(frame.params, { selector: "#menu-btn", depth: 2, maxLinks: 10, includeHidden: true });
  } finally {
    await bridge.stop();
  }
});

test("null where a value is allowed is passed on, and where it is not it is left out", async () => {
  const calls = [];
  const bridge = await startBridge((msg) => (calls.push(msg), ok(msg)), {}, { clientInfo: { name: "x", version: "1" } });
  try {
    await bridge.callRaw("set_attribute", { selector: "#a", attribute: "title", value: null });
    assert.equal(calls.find((c) => c.tool === "set_attribute").params.value, null, "null removes the attribute: it means something here");
    await bridge.callRaw("scroll", { direction: "Down", amount: null });
    const scroll = calls.find((c) => c.tool === "scroll").params;
    assert.equal(scroll.direction, "down");
    assert.equal(scroll.amount, 500, "left out, so the schema's default applies");
  } finally {
    await bridge.stop();
  }
});

test("a call that cannot be made right says exactly what is missing", async () => {
  const bridge = await startBridge(ok, {}, { clientInfo: { name: "x", version: "1" } });
  try {
    const r = await bridge.callRaw("click_at_coordinates", { x: "not a number" });
    assert.equal(r.isError, true);
    assert.match(text(r), /Invalid arguments for tool click_at_coordinates/);
    assert.match(text(r), /x/);
    assert.match(text(r), /y/);
  } finally {
    await bridge.stop();
  }
});

// ── diagnostics ─────────────────────────────────────────────────────────

test("autodom_diagnostics names the client and what it was shown", async () => {
  const bridge = await startBridge(ok, {}, { clientInfo: { name: "cursor-vscode", version: "0.9" } });
  try {
    await bridge.listTools();
    const report = await bridge.call("autodom_diagnostics", {});
    assert.equal(report.mcpClient.client.id, "cursor");
    assert.equal(report.mcpClient.client.name, "cursor-vscode");
    assert.equal(report.mcpClient.client.version, "0.9");
    assert.equal(report.mcpClient.listing.listed, 30);
    assert.equal(report.mcpClient.listing.total, 138);
    assert.match(report.mcpClient.listing.reason, /Cursor/);
    assert.ok(report.mcpClient.listing.approxTokens < 12000);
  } finally {
    await bridge.stop();
  }
});

test("autodom_diagnostics knows the client from the handshake, before it lists any tools", async () => {
  const bridge = await startBridge(ok, {}, { clientInfo: { name: "Visual Studio Code", version: "1.2" } });
  try {
    const report = await bridge.call("autodom_diagnostics", {});
    assert.equal(report.mcpClient.client.id, "copilot");
    assert.equal(report.mcpClient.client.version, "1.2");
  } finally {
    await bridge.stop();
  }
});

test("autodom_diagnostics names the _meta keys sent with tools/call, never their values", async () => {
  const bridge = await startBridge(ok, {});
  try {
    await bridge.rpc("tools/call", { name: "list_tabs", arguments: {}, _meta: { "claudecode/sessionId": "secret-value", progressToken: 7 } });
    const r = await bridge.rpc("tools/call", { name: "autodom_diagnostics", arguments: {} });
    const report = JSON.parse(text(r.result));
    assert.deepEqual(report.mcpClient.metaKeys, ["claudecode/sessionId", "progressToken"]);
    assert.ok(!text(r.result).includes("secret-value"));
  } finally {
    await bridge.stop();
  }
});

test("autodom_diagnostics reports the client that calls it, not the last one to list tools", async () => {
  // On the 2026-07-28 protocol every request names its client, so two clients
  // can share one server. Diagnostics used to show whichever listed tools last.
  const bridge = await startBridge(ok, {}, { initialize: false });
  const meta = (name) => ({
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name, version: "1" },
    "io.modelcontextprotocol/clientCapabilities": {},
  });
  try {
    const listed = await bridge.rpc("tools/list", { _meta: meta("cursor-vscode") });
    assert.equal(listed.result?.tools?.length, 30, JSON.stringify(listed.error || "").slice(0, 300));
    const r = await bridge.rpc("tools/call", { name: "autodom_diagnostics", arguments: {}, _meta: meta("Visual Studio Code") });
    const report = JSON.parse(r.result.content.find((c) => c.type === "text").text);
    assert.equal(report.mcpClient.client.id, "copilot");
    assert.equal(report.mcpClient.client.name, "Visual Studio Code");
    assert.equal(report.mcpClient.listing.listed, 80);
  } finally {
    await bridge.stop();
  }
});

test("a limit the client has and the list does not respect is a warning, not silence", async () => {
  const bridge = await startBridge(ok, { AUTODOM_LISTING_BUDGET: "full" }, { clientInfo: { name: "Visual Studio Code", version: "1" } });
  try {
    await bridge.listTools();
    const report = await bridge.call("autodom_diagnostics", {});
    assert.equal(report.mcpClient.listing.listed, 138);
    assert.ok(report.mcpClient.warnings.some((w) => /128/.test(w)), report.mcpClient.warnings.join("|"));
  } finally {
    await bridge.stop();
  }
});

// ── the default: the lean list ──────────────────────────────────────────

const askLean = async (clientInfo, env = {}) => {
  const bridge = await startLeanBridge(ok, env, { clientInfo: { version: "1", ...clientInfo } });
  try {
    return { tools: await bridge.listTools() };
  } finally {
    await bridge.stop();
  }
};

test("by default every client gets the lean list: enough to drive a page, and what reaches the rest", async () => {
  for (const name of ["claude-code", "codex-mcp-client", "my-local-model", "cursor-vscode", "Visual Studio Code"]) {
    const { tools } = await askLean({ name });
    assert.deepEqual(tools.map((t) => t.name), CORE_ORDER.slice(0, LEAN_BUDGET), name);
  }
  const { tools } = await askLean({ name: "my-local-model" });
  const chars = sum(tools, ownSize);
  assert.ok(chars < 21400, `the lean list is ${chars} characters (the whole list is about 100k)`);
  assert.ok(sentSize(tools) < 24200, `the lean list as sent is ${sentSize(tools)} characters`);
  const { incognito, incognitoReason } = tools.find((t) => t.name === "navigate").inputSchema.properties;
  assert.match(incognito.description, /user named one or the task needs a logged-out state.*share logins/, "when to use it, and what is shared");
  assert.match(incognitoReason.description, /With incognito:true.*"user asked"/);
  for (const reach of ["use_tool", "run_code", "code_api"]) {
    assert.match(tools.find((t) => t.name === reach).description, /116 more tools are not listed: use_tool lists and calls them/, reach);
  }
});

test("AUTODOM_TOOLS=full lists everything; a number still sets the cut by hand", async () => {
  assert.equal((await askLean({ name: "codex-mcp-client" }, { AUTODOM_TOOLS: "full" })).tools.length, 138);
  assert.equal((await askLean({ name: "codex-mcp-client" }, { AUTODOM_LISTING_BUDGET: "40" })).tools.length, 40);
  assert.equal((await askLean({ name: "codex-mcp-client" }, { AUTODOM_LISTING_BUDGET: "full" })).tools.length, 138);
});
