---
type: process
status: verified
verified: 2026-12-31 @ 5d57750
description: "MCP client → worker → broker → extension SW → handler → page, and back"
consumes: [../objects/tools/tool-registry.md, ../objects/tools/tool-args.md, ../objects/permissions/server-tiers.md, ../objects/permissions/action-gate.md, ../objects/bridge/tool-lanes.md, ../objects/browser-runtime/sw-tool-handlers.md]
produces: [../objects/storage/audit-log.md, ../objects/storage/step-trail.md, ../objects/tools/atk-recall.md]
---

# tool-call

How one MCP tool call reaches a page and comes back.

## Input → Movement → Output

An MCP client calls a tool on its stdio worker. The call is validated, gated on the server, relayed to
whichever process owns the WebSocket, gated again in the extension, run by a `TOOL_HANDLERS` entry, and
answered with `TOOL_RESULT`. The result is held, audited and compacted before the client sees it.

## Why this shape

Two gates on two sides: the server holds operator policy (tiers, domains, confirm mode), the extension holds
user and admin policy (approval rules, admin blocklist, takeover). Broker mode adds one relay hop so no
client owns the port.

## Steps

1. SDK handler: preprocess args, take `session` and `task` off them, resume approvals, call `execute`
   (`server/index.js`).
2. `execute` → `callExtensionTool(tool, params)` (`server/index.js`): which session it is in (`frameClient`,
   see [sessions](../objects/bridge/sessions.md)), tier, domain guard, confirm mode. A call that cannot be
   given a session is answered here and not sent.
3. Worker (proxy role): sends `INTERNAL_PROXY_CALL` with the call's client id to the broker
   (`server/index.js`); a worker owns no browser socket and binds nothing. The owner of the port binds that
   id, `browsers.bind(clientId)`, and sends `TOOL_CALL` to that browser only, `sendToExtension(instanceId,
   …)`. For a session it does not know it first waits for a browser to announce it (`_sessionHome`). The
   client keeps its browser until `SESSION_RELEASED` (`_handleSessionReleased`) or that browser is gone.
   Unlinked for a moment: waited for (`RECONNECT_GRACE_MS`; with no browser linked, the active one). A
   session's browser away for longer: `code: "browser_not_linked"`, try again. Gone: exactly one call
   returns `BROWSER_CLOSED_RESULT` (`code: "browser_closed"`); a session is over then and the reply says to
   start a new one, any other client binds to the active browser with its next call. An upload leaves only
   after its files were checked (`_checkUpload`, 5 s at most). The calls that its client sends meanwhile
   wait behind it (`_callInTurn`, one queue per session in `server/call-order.js`), so a click on Submit
   cannot overtake the upload.
4. Broker: `_handleInternalProxyCall` → per-client lane `_scheduleOnLane` → `_runInternalProxyCall`: the
   same bind (`attempt`), tier/domain checks, then `TOOL_CALL` to the bound browser with a fresh id. Every
   `pendingCalls` entry on the owner keeps the `instanceId` it was sent to; `sendToolCancel` goes there too.
   A chat-panel request (`_handleAiChatRequest`) and a scheduled script (`_runSavedScriptUnattended`) first
   pin their client id to the asking browser with `browsers.bindTo`.
5. Extension: `_onWsConn_TOOL_CALL` (`extension/background/service-worker.js`) → `_runBridgeToolCall` →
   `_inClientOrder` (takes its place on arrival; the calls of a session run one after the other, start to
   end) → `_enterSession` (a frame with a `session` field starts that session or must name a live one, else
   `SESSION_UNKNOWN` and nothing runs) → `_checkTabParams` (no tab or window of another session or of the
   user, else `TAB_IN_USE`) → `_runBridgeTool`: once the call has its tab's lane, the [tab
   guard](../objects/browser-runtime/tab-guard.md)'s `run()` answers for a session's tab that was closed,
   moved or navigated, with `stop: true` → `handleToolCallWithRecording`
   (`extension/background/service-worker.js`, `_bridgePolicyCheck`) → `handleToolCall` (rate limit) →
   `TOOL_HANDLERS.get(tool)` → `executeInTab`; what password fields hold is taken out of the result
   (`_withoutSecrets`). An action tool called with `snapshot` (`_actionWithSnapshot`, `server/index.js`)
   sends `snapshotAfter: true`; the extension returns the snapshot on the same result (`__snapshot`, removed
   before the client sees it). An extension that does not return one is asked with a second `take_snapshot`
   call. Diff baselines are kept per tab and URL (`_snapshotView`). `upload_file` in Firefox, which cannot
   open a path: after the gates and its own checks the tool sends `GET_UPLOAD_CONTENTS { id }`
   (`_uploadContents`, at most 15 s) and holds the tab's lane, so the client's next call on the tab waits.
   `_handleGetUploadContents` (`server/index.js`) answers `UPLOAD_CONTENTS` with the contents or a reason:
   only on the socket the call was sent to, while it is pending, once, from the paths kept in its
   `pendingCalls` entry (`uploadOf`; `server/upload-bytes.js` checks them first, 20 MB together). Contents
   are in no other message.
