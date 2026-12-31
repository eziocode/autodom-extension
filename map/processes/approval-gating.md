---
type: process
status: verified
verified: 2026-12-19 @ 2f1ae7b
description: "Admin block → user rule → hold → user answers → approved call re-runs with confirmed:true"
consumes: [../objects/permissions/enterprise-policy.md, ../objects/permissions/action-gate.md, ../objects/permissions/server-tiers.md]
produces: [../objects/permissions/confirmation-hold.md, ../objects/storage/audit-log.md]
---

# approval-gating

How an IDE agent's risky call gets blocked, held or allowed.

## Input → Movement → Output

A bridge call meets server confirm mode (destructive only) or an extension approval rule. "deny"
returns `blocked`; "ask" becomes a server hold with a `confirmId`. The user answers through inline
elicitation or in the browser's side panel; the agent's `confirm_action` waits for that, then re-runs the
exact held params with `confirmed: true`, which every check honours.

## Why this shape

The extension knows user rules but cannot prompt an IDE agent's user; the server can (MCP
elicitation) but does not know the rules. So the extension answers `approvalRequired` and the
server holds.

## Steps

1. Server-side gate (confirm mode): `callExtensionTool` holds destructive calls
   (`server/index.js:5971-5979`).
2. Extension gate: `_bridgePolicyCheck` — admin policy, takeover, first matching rule
   (`extension/background/service-worker.js:13917-13967`); applied in
   `handleToolCallWithRecording` unless `meta.confirmed` (`:14127-14153`).
3. `approvalRequired` result → `_holdForConfirmation` (`server/index.js:5674-5678`, `:1005`).
4. Answer: inline `_askForApproval` → `_resumeApprovedTool` (`:9422`, `:9482`); or the side panel
   (`_showApproval` → `APPROVAL_REQUEST` … `APPROVAL_DECISION` → `approvals.decide`), which
   `confirm_action` waits for.
5. Re-run: `_runApprovedCall` under `confirmedToolContext` (`:9455-9465`); Code Mode resumes
   its paused script instead.
6. Audit: hold, confirm, decline recorded via `_auditToolCall` (`:1172`).

## If you change this

- **Hits:** `confirmRequired` shape; `meta.confirmed` honoured on the SW side; Code Mode
  suspend/resume; `tests/permission-gating.test.mjs`, `tests/sw-permission-gating.test.mjs`.
- **Does not hit:** chat-agent prompts (side panel, `requestDecision`).

## Surfaces

| Surface | Role |
|---|---|
| user | approves / declines |
| IDE agent | waits with `confirm_action`, drops with `cancel_action` |

## See

- Objects: [confirmation-hold](../objects/permissions/confirmation-hold.md), [action-gate](../objects/permissions/action-gate.md)
- Source: `server/index.js:1005`
