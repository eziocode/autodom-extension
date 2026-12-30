---
type: object
cluster: browser-runtime
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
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
  `media-tools.js` (loaded first, `extension/background/service-worker.js:27-31`).
- Exports `formatToolsForOpenAI` / `Anthropic` / `Ollama`, `truncateToolResult`:
  `globalThis.AutoDOMAgent`, `:1286`.
- Execution: `executeAgentTool`, `extension/background/service-worker.js:1729` — rate limit,
  takeover check, ActionGate `requestDecision` (`:1758`), then the `TOOL_HANDLERS` entry.
- The chat agent is gated like any caller: Ask before act runs on every call (header
  `extension/background/agent-tools.js:15-17`).
- `update_plan` is added by the loop (`_agentTools`, `extension/background/service-worker.js:2623`), not by the catalog, and
  not for a scheduled run. Only the user's yes approves a plan (`_requestPlanApproval`,
  `:2595`): no panel, no answer in 2 minutes, a card that fails to render or Stop end the
  run. Test `tests/sw-plan-approval.test.mjs`.
- Model tuning (effort low/default/high, temperature, max tokens, Ollama context): one block in
  `extension/background/providers.js` (`resolveTuning` `:274`, markers `provider-tuning`), copied
  in `server/provider-tuning.js`; `tests/provider-tuning.test.mjs` keeps the copies identical.
  Settings live under storage key `aiProviderTuning`, written by the popup and watched by the
  worker (`extension/background/service-worker.js:1125`). Claude is sent `output_config.effort`
  and never a temperature. A 400 that names a knob is retried once without it (`_postTuned`,
  `extension/background/providers.js:371`). The server reads `AUTODOM_PROVIDER_EFFORT`,
  `AUTODOM_PROVIDER_TEMPERATURE`, `AUTODOM_PROVIDER_MAX_TOKENS`, `AUTODOM_OLLAMA_NUM_CTX`.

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
