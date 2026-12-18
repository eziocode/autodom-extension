---
type: process
status: verified
verified: 2026-12-19 @ 7167b66
description: "Admin block → user rule → hold → user answers → approved call re-runs with confirmed:true"
consumes: [../objects/permissions/enterprise-policy.md, ../objects/permissions/action-gate.md, ../objects/permissions/server-tiers.md]
produces: [../objects/permissions/confirmation-hold.md, ../objects/storage/audit-log.md]
---

# approval-gating

How an IDE agent's risky call gets blocked, held or allowed.

## Input → Movement → Output

A bridge call meets server confirm mode (destructive only) or an extension approval rule. "deny"
returns `blocked`; "ask" becomes a server hold with a `confirmId`. The user answers through inline
elicitation or the agent calls `confirm_action` / `cancel_action`; an approved hold re-runs the
exact held params with `confirmed: true`, which every check honours.

## Why this shape

The extension knows user rules but cannot prompt an IDE agent's user; the server can (MCP
elicitation) but does not know the rules. So the extension answers `approvalRequired` and the
server holds.

## Steps

1. Server-side gate (confirm mode): `callExtensionTool` holds destructive calls
   (`server/index.js:5591-5599`).
2. Extension gate: `_bridgePolicyCheck` — admin policy, takeover, first matching rule
   (`extension/background/service-worker.js:13424-13470`); applied in
   `handleToolCallWithRecording` unless `meta.confirmed` (`:13527-13531`).
3. `approvalRequired` result → `_holdForConfirmation` (`server/index.js:5288-5298`, `:807`).
4. Answer: inline `_askForApproval` → `_resumeApprovedTool` (`:9029`, `:9052`); or
   `confirm_action` (`:10453`) / `cancel_action` (`:10503`).
5. Re-run: `_runApprovedCall` under `confirmedToolContext` (`:9085-9091`); Code Mode resumes
   its paused script instead.
6. Audit: hold, confirm, decline recorded via `_auditToolCall` (`:898`).

## If you change this

- **Hits:** `confirmRequired` shape; `meta.confirmed` honoured on the SW side; Code Mode
  suspend/resume; `tests/permission-gating.test.mjs`, `tests/sw-permission-gating.test.mjs`.
- **Does not hit:** chat-agent prompts (in-page, `requestDecision`).

## Surfaces

| Surface | Role |
|---|---|
| user | approves / declines |
| IDE agent | `confirm_action` / `cancel_action` |

## See

- Objects: [confirmation-hold](../objects/permissions/confirmation-hold.md), [action-gate](../objects/permissions/action-gate.md)
- Source: `server/index.js:807`
