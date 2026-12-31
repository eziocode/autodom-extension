// Client profiles (server/client-profile.js): which client is asking, how much
// of the tool list it can take, and which tools survive a cut. Pure; the real
// server's tools/list for each client is checked in tests/client-compat.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CLIENT_PROFILES,
  CORE_ORDER,
  LEAN_BUDGET,
  MIN_BUDGET,
  checkListing,
  conversationIdFrom,
  describeListing,
  detectClient,
  estimateTokens,
  omittedNote,
  planListing,
  resolveBudget,
  schemaIssues,
} from "../server/client-profile.js";

const tool = (name) => ({ name, description: `${name} tool`, parameters: null });
// stand-in tools: filler registered before the real names, and more after them
const ALL = [...Array.from({ length: 100 }, (_, i) => tool(`zz_filler_${i}`)), ...CORE_ORDER.map(tool), ...Array.from({ length: 30 }, (_, i) => tool(`zz_tail_${i}`))];
const names = (plan) => plan.tools.map((t) => t.name);
// Most of this file is about the whole list and the per-client cut, which is
// what AUTODOM_TOOLS=full gives; the lean default has its own tests at the end.
const FULL = { AUTODOM_TOOLS: "full" };

test("clients are recognised by what they call themselves, in any case", () => {
  const id = (name, env = {}) => detectClient({ name, version: "1.2.3" }, env).id;
  assert.equal(id("cursor-vscode"), "cursor");
  assert.equal(id("Cursor"), "cursor");
  assert.equal(id("Visual Studio Code"), "copilot");
  assert.equal(id("vscode"), "copilot");
  assert.equal(id("Visual Studio Code - Insiders"), "copilot");
  // The 128-tool cut is VS Code's: Copilot hosted anywhere else is not cut by it.
  assert.equal(id("GitHub Copilot"), "unknown");
  assert.equal(id("github-copilot-cli"), "unknown");
  assert.equal(id("Visual Studio"), "unknown");
  assert.equal(id("copilot-intellij"), "jetbrains");
  assert.equal(id("windsurf-client"), "windsurf");
  assert.equal(id("claude-code"), "claude-code");
  assert.equal(id("Claude Code"), "claude-code");
  assert.equal(id("claude-ai"), "claude");
  assert.equal(id("codex-mcp-client"), "codex");
  assert.equal(id("gemini-cli-mcp-client"), "gemini");
  assert.equal(id("JetBrains AI Assistant"), "jetbrains");
  assert.equal(id("Cline"), "cline");
  assert.equal(id("Roo Code"), "cline");
  assert.equal(id("Zed"), "zed");
  assert.equal(id("opencode"), "opencode");
});

test("a name that contains another's is matched to the more specific client", () => {
  // Cursor identifies as cursor-vscode: it must not be taken for VS Code
  assert.equal(detectClient({ name: "cursor-vscode" }, {}).id, "cursor");
  assert.equal(detectClient({ name: "claude-code" }, {}).id, "claude-code");
});

test("an unknown or missing name is unknown, and has no cut of its own", () => {
  for (const info of [undefined, null, {}, { name: "" }, { name: "my-custom-agent" }, { name: 42 }]) {
    const c = detectClient(info, {});
    assert.equal(c.id, "unknown", JSON.stringify(info));
    assert.equal(c.known, false);
    assert.equal(c.budget, undefined);
    assert.equal(resolveBudget(c, 135, FULL).budget, null);
    assert.equal(resolveBudget(c, 135, {}).budget, LEAN_BUDGET, "only the lean default applies");
  }
  assert.equal(detectClient({ name: "x".repeat(500) }, {}).name.length, 80, "bounded");
});

test("AUTODOM_CLIENT says which client this is when it does not say so itself", () => {
  const c = detectClient({ name: "my-custom-agent", version: "9" }, { AUTODOM_CLIENT: "Cursor" });
  assert.equal(c.id, "cursor");
  assert.equal(c.source, "AUTODOM_CLIENT");
  assert.equal(c.name, "my-custom-agent");
  assert.equal(detectClient({ name: "codex" }, { AUTODOM_CLIENT: "not-a-client" }).id, "codex", "a value that names no client is ignored");
});

