---
type: object
cluster: tools
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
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
lists (Cursor ~40, Copilot 128, Windsurf 100), and every model pays for the list in tokens, so `tools/list` is
lean by default and planned per client when the whole list is asked for.

## Shape

- `toolDefinitions` + shim `server.addTool`: `server/index.js:8947-8958`; 135 `server.addTool(`
  sites.
- `createAutoDomMcpServer`: per tool `registerTool` with lenient input schema; handler runs in
  `mcpRequestContext`, resumes approvals, calls `execute`, then `finalizeResult` (ATK) and
  `normalizeMcpToolResult`: `server/index.js:9228-9279`.
- `tools/list` overridden to `toolListFor(clientInfo)` after registration: `:9325-9327`.
- Listing: `listingFor` / `toolListFor` (`:9187-9221`); `_listedToolDefinitions` hides Playwright
  aliases unless `AUTODOM_PLAYWRIGHT_COMPAT=1` and applies `AUTODOM_CODE_MODE` (`:9111-9119`).
- Listing plan: `server/client-profile.js` — `CORE_ORDER` (`:37`), `LEAN_BUDGET` (`:101`),
  `resolveBudget` (`:159`), `CLIENT_PROFILES` (`:120`), `detectClient` (`:145`), `planListing`
  (`:182`). Default is the lean list: the first `LEAN_BUDGET` (22) names of `CORE_ORDER`, for
  every client. `AUTODOM_TOOLS=full` lists everything, cut per client as before. Env, in order of
  precedence: `AUTODOM_LISTING_BUDGET`, `AUTODOM_CLIENT_PROFILE=off`, `AUTODOM_TOOLS`,
  the client's own budget; `AUTODOM_CLIENT` names the client.
- `use_tool` (`server/index.js:10724`): lists, describes and calls any tool the list leaves out,
  through that tool's own `execute` in the same request context, so holds and audit name the
  inner tool. `normalizeMcpToolResult` sets `isError` on a failed result, and on a
  step back or forward that is not known to have worked (`server/unknown-navigation.js`).
- Server instructions text sent at `initialize`: `_serverInstructions`, `server/index.js:9121`.
- Agent guide: topics in `server/guide.js`, served as resources `autodom://guide[/<topic>]`
  (`server/index.js:9282`), the `autodom_task` prompt (`:9291`) and `code_api {guide}` (`:10678`).
  `skills/autodom/SKILL.md` is generated from it by `scripts/build-skill.mjs`;
  `tests/guide.test.mjs` fails when the file is stale or a topic names a tool that does not exist.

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
  2. `TOOL_TIERS` entry (`server/index.js:1280`) → defaults to `write`; CI test "every registered
     tool has an explicit safety tier" fails (`tests/tool-contract.test.mjs:56`).
  3. ActionGate set `SAFE_READ` / `DEBUG_READ` / `DESTRUCTIVE`
     (`extension/background/action-gate.js:46` onward) → defaults to `mutating`, so users get
     asked before a read.
  4. `TOOL_HANDLERS` entry if it calls the extension (`extension/background/service-worker.js:7110`)
     → every call returns `Unknown tool: <name>` (`extension/background/service-worker.js:7707`).
  5. `CORE_ORDER` (`server/client-profile.js:37`), optional → listed last under
     `AUTODOM_TOOLS=full` and cut from capped clients' lists (Cursor ~40). A tool is in the
     default (lean) list only if it sits in the first `LEAN_BUDGET` names; everything else is
     reached through `use_tool`, which needs no registration. a name there that is not a real tool fails `tests/client-compat.test.mjs`.
  6. `CODE_MODE_EXCLUDED` (`server/codemode/index.js:44`) if it is a meta tool → callable from
     `run_code` scripts.
  7. Agent catalog (`extension/background/agent-tools.js:29`), optional → chat AI cannot use it.
  8. `AREAS` (`server/codemode/result-types.js:122`) unless the tool is in `CODE_MODE_EXCLUDED` →
     it lands in "other" and `server/test/test-codemode-e2e.cjs` fails (not part of
     `node --test tests/*.test.mjs`).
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

- Source: `server/index.js:9228`
