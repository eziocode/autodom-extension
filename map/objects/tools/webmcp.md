---
type: object
cluster: tools
universe: live
status: verified
verified: 2026-12-05 @ 97d8275
title: "WebMCP passthrough"
description: "Lists and calls tools a page registered via document.modelContext"
entity: ../../../server/index.js
---

# WebMCP passthrough

MCP tools `webmcp_list_tools` and `webmcp_call_tool`: reach tools a web page registers with
`document.modelContext.registerTool`, run in the page's MAIN world.

## Why this shape

Calling a site's own tool beats driving its UI. The page's code runs it, so the call is treated
as destructive and goes through the normal gates. Listing has a timeout so a page whose
`getTools()` never settles cannot hold the tab lane.

## Shape

- Server tools: `server/index.js:12065`, `:12072`; both forward via `callExtensionTool`.
- SW handlers: `toolWebMcpListTools` (5 s timeout, `extension/background/service-worker.js:9170`),
  `toolWebMcpCallTool` (`:9188`); page functions `_pageWebMcpList` (`:9114`),
  `_pageWebMcpCall` (`:9138`); registered at `:6858`.
- Off when feature flag `webmcp === false` (`WEBMCP_DISABLED_RESULT`, `:9167`).
- Tiers: `webmcp_call_tool` destructive on server (`server/index.js:1181`) and in ActionGate
  (`extension/background/action-gate.js:161`); `webmcp_list_tools` read on server
  (`server/index.js:1087`) and `SAFE_READ` in ActionGate (`extension/background/action-gate.js:96`).

## Connected to

- **owned-by:** [tool-registry](tool-registry.md), [sw-tool-handlers](../browser-runtime/sw-tool-handlers.md).
- **joins:** [feature-flags](../storage/feature-flags.md); [action-gate](../permissions/action-gate.md).
- **looks-like-but-is-not:** AutoDOM's own MCP tools (the page's tools are untrusted page code).

## If you change this

- **Hits:** both tier entries; untrusted page code runs on call; `tests/webmcp-snapshot.test.mjs`.
- **Does not hit:** other tools.

## Surfaces

| Surface | Role |
|---|---|
| MCP clients | list, call |
| web pages | provide tools |

## See

- Source: `extension/background/service-worker.js:9188`
