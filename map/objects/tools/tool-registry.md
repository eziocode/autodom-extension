---
type: object
cluster: tools
universe: live
status: verified
verified: 2026-12-05 @ 97d8275
title: "Tool registry"
description: "toolDefinitions (server.addTool) registered on the MCP SDK; tools/list cut per client"
entity: ../../../server/index.js
---

# Tool registry

Every MCP tool AutoDOM offers: `toolDefinitions`, filled by `server.addTool({name, description,
parameters, execute})` in `server/index.js`, then registered on the SDK `McpServer` in
`createAutoDomMcpServer`.

## Why this shape

Tools are declared once as plain objects (zod `parameters` + `execute`) so the same list feeds
the MCP server, Code Mode's `autodom.*` API and per-client listing. `server` is a tiny shim, not
the SDK, so building an SDK server per HTTP request stays side-effect-free. Clients cap tool
lists (Cursor ~40, Copilot 128, Windsurf 100), so `tools/list` is planned per client with the
most-used tools first.

## Shape

- `toolDefinitions` + shim `server.addTool`: `server/index.js:8275-8286`; 133 `server.addTool(`
  sites at 97d8275.
- `createAutoDomMcpServer`: per tool `registerTool` with lenient input schema; handler runs in
  `mcpRequestContext`, resumes approvals, calls `execute`, then `finalizeResult` (ATK) and
  `normalizeMcpToolResult`: `server/index.js:8530-8581`.
- `tools/list` overridden to `toolListFor(clientInfo)` after registration: `:8608-8610`.
- Listing: `listingFor` / `toolListFor` (`:8467-8501`); `_listedToolDefinitions` hides Playwright
  aliases unless `AUTODOM_PLAYWRIGHT_COMPAT=1` and applies `AUTODOM_CODE_MODE` (`:8423-8431`).
- Per-client plan: `server/client-profile.js` — `CORE_ORDER` (`:32`), `CLIENT_PROFILES` (`:102`),
  `detectClient` (`:127`), `planListing` (`:161`); env `AUTODOM_LISTING_BUDGET`,
  `AUTODOM_CLIENT_PROFILE=off`, `AUTODOM_CLIENT`.
- Server instructions text sent at `initialize`: `_serverInstructions`, `server/index.js:8433`.

## Connected to

- **owns:** tool names, schemas, `execute` functions.
- **owned-by:** the bridge process ([bridge-roles](../bridge/bridge-roles.md)).
- **joins:** [tool-args](tool-args.md) (preprocess); [atk-recall](atk-recall.md) (result
  shaping); [code-mode](code-mode.md) (same definitions as `autodom.*`);
  [server-tiers](../permissions/server-tiers.md); most `execute`s call `callExtensionTool` →
  [sw-tool-handlers](../browser-runtime/sw-tool-handlers.md).
- **looks-like-but-is-not:** [agent-tools](../browser-runtime/agent-tools.md) (the in-extension
  chat agent's catalog, a separate list).

## If you change this

- **Hits — adding a tool, the checklist (forget one → what happens):**
  1. `server.addTool({...})` in `server/index.js` → not offered at all.
  2. `TOOL_TIERS` entry (`server/index.js:1009`) → defaults to `write`; CI test "every registered
     tool has an explicit safety tier" fails (`tests/tool-contract.test.mjs:56`).
  3. ActionGate set `SAFE_READ` / `DEBUG_READ` / `DESTRUCTIVE`
     (`extension/background/action-gate.js:46` onward) → defaults to `mutating`, so users get
     asked before a read.
  4. `TOOL_HANDLERS` entry if it calls the extension (`extension/background/service-worker.js:6750`)
     → every call returns `Unknown tool: <name>` (`extension/background/service-worker.js:7342`).
  5. `CORE_ORDER` (`server/client-profile.js:32`), optional → cut from capped clients' lists
     (Cursor ~40); a name there that is not a real tool fails `tests/client-compat.test.mjs`.
  6. `CODE_MODE_EXCLUDED` (`server/codemode/index.js:43`) if it is a meta tool → callable from
     `run_code` scripts.
  7. Agent catalog (`extension/background/agent-tools.js:29`), optional → chat AI cannot use it.
- **Hits — renaming a tool:** saved Code Mode scripts (`autodom.<tool>`) and `CORE_ORDER`;
  workflows store their own step actions, not tool names (no `step.tool` in `workflow-engine.js`).
- **Does not hit:** extension storage; bridge election.
- **Outside the tree:** IDE MCP configs name the server entry; clients and saved Code Mode scripts call tools by name. See [effects](../../effects/CONTEXT.md).

## Surfaces

| Surface | Role |
|---|---|
| MCP clients | list and call |
| Code Mode | calls through `autodom.*` |
| `autodom_diagnostics` | reports listing plan per client |

## See

- Source: `server/index.js:8530`