test("every profile has an id and a label, and only clients with a hard limit have a budget", () => {
  const seen = new Set();
  for (const p of CLIENT_PROFILES) {
    assert.ok(p.id && p.label && p.match instanceof RegExp, p.id);
    assert.ok(!seen.has(p.id), `duplicate ${p.id}`);
    seen.add(p.id);
    if (p.budget) {
      assert.ok(p.toolCap > p.budget, `${p.id}: the budget leaves room under the cap`);
      assert.ok(p.budget >= MIN_BUDGET, `${p.id}: the budget holds the tools nothing else can replace`);
    }
  }
  assert.deepEqual(CLIENT_PROFILES.filter((p) => p.budget).map((p) => p.id).sort(), ["copilot", "cursor", "windsurf"]);
});

test("the list is ordered with the tools an agent needs first, whatever the client", () => {
  const plan = planListing(detectClient({ name: "claude-code" }, {}), ALL, FULL);
  assert.equal(plan.tools.length, ALL.length, "nothing is cut for a client with no limit");
  assert.deepEqual(names(plan).slice(0, CORE_ORDER.length), CORE_ORDER);
  assert.equal(plan.budget, null);
  assert.deepEqual(plan.omitted, []);
});

test("the rest keep the order they were registered in", () => {
  const plan = planListing(detectClient({}, {}), ALL, FULL);
  const rest = names(plan).slice(CORE_ORDER.length);
  assert.deepEqual(rest, ALL.map((t) => t.name).filter((n) => !CORE_ORDER.includes(n)));
});

test("a tool that is not listed in CORE_ORDER is still listed", () => {
  const plan = planListing(detectClient({}, {}), [tool("brand_new_tool"), tool("click")], {});
  assert.deepEqual(names(plan), ["click", "brand_new_tool"]);
});

test("Cursor, Windsurf and VS Code Copilot get a list that fits what they take", () => {
  for (const [name, budget] of [["cursor-vscode", 30], ["windsurf", 60], ["Visual Studio Code", 80]]) {
    const client = detectClient({ name }, {});
    const plan = planListing(client, ALL, FULL);
    assert.equal(plan.tools.length, budget, name);
    assert.equal(plan.total, ALL.length);
    assert.equal(plan.omitted.length, ALL.length - budget);
    assert.ok(plan.tools.length < client.toolCap, `${name}: leaves room for other servers' tools`);
    assert.deepEqual(names(plan).slice(0, Math.min(budget, CORE_ORDER.length)), CORE_ORDER.slice(0, budget), `${name}: the front of the order`);
    assert.match(plan.reason, /takes at most/);
  }
});

test("a cut keeps what no script can stand in for, and the two tools that reach the rest", () => {
  const plan = planListing(detectClient({ name: "cursor" }, {}), ALL, FULL);
  const kept = new Set(names(plan));
  for (const must of ["navigate", "take_snapshot", "click", "type_text", "hover", "drag_and_drop", "press_key", "scroll", "finish_session", "confirm_action", "cancel_action", "run_code", "code_api"]) {
    assert.ok(kept.has(must), `${must} survives the smallest cut`);
  }
  // those are the first MIN_BUDGET: a budget cannot go below them
  for (const name of CORE_ORDER.slice(0, MIN_BUDGET)) assert.ok(kept.has(name), name);
});

test("a short list is not cut", () => {
  const plan = planListing(detectClient({ name: "cursor" }, {}), ALL.slice(0, 20), FULL);
  assert.equal(plan.tools.length, 20);
  assert.equal(plan.budget, null);
});

test("AUTODOM_LISTING_BUDGET sets the cut by hand, for any client", () => {
  const unknown = detectClient({ name: "local-model-chat" }, {});
  assert.equal(planListing(unknown, ALL, { AUTODOM_LISTING_BUDGET: "30" }).tools.length, 30);
  const cursor = detectClient({ name: "cursor" }, {});
  assert.equal(planListing(cursor, ALL, { AUTODOM_LISTING_BUDGET: "full" }).tools.length, ALL.length, "full lifts a client's cut");
  assert.equal(planListing(cursor, ALL, { AUTODOM_LISTING_BUDGET: "off" }).tools.length, ALL.length);
  assert.equal(planListing(cursor, ALL, { AUTODOM_LISTING_BUDGET: "50" }).tools.length, 50, "a number wins over the client's own");
  assert.equal(planListing(unknown, ALL, { AUTODOM_LISTING_BUDGET: " 40 " }).tools.length, 40);
  assert.equal(planListing(unknown, ALL, { AUTODOM_LISTING_BUDGET: "999" }).tools.length, ALL.length, "more than there are is all of them");
});