6. Extension replies `TOOL_RESULT` (`extension/background/service-worker.js`).
7. Broker: `_handleToolResult` (`server/index.js`) resolves the pending call only when the result arrived on
   the socket stored for that call's `instanceId` (another browser's `TOOL_RESULT` for the same id is
   ignored); for a proxied call `sendResult` forwards `TOOL_RESULT` to the worker, with `delivery` saying
   whether the browser gave it.
8. Worker: `wrappedResolve` turns `approvalRequired` into a hold and audits (`server/index.js`); SDK wrapper
   applies `finalizeResult` (ATK), and `withPageNote` (`server/page-text.js`) marks results that carry page
   text: a field in a JSON object, else a last line; the reply that started a session ends with its id, in a
   block of its own (`_withSessionLine`).

A reply that names a native dialog must reach the agent, since `handle_dialog` answers only a dialog that
was named ([sw-tool-handlers](../objects/browser-runtime/sw-tool-handlers.md)). `server/dialog-notes.js`
keeps, per MCP call, `run_code` script and chat request, the dialogs that were named and not answered.
`_namingDialogs` adds those the final text does not show as a last text block. A dialog that opens by itself
while a call or script of its client runs is noted too, and one that has closed is not: the extension
reports both (`DIALOG_OPENED`, `DIALOG_CLOSED`; `_handleDialogEvent` passes them on to every worker). Each
call of the client names to the extension the open dialogs that only a note has told (`toldDialogs`; filled
by `Notes.told()` alone, from the notes of a text that has left). Two dialogs with the same text cannot be
told apart in a reply; then the note is added. The notes never decide whether a reply arrives: what they do
with a result or a reply runs in `_inNotes`, and page text is looked through with a limit. If nobody gets
the text (the client gave up, the script ended alone), it sends `TOOL_CANCEL` for the finished call, and the
extension takes the name back; `_keepNamingCall` lets a worker do that through the broker. A late
`TOOL_RESULT` that names a dialog is answered the same way. What the extension marks as must be told
(`__tell`, also in the result's `note`) is added the same way where the text leaves it out; the mark itself
is taken off.

A tool that is not in the client's list is reached with `use_tool` (`server/index.js`): it runs the named
tool's `execute` inside the same request context, with that tool's name, so steps 2-8 (lenient arguments,
tiers, holds, audit, ATK) apply to the inner tool unchanged. A failed result is marked `isError` by
`normalizeMcpToolResult`.

A step back or forward of which nobody knows whether it worked is answered with `{ action, loaded: false,
note }`, without `success` and without `error`. Every place that makes "ok" or "not ok" of a reply takes it
for not ok and passes the note on: `_whyNotOk` in the SW, `unknownNavigation`
(`server/unknown-navigation.js`) in the server.

## If you change this

- **Hits:** the bind rules live in [active-browser](../objects/bridge/active-browser.md);
  `server/test/test-multi-browser.cjs` checks 4a-4e, 8, 8a. Any frame field (`clientId`, `session`,
  `isolation`, `captureUndo`, `confirmed`) must be added on worker, broker relay and SW; timeout handling on
  both sides (`PROXY_RELAY_GRACE_MS`); `server/test/e2e.cjs`, `test-concurrency.cjs`,
  `test-tool-cancel.cjs`, `tests/sw-tool-lanes.test.mjs`.
- **Does not hit:** chat-agent calls (they enter at `executeAgentTool`, not over the bridge).

## Surfaces

| Surface | Role |
|---|---|
| MCP clients | start it |
| user | may be asked (elicitation, chat panel) |

## See

- Objects: [tool-registry](../objects/tools/tool-registry.md),
  [sw-tool-handlers](../objects/browser-runtime/sw-tool-handlers.md)
- Source: `server/index.js`, `server/call-order.js`, `server/upload-bytes.js`, `server/dialog-notes.js`,
  `server/unknown-navigation.js`
