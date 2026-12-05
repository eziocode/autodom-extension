---
type: process
status: verified
verified: 2026-12-05 @ 97d8275
description: "MCP client → worker → broker → extension SW → handler → page, and back"
consumes: [../objects/tools/tool-registry.md, ../objects/tools/tool-args.md, ../objects/permissions/server-tiers.md, ../objects/permissions/action-gate.md, ../objects/bridge/tool-lanes.md, ../objects/browser-runtime/sw-tool-handlers.md]
produces: [../objects/storage/audit-log.md, ../objects/storage/step-trail.md, ../objects/tools/atk-recall.md]
---

# tool-call

How one MCP tool call reaches a page and comes back.

## Input → Movement → Output

An MCP client calls a tool on its stdio worker. The call is validated, gated on the server,
relayed to whichever process owns the WebSocket, gated again in the extension, run by a
`TOOL_HANDLERS` entry, and answered with `TOOL_RESULT`. The result is held, audited and compacted
before the client sees it.

## Why this shape

Two gates on two sides: the server holds operator policy (tiers, domains, confirm mode), the
extension holds user and admin policy (approval rules, admin blocklist, takeover). Broker mode
adds one relay hop so no client owns the port.

## Steps

1. SDK handler: preprocess args, resume approvals, call `execute`
   (`server/index.js:8560-8576`).
2. `execute` → `callExtensionTool(tool, params)` (`server/index.js:4930`); tier, domain guard,
   confirm mode (`:5215-5272`).
3. Worker (proxy role): sends `INTERNAL_PROXY_CALL` to the broker (`server/index.js:5150`).
   Owner of the port sends `TOOL_CALL` directly (`:5305`).
4. Broker: `_handleInternalProxyCall` (`:3839`) → per-client lane `_scheduleOnLane` (`:3840`) →
   same tier/domain checks (`:3873-3902`) → `TOOL_CALL` to the extension with a fresh id (`:3950`).
5. Extension: `_onWsConn_TOOL_CALL` (`extension/background/service-worker.js:4438`) →
   `_runBridgeToolCall` (`:4478`, per-tab lanes) → `_runBridgeTool` (`:4572`) →
   `handleToolCallWithRecording` (`:13270`, `_bridgePolicyCheck`) → `handleToolCall` (`:7270`,
   rate limit) → `TOOL_HANDLERS.get(tool)` (`:7341`) → `executeInTab` (`:8297`).
6. Extension replies `TOOL_RESULT` (`extension/background/service-worker.js:4543`).
7. Broker: `_handleToolResult` (`server/index.js:4017`) resolves the pending call; for a proxied
   call `sendResult` forwards `TOOL_RESULT` to the worker (`:3854`).
8. Worker: `wrappedResolve` turns `approvalRequired` into a hold and audits
   (`server/index.js:4977-4988`); SDK wrapper applies `finalizeResult` (ATK) (`:8577`).

## If you change this

- **Hits:** any frame field (`clientId`, `isolation`, `captureUndo`, `confirmed`) must be added on
  worker, broker relay and SW; timeout handling on both sides (`PROXY_RELAY_GRACE_MS`);
  `server/test/e2e.cjs`, `test-concurrency.cjs`, `test-tool-cancel.cjs`, `tests/sw-tool-lanes.test.mjs`.
- **Does not hit:** chat-agent calls (they enter at `executeAgentTool`, not over the bridge).

## Surfaces

| Surface | Role |
|---|---|
| MCP clients | start it |
| user | may be asked (elicitation, chat panel) |

## See

- Objects: [tool-registry](../objects/tools/tool-registry.md), [sw-tool-handlers](../objects/browser-runtime/sw-tool-handlers.md)
- Source: `server/index.js:4930`
