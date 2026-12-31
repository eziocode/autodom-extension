// What each MCP client can take, and what to show it.
//
// A model is not visible over MCP: a server sees the client (clientInfo.name
// from `initialize`) and nothing of the model behind it, so what can be adapted
// is the client's limits and the tool list, not the model's habits. Habits
// (null for an unused field, "80" for 80, other tools' parameter names) are
// handled for every client alike by tool-args.js.
//
// What a client does with a long tool list differs, and it decides whether an
// agent can use a tool at all:
//
//   Cursor     sends the first 40 tools across all its servers to the agent
//              and drops the rest (forum-reported, not in its docs).
//   VS Code    GitHub Copilot's agent fails a request that has more than 128
//              tools enabled (documented), and AutoDOM alone lists 135.
//   Windsurf   caps tools at 100 across servers.
//
// And every model pays for the list in tokens before it does anything: the
// whole list is about 33k tokens, which a small local model cannot spare and a
// large one should not have to.
//
// So by default every client gets the lean list: the first LEAN_BUDGET tools
// of CORE_ORDER, enough to drive a page. Nothing is taken away: use_tool
// lists and calls every other tool, and run_code / code_api reach them from a
// script. AUTODOM_TOOLS=full lists everything again; a client with a hard
// limit is then cut to its own budget, as before.
//
// AUTODOM_LISTING_BUDGET=<n>|full sets the cut by hand and wins over
// everything; AUTODOM_CLIENT_PROFILE=off turns every automatic cut off;
// AUTODOM_CLIENT=<id> says which client this is when it does not say so itself.

/**
 * Tools an agent reaches for first, most important first. Whatever a client
 * keeps of a long list, the front of this is it. Every name must be a real
 * tool: tests/client-compat.test.mjs fails on one that is not.
 */
export const CORE_ORDER = [
  "navigate",
  "take_snapshot",
  "click",
  "type_text",
  "fill_form",
  "press_key",
  "scroll",
  "hover",
  "select_option",
  "wait_for_element",
  "wait_for_text",
  "take_screenshot",
  "extract_text",
  "list_tabs",
  "switch_tab",
  "finish_session",
  // A held action cannot be answered without these, and no script can.
  "confirm_action",
  "cancel_action",
  // A native dialog blocks every other tool until it is answered.
  "handle_dialog",
  "run_code",
  "code_api",
  // Reaches every tool that is not listed, for a model that does not write scripts.
  "use_tool",
  // ── the lean list ends here (LEAN_BUDGET) ──
  "drag_and_drop",
  "get_page_info",
  "open_new_tab",
  "close_tab",
  "upload_file",
  "get_console_logs",
  "get_network_requests",
  "step_trail",
  "evaluate_script",
  "recall",
  "get_dom_state",
  "click_by_index",
  "type_by_index",
  "query_elements",
  "double_click",
  "right_click",
  "click_at_coordinates",
  "get_bounding_box",
  "get_dom_details",
  "wait_for_navigation",
  "wait_for_network_idle",
  "check_element_state",
  "get_html",
  "execute_code",
  "iframe_interact",
  "list_iframes",
  "shadow_interact",
  "pin_tab",
  "key_down",
  "key_up",
  "script_save",
  "script_list",
  "script_get",
  "script_delete",
];

/** The default list: the front of CORE_ORDER up to and including use_tool. */
export const LEAN_BUDGET = 22;

/** A cut never goes below this: the tools above it that nothing else can stand in for. */
export const MIN_BUDGET = LEAN_BUDGET;

/** "lean" (default) or "full": AUTODOM_TOOLS. */
export function toolsMode(env = process.env) {
  const raw = String(env.AUTODOM_TOOLS ?? "").trim().toLowerCase();
  return ["full", "all"].includes(raw) ? "full" : "lean";
}

/**
 * Known clients, matched against clientInfo.name case-insensitively. First
 * match wins, so a name that contains another's (cursor-vscode) comes first.
 * `toolCap` is the most tools the client takes in all; `budget` is how many of
 * AutoDOM's to offer so that its own tools, other servers' and the client's
 * built-ins fit. `strictSchema` marks a client that runs tool schemas through a
 * narrow function-calling schema.
 */