test("a budget too small to hold the essentials, or not a number, is a typo and is ignored", () => {
  const unknown = detectClient({}, {});
  for (const bad of ["3", "-1", "lots", "12.5x"]) {
    assert.equal(planListing(unknown, ALL, { ...FULL, AUTODOM_LISTING_BUDGET: bad }).tools.length, ALL.length, bad);
  }
  // …and a typo does not lift the cut a client already has
  assert.equal(planListing(detectClient({ name: "cursor" }, {}), ALL, { ...FULL, AUTODOM_LISTING_BUDGET: "lots" }).tools.length, 30);
});

test("AUTODOM_CLIENT_PROFILE=off turns the automatic cut off and keeps the order", () => {
  const plan = planListing(detectClient({ name: "cursor" }, {}), ALL, { AUTODOM_CLIENT_PROFILE: "off" });
  assert.equal(plan.tools.length, ALL.length);
  assert.deepEqual(names(plan).slice(0, 5), CORE_ORDER.slice(0, 5));
});

test("what is not listed is told on run_code and code_api, which reach it", () => {
  const plan = planListing(detectClient({ name: "cursor" }, {}), ALL, FULL);
  const note = omittedNote(plan);
  assert.ok(note.includes(` ${ALL.length - 30} more tools are not listed`), note);
  assert.match(note, /code_api/);
  assert.match(note, /run_code/);
  assert.equal(omittedNote(planListing(detectClient({}, {}), ALL, FULL)), "");
});

test("cutting never changes what can be called, only the front of the list", () => {
  const before = ALL.map((t) => t.name).sort();
  planListing(detectClient({ name: "cursor" }, {}), ALL, FULL);
  assert.deepEqual(ALL.map((t) => t.name).sort(), before, "the registered tools are not touched");
});

test("checkListing: a list past a client's limit, a list too big for a small model, a long name", () => {
  const client = detectClient({ name: "cursor" }, {});
  const big = Array.from({ length: 50 }, (_, i) => ({ name: `tool_${i}`, description: "d".repeat(2000), inputSchema: { type: "object", properties: {} } }));
  const w = checkListing(client, { total: 50 }, big);
  assert.ok(w.some((m) => /take[s]? at most 40/.test(m) && /AUTODOM_LISTING_BUDGET/.test(m)), w.join("|"));
  assert.ok(w.some((m) => /tokens/.test(m)), w.join("|"));
  const longName = checkListing(detectClient({}, {}), { total: 1 }, [{ name: "x".repeat(60), description: "", inputSchema: {} }]);
  assert.ok(longName.some((m) => /60 characters/.test(m)));
  assert.deepEqual(checkListing(detectClient({ name: "claude-code" }, {}), { total: 1 }, [{ name: "click", description: "c", inputSchema: { type: "object", properties: {} } }]), []);
});

test("checkListing: a client with a narrow schema subset is told what will not go through", () => {
  const gemini = detectClient({ name: "gemini-cli-mcp-client" }, {});
  const payload = [{ name: "t", description: "", inputSchema: { type: "object", properties: { a: { type: "object", propertyNames: { type: "string" } }, b: { type: "number", exclusiveMinimum: 0 } } } }];
  const w = checkListing(gemini, { total: 1 }, payload);
  assert.ok(w.some((m) => /propertyNames×1/.test(m) && /exclusiveMinimum×1/.test(m)), w.join("|"));
  assert.deepEqual(checkListing(detectClient({ name: "codex" }, {}), { total: 1 }, payload), [], "only clients that need it are checked");
});

test("schemaIssues finds the keywords, not a property that happens to be called that", () => {
  assert.deepEqual(schemaIssues({ type: "object", properties: { not: { type: "string" }, const: { type: "string" } } }), {});
  assert.deepEqual(schemaIssues({ type: "object", properties: { a: { allOf: [{ type: "string" }] } } }), { allOf: 1 });
});

