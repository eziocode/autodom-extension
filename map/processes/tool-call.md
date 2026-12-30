---
type: process
status: verified
verified: 2026-12-19 @ 2f1ae7b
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
   (`server/index.js:9187-9203`).
2. `execute` → `callExtensionTool(tool, params)` (`server/index.js:5553`); tier, domain guard,
   confirm mode.
3. Worker (proxy role): sends `INTERNAL_PROXY_CALL` with its client id to the broker
   (`server/index.js:5792`); a worker owns no browser socket and binds nothing.
   Owner of the port binds the frame's client id, `browsers.bind(clientId)` (`:5824`), and sends
   `TOOL_CALL` to that browser only, `sendToExtension(instanceId, …)` (`:5926`). The client keeps
   its browser until `SESSION_RELEASED` (`_handleSessionReleased`, `:5265`), `CLIENT_GONE`
   (`notifyClientGone`, `:1445`) or that browser closes; then exactly one call returns
   `BROWSER_CLOSED_RESULT` (`code: "browser_closed"`, `:939`) and the next binds to the active
   browser. A bound browser that is unlinked but not gone is waited for (`RECONNECT_GRACE_MS`);
   with no browser linked the wait follows the active browser.
4. Broker: `_handleInternalProxyCall` (`:4204`) → per-client lane `_scheduleOnLane` →
   `_runInternalProxyCall` (`:4215`): the same bind (`attempt`, `:4317`), tier/domain checks, then
   `TOOL_CALL` to the bound browser with a fresh id (`:4296`). Every `pendingCalls` entry on the
   owner keeps the `instanceId` it was sent to; `sendToolCancel` (`:931`) goes there too.
   A chat-panel request (`_handleAiChatRequest`, `:3645`) and a scheduled script
   (`_runSavedScriptUnattended`, `:10480`) first pin their client id to the asking browser with
   `browsers.bindTo`.
5. Extension: `_onWsConn_TOOL_CALL` (`extension/background/service-worker.js:4667`) →
   `_runBridgeToolCall` (`:4707`, per-tab lanes) → `_runBridgeTool` (`:4801`) →
   `handleToolCallWithRecording` (`:13692`, `_bridgePolicyCheck`) → `handleToolCall` (`:7586`,
   rate limit) → `TOOL_HANDLERS.get(tool)` (`:7662`) → `executeInTab` (`:8709`);
   what password fields hold is taken out of the result (`_withoutSecrets`).
   An action tool called with `snapshot` (`_actionWithSnapshot`, `server/index.js:8935`) sends
   `snapshotAfter: true`; the extension returns the snapshot on the same result
   (`__snapshot`, removed before the client sees it). An extension that does not return one is
   asked with a second `take_snapshot` call. Diff baselines are kept per tab and URL
   (`_snapshotView`, `:8925`).
6. Extension replies `TOOL_RESULT` (`extension/background/service-worker.js:4772`).
7. Broker: `_handleToolResult` (`server/index.js:4421`) resolves the pending call only when the
   result arrived on the socket stored for that call's `instanceId` (another browser's
   `TOOL_RESULT` for the same id is ignored); for a proxied call `sendResult` forwards
   `TOOL_RESULT` to the worker.
8. Worker: `wrappedResolve` turns `approvalRequired` into a hold and audits
   (`server/index.js:5601-5613`); SDK wrapper applies `finalizeResult` (ATK) (`:9204`), and
   `withPageNote` (`server/page-text.js`) marks results that carry page text: a field in a JSON object, else a last line.

A tool that is not in the client's list is reached with `use_tool` (`server/index.js:10658`): it runs
the named tool's `execute` inside the same request context, with that tool's name, so steps 2-8
(lenient arguments, tiers, holds, audit, ATK) apply to the inner tool unchanged. A failed result
is marked `isError` by `normalizeMcpToolResult` (`:8952`).

## If you change this

- **Hits:** the bind rules live in [active-browser](../objects/bridge/active-browser.md);
  `server/test/test-multi-browser.cjs` checks 4a-4e, 8, 8a. Any frame field (`clientId`, `isolation`, `captureUndo`, `confirmed`) must be added on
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
- Source: `server/index.js:5553`