export const CLIENT_PROFILES = [
  { id: "cursor", label: "Cursor", match: /cursor/i, toolCap: 40, budget: 30 },
  { id: "windsurf", label: "Windsurf", match: /windsurf|codeium/i, toolCap: 100, budget: 60 },
  // The 128-tool limit is VS Code's, so only VS Code is matched (it sends
  // "Visual Studio Code"): Copilot in JetBrains, Visual Studio, Xcode or the
  // CLI has other limits, and a bare "copilot" says nothing about the host.
  { id: "copilot", label: "GitHub Copilot (VS Code)", match: /visual studio code|\bvs ?code\b/i, toolCap: 128, budget: 80 },
  { id: "claude-code", label: "Claude Code", match: /claude[-_ ]?code/i },
  { id: "claude", label: "Claude", match: /claude/i },
  { id: "codex", label: "Codex", match: /codex/i },
  { id: "gemini", label: "Gemini CLI", match: /gemini/i, strictSchema: true },
  { id: "jetbrains", label: "JetBrains AI Assistant", match: /jetbrains|intellij|pycharm|webstorm|goland|rider|clion|phpstorm|rubymine|android studio|\bidea\b/i },
  { id: "cline", label: "Cline / Roo", match: /\bcline\b|\broo\b|roo[-_ ]?code/i },
  { id: "zed", label: "Zed", match: /\bzed\b/i },
  { id: "continue", label: "Continue", match: /\bcontinue\b/i },
  { id: "goose", label: "Goose", match: /\bgoose\b/i },
  { id: "opencode", label: "opencode", match: /opencode/i },
];

const UNKNOWN = { id: "unknown", label: "an unrecognised client" };

/**
 * @param {{ name?: string, version?: string } | undefined} clientInfo from `initialize`
 * @param {NodeJS.ProcessEnv} env
 */
export function detectClient(clientInfo, env = process.env) {
  const name = typeof clientInfo?.name === "string" ? clientInfo.name.trim().slice(0, 80) : "";
  const version = typeof clientInfo?.version === "string" ? clientInfo.version.trim().slice(0, 40) : "";
  const forced = String(env.AUTODOM_CLIENT ?? "").trim().toLowerCase();
  if (forced) {
    const hit = CLIENT_PROFILES.find((p) => p.id === forced);
    if (hit) return { ...hit, match: undefined, name, version, known: true, source: "AUTODOM_CLIENT" };
  }
  const hit = name ? CLIENT_PROFILES.find((p) => p.match.test(name)) : null;
  if (hit) return { ...hit, match: undefined, name, version, known: true, source: "clientInfo" };
  return { ...UNKNOWN, name, version, known: false, source: name ? "clientInfo" : "none" };
}

// `_meta` keys on tools/call that name the conversation a call comes from.
const CONVERSATION_ID_KEYS = ["claudecode/sessionId", "anthropic/conversationUuid"];

/** The conversation id a client put in `_meta`, or null. */
export function conversationIdFrom(meta) {
  for (const key of CONVERSATION_ID_KEYS) {
    const id = meta?.[key];
    if (typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id)) return id;
  }
  return null;
}

/** How many tools to offer: a number, or null for all of them. */
export function resolveBudget(client, total, env = process.env) {
  const raw = String(env.AUTODOM_LISTING_BUDGET ?? "").trim().toLowerCase();
  if (raw) {
    if (["full", "all", "off", "0", "none", "false", "no"].includes(raw)) return { budget: null, reason: "AUTODOM_LISTING_BUDGET" };
    const n = Number.parseInt(raw, 10);
    // A value too small to hold the tools nothing else can replace, or not a number, is a typo: ignore it.
    if (Number.isInteger(n) && n >= MIN_BUDGET) return total > n ? { budget: n, reason: "AUTODOM_LISTING_BUDGET" } : { budget: null, reason: "AUTODOM_LISTING_BUDGET" };
  }
  if (String(env.AUTODOM_CLIENT_PROFILE ?? "").trim().toLowerCase() === "off") return { budget: null, reason: "AUTODOM_CLIENT_PROFILE=off" };
  if (toolsMode(env) === "lean") {
    return total > LEAN_BUDGET ? { budget: LEAN_BUDGET, reason: "lean list (AUTODOM_TOOLS=full lists every tool)" } : { budget: null, reason: null };
  }
  if (client?.budget && total > client.budget) return { budget: client.budget, reason: `${client.label} takes at most ${client.toolCap} tools` };
  return { budget: null, reason: null };
}

/**
 * The tools to list, in order: CORE_ORDER first, the rest as registered, then
 * cut to the budget. Never changes what can be called, only what is listed.
 *
 * @param {{ name: string }[]} tools the tools tools/list would show
 * @returns {{ tools: object[], total: number, omitted: string[], budget: number | null, reason: string | null }}
 */
