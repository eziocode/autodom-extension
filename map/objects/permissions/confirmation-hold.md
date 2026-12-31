---
type: object
cluster: permissions
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
title: "Confirmation hold"
description: "Server parks a gated call for 5 min until the user approves it (inline or in the side panel)"
entity: ../../../server/approvals.js
---

# Confirmation hold

A held tool call in the bridge: an entry of `createApprovals` (`server/approvals.js`) made by
`_holdForConfirmation`. It runs only on the user's yes: an inline MCP approval answer, or a click in
the browser's side panel. `confirm_action` waits for that answer; it cannot give it.

## Why this shape

Both gates that say "ask" (server confirm mode, extension approval rules) end in one place, so
an IDE agent sees one protocol: a `confirmRequired` result with a `confirmId`. The hold stores
the MCP tool's own `execute` and params, so an approved call re-runs in full (post-processing
included) with exactly the params the user saw, never the retried request's.

## Shape

- `server/approvals.js`: `hold` (random id, 5 min, at most 20 waiting), `decide` (first answer
  only), `wait`, `take` (once, only if approved), `drop`.
- `_holdForConfirmation(...)` in `server/index.js`: stores tool, params, domain, tier, rule, MCP
  `execute`; returns `{confirmRequired, confirmId, message}`.
- Asking in the browser: `_showApproval` → `APPROVAL_REQUEST` (a worker sends it as
  `INTERNAL_APPROVAL`, and the broker stamps the worker's client id on it) →
  `extension/background/approvals.js` keeps it, badge and notification (a click on it cannot open the sidebar in Firefox and says so) →
  `extension/sidepanel/approvals.js` draws it. The answer comes back as `APPROVAL_DECISION`,
  accepted only from a linked browser, and in the browser only from the side panel (no
  `sender.tab`). `APPROVAL_DONE` withdraws a request.
- Made by: confirm mode (`AUTODOM_CONFIRM_MODE=true` / `--confirm-mode`, destructive only,
  `server/index.js:850`, `:5971`, proxied `:5796`) and by an extension `approvalRequired`
  result (`server/index.js:5674-5678`); also Code Mode page-eval and saved-script paths
  (`:10299`, `:10653`).
- Released by `confirm_action` after the user's yes, `cancel_action`, or
  inline elicitation: `_askForApproval` (`:9398`) → `_resumeApprovedTool` (`:9422`) →
  `_runApprovedCall` under `confirmedToolContext` (`:9455-9465`).
- The answer counts for one page. A hold keeps `shown: { site, tabId }`: from the extension's
  `approvalRequired` result, or asked for first with the internal call `__approval_page`
  (`_holdOnPage`; null when the call names its URL, `actsOnPage` in `action-gate.js`). The
  approved call carries it as `approvedFor`, plus `asked` when the server held it. The extension
  compares just before it acts (`handleToolCallWithRecording`): another site or tab, or no page
  given, returns `pageChanged`, runs nothing and stores no grant, and the server holds it again.
  The chat agent's prompts (`executeAgentTool`) and `CONFIRM_SUBMIT_ACTION` compare too.
- A paused `run_code` script resumes or gets `ApprovalDenied` instead (`codeMode.isSuspended`).

## Connected to

- **owns:** the confirmId lifecycle.
- **owned-by:** the process of the MCP client (a worker behind a broker); lost on restart.
- **joins:** [server-tiers](server-tiers.md), [action-gate](action-gate.md) (producers);
  [code-mode](../tools/code-mode.md) (suspended runs); [audit-log](../storage/audit-log.md)
  (`held_for_confirmation`, confirmed, declined entries).
- **looks-like-but-is-not:** the ActionGate chat-panel prompt (`ACTION_GATE_REQUEST`), which is
  answered in the page and never creates a confirmId.

## If you change this

- **Hits:** `confirmRequired` result shape (agents and `tests/permission-gating.test.mjs` read
  it); the 5-minute expiry text in `confirm_action` errors; Code Mode resume (`run_code
  {resume}`); elicitation clients (`_clientSupportsInlineApproval`); the `approvals` entry in
  `KEEPALIVE.features` (a browser without it cannot ask). Tests: `tests/approvals.test.mjs`,
  `tests/sw-approvals.test.mjs`, `tests/sw-held-page.test.mjs`, `server/test/test-approvals.cjs`.
- **Does not hit:** how risk is classified (server-tiers / ActionGate decide that); the
  extension's own prompt flow.

## Surfaces

| Surface | Role |
|---|---|
| IDE agent | receives `confirmId`; `confirm_action` waits for the user, `cancel_action` drops it |
| browser side panel | lists what waits; Approve / Reject |
| MCP client with elicitation | shows "Allow this action" to the user |
| Code Mode | pauses and resumes scripts on holds |

## See

- Source: `server/index.js:1005`
