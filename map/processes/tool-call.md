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
   (`server/index.js:8592-8608`).
2. `execute` → `callExtensionTool(tool, params)` (`server/index.js:4933`); tier, domain guard,
   confirm mode (`:5218-5275`).
3. Worker (proxy role): sends `INTERNAL_PROXY_CALL` to the broker (`server/index.js:5153`).
   Owner of the port sends `TOOL_CALL` directly (`:5311`).
4. Broker: `_handleInternalProxyCall` (`:3842`) → per-client lane `_scheduleOnLane` (`:3843`) →
   same tier/domain checks (`:3876-3905`) → `TOOL_CALL` to the extension with a fresh id (`:3953`).
5. Extension: `_onWsConn_TOOL_CALL` (`extension/background/service-worker.js:4440`) →
   `_runBridgeToolCall` (`:4480`, per-tab lanes) → `_runBridgeTool` (`:4574`) →
   `handleToolCallWithRecording` (`:13419`, `_bridgePolicyCheck`) → `handleToolCall` (`:7272`,
   rate limit) → `TOOL_HANDLERS.get(tool)` (`:7348`) → `executeInTab` (`:8369`).
   An action tool called with `snapshot` (`_actionWithSnapshot`, `server/index.js:8341`) sends
   `snapshotAfter: true`; the extension returns the snapshot on the same result
   (`__snapshot`, removed before the client sees it). An extension that does not return one is
   asked with a second `take_snapshot` call. Diff baselines are kept per tab and URL
   (`_snapshotView`, `:8331`).
6. Extension replies `TOOL_RESULT` (`extension/background/service-worker.js:4545`).
7. Broker: `_handleToolResult` (`server/index.js:4020`) resolves the pending call; for a proxied
   call `sendResult` forwards `TOOL_RESULT` to the worker (`:3857`).
8. Worker: `wrappedResolve` turns `approvalRequired` into a hold and audits
   (`server/index.js:4980-4991`); SDK wrapper applies `finalizeResult` (ATK) (`:8609`).

A tool that is not in the client's list is reached with `use_tool` (`server/index.js:10055`): it runs
the named tool's `execute` inside the same request context, with that tool's name, so steps 2-8
(lenient arguments, tiers, holds, audit, ATK) apply to the inner tool unchanged. A failed result
is marked `isError` by `normalizeMcpToolResult` (`:8358`).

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
- Source: `server/index.js:4933`