export function planListing(client, tools, env = process.env) {
  const rank = new Map(CORE_ORDER.map((name, i) => [name, i]));
  const indexed = tools.map((tool, i) => ({ tool, i }));
  indexed.sort((a, b) => {
    const ra = rank.has(a.tool.name) ? rank.get(a.tool.name) : Infinity;
    const rb = rank.has(b.tool.name) ? rank.get(b.tool.name) : Infinity;
    return ra - rb || a.i - b.i;
  });
  const ordered = indexed.map((x) => x.tool);
  const { budget, reason } = resolveBudget(client, ordered.length, env);
  if (!budget) return { tools: ordered, total: ordered.length, omitted: [], budget: null, reason };
  return {
    tools: ordered.slice(0, budget),
    total: ordered.length,
    omitted: ordered.slice(budget).map((t) => t.name),
    budget,
    reason,
  };
}

/** What the model is told on the two tools that reach what was not listed. */
export function omittedNote(plan) {
  if (!plan?.omitted?.length) return "";
  return ` ${plan.omitted.length} more tools are not listed: use_tool lists and calls them, code_api returns every tool, run_code calls any as autodom.<tool>(...).`;
}

// ── checks ──────────────────────────────────────────────────────────────

// What a function-calling schema subset commonly rejects or drops.
const STRICT_UNSUPPORTED = ["$ref", "$defs", "propertyNames", "patternProperties", "exclusiveMinimum", "exclusiveMaximum", "not", "allOf", "oneOf", "const", "prefixItems", "if"];

/** Schema constructs a narrow function-calling schema handles badly, counted. */
export function schemaIssues(schema, found = {}, depth = 0) {
  if (Array.isArray(schema)) {
    schema.forEach((s) => schemaIssues(s, found, depth + 1));
    return found;
  }
  if (!schema || typeof schema !== "object" || depth > 12) return found;
  for (const [key, value] of Object.entries(schema)) {
    if (key === "properties" && value && typeof value === "object") {
      for (const prop of Object.values(value)) schemaIssues(prop, found, depth + 1);
      continue;
    }
    if (STRICT_UNSUPPORTED.includes(key)) found[key] = (found[key] || 0) + 1;
    if (key === "anyOf") found.anyOf = (found.anyOf || 0) + 1;
    schemaIssues(value, found, depth + 1);
  }
  return found;
}

export const estimateTokens = (chars) => Math.round(chars / 3.6);

/**
 * Warnings about a listing for a client: the things that make an agent miss a
 * tool or a model run out of room. `payload` is the tools/list `tools` array.
 */
export function checkListing(client, plan, payload) {
  const warnings = [];
  const listed = payload.length;
  if (client.toolCap && listed > client.toolCap) {
    warnings.push(`${listed} tools are listed and ${client.label} takes at most ${client.toolCap} in all: some will not reach the agent. Set AUTODOM_LISTING_BUDGET=${client.budget || 30}.`);
  }
  const tokens = estimateTokens(JSON.stringify(payload).length);
  if (tokens > 20000) {
    warnings.push(`the tool list is about ${tokens} tokens; a model with a small context needs the default lean list (unset AUTODOM_TOOLS) or AUTODOM_CODE_MODE=only.`);
  }
  const longest = payload.reduce((m, t) => Math.max(m, t.name.length), 0);
  if (longest > 48) warnings.push(`a tool name is ${longest} characters; clients that prefix server names reject names over 64.`);
  if (client.strictSchema) {
    const issues = {};
    for (const t of payload) schemaIssues(t.inputSchema, issues);
    const listedIssues = Object.entries(issues).filter(([k]) => k !== "anyOf");
    if (listedIssues.length) warnings.push(`${client.label} runs schemas through a narrow subset; found ${listedIssues.map(([k, n]) => `${k}×${n}`).join(", ")}.`);
  }
  return warnings;
}

/** The client and listing as `autodom_diagnostics` shows them. */
export function describeListing(client, plan, payload, warnings) {
  return {
    client: { id: client.id, label: client.label, name: client.name || null, version: client.version || null, known: client.known, source: client.source },
    listing: {
      listed: payload.length,
      total: plan.total,
      budget: plan.budget,
      reason: plan.reason,
      approxTokens: estimateTokens(JSON.stringify(payload).length),
    },
    warnings,
  };
}
