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
   (`server/index.js:9280-9296`).
2. `execute` → `callExtensionTool(tool, params)` (`server/index.js:5627`); tier, domain guard,
   confirm mode.
3. Worker (proxy role): sends `INTERNAL_PROXY_CALL` with its client id to the broker
   (`server/index.js:5882`); a worker owns no browser socket and binds nothing.
   Owner of the port binds the frame's client id, `browsers.bind(clientId)` (`:5914`), and sends
   `TOOL_CALL` to that browser only, `sendToExtension(instanceId, …)` (`:6016`). The client keeps
   its browser until `SESSION_RELEASED` (`_handleSessionReleased`, `:5337`), `CLIENT_GONE`
   (`notifyClientGone`, `:1499`) or that browser closes; then exactly one call returns
   `BROWSER_CLOSED_RESULT` (`code: "browser_closed"`, `:959`) and the next binds to the active
   browser. A bound browser that is unlinked but not gone is waited for (`RECONNECT_GRACE_MS`);
   with no browser linked the wait follows the active browser.
   An upload leaves only after its files were checked (`_checkUpload`, 5 s at most). The calls that its
   client sends meanwhile wait behind it (`_callInTurn`, one queue per client in `server/call-order.js`),
   so a click on Submit cannot overtake the upload.
4. Broker: `_handleInternalProxyCall` (`:4260`) → per-client lane `_scheduleOnLane` →
   `_runInternalProxyCall` (`:4271`): the same bind (`attempt`, `:4375`), tier/domain checks, then
   `TOOL_CALL` to the bound browser with a fresh id (`:4352`). Every `pendingCalls` entry on the
   owner keeps the `instanceId` it was sent to; `sendToolCancel` (`:951`) goes there too.
   A chat-panel request (`_handleAiChatRequest`, `:3701`) and a scheduled script
   (`_runSavedScriptUnattended`, `:10581`) first pin their client id to the asking browser with
   `browsers.bindTo`.
5. Extension: `_onWsConn_TOOL_CALL` (`extension/background/service-worker.js:4734`) →
   `_runBridgeToolCall` (`:4774`, per-tab lanes) → `_runBridgeTool` (`:4876`) →
   `handleToolCallWithRecording` (`:14124`, `_bridgePolicyCheck`) → `handleToolCall` (`:7768`,
   rate limit) → `TOOL_HANDLERS.get(tool)` (`:7847`) → `executeInTab` (`:9115`);
   what password fields hold is taken out of the result (`_withoutSecrets`).
   An action tool called with `snapshot` (`_actionWithSnapshot`, `server/index.js:9026`) sends
   `snapshotAfter: true`; the extension returns the snapshot on the same result
   (`__snapshot`, removed before the client sees it). An extension that does not return one is
   asked with a second `take_snapshot` call. Diff baselines are kept per tab and URL
   (`_snapshotView`, `:9055`).
   `upload_file` in Firefox, which cannot open a path: after the gates and its own checks the tool
   sends `GET_UPLOAD_CONTENTS { id }` (`_uploadContents`, at most 15 s) and holds the tab's lane, so
   the client's next call on the tab waits. `_handleGetUploadContents` (`server/index.js`) answers
   `UPLOAD_CONTENTS` with the contents or a reason: only on the socket the call was sent to, while
   it is pending, once, from the paths kept in its `pendingCalls` entry (`uploadOf`;
   `server/upload-bytes.js` checks them first, 20 MB together). Contents are in no other message.
6. Extension replies `TOOL_RESULT` (`extension/background/service-worker.js:4797`).
7. Broker: `_handleToolResult` (`server/index.js:4519`) resolves the pending call only when the
   result arrived on the socket stored for that call's `instanceId` (another browser's
   `TOOL_RESULT` for the same id is ignored); for a proxied call `sendResult` forwards
   `TOOL_RESULT` to the worker.
8. Worker: `wrappedResolve` turns `approvalRequired` into a hold and audits
   (`server/index.js:5674-5678`); SDK wrapper applies `finalizeResult` (ATK) (`:9297`), and
   `withPageNote` (`server/page-text.js`) marks results that carry page text: a field in a JSON object, else a last line.

A reply that names a native dialog must reach the agent, since `handle_dialog` answers only a dialog
that was named ([sw-tool-handlers](../objects/browser-runtime/sw-tool-handlers.md)).
`server/dialog-notes.js` keeps, per MCP call, `run_code` script and chat request, the dialogs that were
named and not answered. `_namingDialogs` adds those the final text does not show as a last text block.
A dialog that opens by itself while a call or script of its client runs is noted too, and one that has
closed is not: the extension reports both (`DIALOG_OPENED`, `DIALOG_CLOSED`; `_handleDialogEvent` passes
them on to every worker). Each call of the client names to the extension the open dialogs that
only a note has told (`toldDialogs`; filled by `Notes.told()` alone, from the notes of a text that has left). Two dialogs with the same text cannot be told apart in a reply; then the note is added.
The notes never decide whether a reply arrives: what they do with a result or a reply runs in `_inNotes`, and page
text is looked through with a limit.
If nobody gets the text (the client gave up, the script ended alone), it sends `TOOL_CANCEL` for the
finished call, and the extension takes the name back; `_keepNamingCall` lets a worker do that through
the broker. A late `TOOL_RESULT` that names a dialog is answered the same way.
What the extension marks as must be told (`__tell`, also in the result's `note`) is added the same way
where the text leaves it out; the mark itself is taken off.

A tool that is not in the client's list is reached with `use_tool` (`server/index.js:10787`): it runs
the named tool's `execute` inside the same request context, with that tool's name, so steps 2-8
(lenient arguments, tiers, holds, audit, ATK) apply to the inner tool unchanged. A failed result
is marked `isError` by `normalizeMcpToolResult` (`:9043`).

A step back or forward of which nobody knows whether it worked is answered with `{ action, loaded: false,
note }`, without `success` and without `error`. Every place that makes "ok" or "not ok" of a reply takes it
for not ok and passes the note on: `_whyNotOk` in the SW, `unknownNavigation` (`server/unknown-navigation.js`)
in the server.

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
- Source: `server/index.js:5627`, `server/call-order.js`, `server/upload-bytes.js`, `server/dialog-notes.js`,
  `server/unknown-navigation.js`