test("describeListing is what autodom_diagnostics shows", () => {
  const client = detectClient({ name: "cursor-vscode", version: "1.0" }, {});
  const plan = planListing(client, ALL, FULL);
  const d = describeListing(client, plan, plan.tools.map((t) => ({ name: t.name, description: "x", inputSchema: {} })), ["w"]);
  assert.equal(d.client.id, "cursor");
  assert.equal(d.client.name, "cursor-vscode");
  assert.equal(d.client.version, "1.0");
  assert.equal(d.listing.listed, 30);
  assert.equal(d.listing.total, ALL.length);
  assert.equal(d.listing.budget, 30);
  assert.deepEqual(d.warnings, ["w"]);
  assert.ok(estimateTokens(3600) === 1000);
});

test("CORE_ORDER has no duplicates and no blanks", () => {
  assert.equal(new Set(CORE_ORDER).size, CORE_ORDER.length);
  assert.ok(CORE_ORDER.every((n) => /^[a-z][a-z0-9_]*$/.test(n)));
});

// ── the lean default ────────────────────────────────────────────────────

test("by default every client is shown the lean list, and told what reaches the rest", () => {
  for (const name of ["claude-code", "codex-mcp-client", "cursor", "Visual Studio Code", "my-local-model", ""]) {
    const plan = planListing(detectClient({ name }, {}), ALL, {});
    assert.deepEqual(names(plan), CORE_ORDER.slice(0, LEAN_BUDGET), name);
    assert.equal(plan.omitted.length, ALL.length - LEAN_BUDGET);
    assert.match(plan.reason, /AUTODOM_TOOLS=full/);
    assert.match(omittedNote(plan), /use_tool lists and calls them/);
  }
  assert.equal(CORE_ORDER[LEAN_BUDGET - 1], "use_tool", "the lean list ends with the tool that reaches the others");
  for (const must of ["navigate", "take_snapshot", "click", "type_text", "confirm_action", "cancel_action", "handle_dialog", "finish_session", "run_code", "code_api"]) {
    assert.ok(CORE_ORDER.indexOf(must) < LEAN_BUDGET, must);
  }
});

test("AUTODOM_TOOLS=full, a hand-set budget and AUTODOM_CLIENT_PROFILE=off each lift the lean cut", () => {
  const c = detectClient({ name: "codex-mcp-client" }, {});
  assert.equal(planListing(c, ALL, { AUTODOM_TOOLS: "full" }).tools.length, ALL.length);
  assert.equal(planListing(c, ALL, { AUTODOM_TOOLS: "ALL" }).tools.length, ALL.length);
  assert.equal(planListing(c, ALL, { AUTODOM_TOOLS: "lean" }).tools.length, LEAN_BUDGET);
  assert.equal(planListing(c, ALL, { AUTODOM_TOOLS: "typo" }).tools.length, LEAN_BUDGET, "anything else is lean");
  assert.equal(planListing(c, ALL, { AUTODOM_LISTING_BUDGET: "40" }).tools.length, 40);
  assert.equal(planListing(c, ALL, { AUTODOM_LISTING_BUDGET: "full" }).tools.length, ALL.length);
  assert.equal(planListing(c, ALL, { AUTODOM_CLIENT_PROFILE: "off" }).tools.length, ALL.length);
  assert.equal(planListing(c, ALL.slice(0, 10), {}).budget, null, "a list already shorter than lean is not cut");
});

test("a conversation id is read from the _meta keys that carry one, and nothing else", () => {
  assert.equal(conversationIdFrom({ "claudecode/sessionId": "a1b2-c3" }), "a1b2-c3");
  assert.equal(conversationIdFrom({ "anthropic/conversationUuid": "c0ffee00-0000-4000-8000-000000000000" }), "c0ffee00-0000-4000-8000-000000000000");
  assert.equal(conversationIdFrom({ progressToken: 7, "claudecode/toolUseId": "toolu_1" }), null);
  assert.equal(conversationIdFrom({ "claudecode/sessionId": "x".repeat(300) }), null); // /^[A-Za-z0-9_-]{1,128}$/
  assert.equal(conversationIdFrom({ "claudecode/sessionId": "two words" }), null);
  assert.equal(conversationIdFrom({ "claudecode/sessionId": 12345 }), null);
  assert.equal(conversationIdFrom(undefined), null);
});
