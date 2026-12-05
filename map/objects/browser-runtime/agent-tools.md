---
type: object
cluster: browser-runtime
universe: live
status: verified
verified: 2026-12-05 @ cc7daaf
title: "Agent tool catalog"
description: "Curated subset of TOOL_HANDLERS offered to the in-extension chat AI, formatted per provider"
entity: ../../../extension/background/agent-tools.js
---

# Agent tool catalog

`AutoDOMAgent.TOOL_CATALOG` (`extension/background/agent-tools.js`): the tools the in-extension
chat agent (direct OpenAI / Anthropic / Ollama provider) may call, with JSON-Schema definitions.

## Why this shape

A chat model calling every tool would waste tokens and reach dangerous ones (eval, cookies,
recording, perf). So it gets a hand-picked subset, formatted for each provider's
function-calling API (`extension/background/agent-tools.js:1-23`).

## Shape

- `TOOL_CATALOG` (`:29`), 63 entries written in this file, plus media tools spliced in by
  `media-tools.js` (loaded first, `extension/background/service-worker.js:22-26`).
- Exports `formatToolsForOpenAI` / `Anthropic` / `Ollama`, `truncateToolResult`:
  `globalThis.AutoDOMAgent`, `:1265`.
- Execution: `executeAgentTool`, `extension/background/service-worker.js:1430` — rate limit,
  takeover check, ActionGate `requestDecision` (`:1472`), then the `TOOL_HANDLERS` entry.
- **Stale comment:** header `:15-17` says execution "bypasses the sensitive-action confirmation
  gate". Code at cc7daaf runs ActionGate on every call; code wins.

## Connected to

- **owned-by:** service worker.
- **joins:** [sw-tool-handlers](sw-tool-handlers.md); [action-gate](../permissions/action-gate.md);
  [chat-panel](chat-panel.md) (where the agent talks); `extension/background/providers.js`
  (provider clients, duplicated on the server).
- **looks-like-but-is-not:** [tool-registry](../tools/tool-registry.md) (MCP list for IDE
  agents).

## If you change this

- **Hits:** what the chat AI can do; provider formatters; token cost per turn.
- **Does not hit:** MCP clients.

## Surfaces

| Surface | Role |
|---|---|
| chat panel AI | calls |

## See

- Source: `extension/background/agent-tools.js:29`
