---
type: object
cluster: permissions
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
title: "Confirmation hold"
description: "Server parks a gated call for 5 min until confirm_action, inline elicitation, or cancel"
entity: ../../../server/index.js
---

# Confirmation hold

A held tool call in the bridge: `pendingConfirmations` entries made by `_holdForConfirmation`,
released by MCP tools `confirm_action` / `cancel_action` or by an inline MCP approval answer.

## Why this shape

Both gates that say "ask" (server confirm mode, extension approval rules) end in one place, so
an IDE agent sees one protocol: a `confirmRequired` result with a `confirmId`. The hold stores
the MCP tool's own `execute` and params, so an approved call re-runs in full (post-processing
included) with exactly the params the user saw, never the retried request's.

## Shape

- `pendingConfirmations` Map, ids from a counter: `server/index.js:767-768`.
- `_holdForConfirmation(...)`: stores tool, params, domain, tier, rule, MCP `execute`; deletes
  itself after 300 000 ms; returns `{confirmRequired, confirmId, message}`:
  `server/index.js:813-846`.
- Made by: confirm mode (`AUTODOM_CONFIRM_MODE=true` / `--confirm-mode`, destructive only,
  `server/index.js:715`, `:5846`, proxied `:5626`) and by an extension `approvalRequired`
  result (`server/index.js:5533-5543`); also Code Mode page-eval and saved-script paths
  (`:10175`, `:10529`).
- Released by `confirm_action` (`server/index.js:10709`), `cancel_action` (`:10759`), or
  inline elicitation: `_askForApproval` (`:9284`) → `_resumeApprovedTool` (`:9307`) →
  `_runApprovedCall` under `confirmedToolContext` (`:9340-9346`).
- A paused `run_code` script resumes or gets `ApprovalDenied` instead (`codeMode.isSuspended`).

## Connected to

- **owns:** the confirmId lifecycle.
- **owned-by:** the bridge process; lost on restart (in-memory Map).
- **joins:** [server-tiers](server-tiers.md), [action-gate](action-gate.md) (producers);
  [code-mode](../tools/code-mode.md) (suspended runs); [audit-log](../storage/audit-log.md)
  (`held_for_confirmation`, confirmed, declined entries).
- **looks-like-but-is-not:** the ActionGate chat-panel prompt (`ACTION_GATE_REQUEST`), which is
  answered in the page and never creates a confirmId.

## If you change this

- **Hits:** `confirmRequired` result shape (agents and `tests/permission-gating.test.mjs` read
  it); the 5-minute expiry text in `confirm_action` errors; Code Mode resume (`run_code
  {resume}`); elicitation clients (`_clientSupportsInlineApproval`).
- **Does not hit:** how risk is classified (server-tiers / ActionGate decide that); the
  extension's own prompt flow.

## Surfaces

| Surface | Role |
|---|---|
| IDE agent | receives `confirmId`; calls `confirm_action` / `cancel_action` |
| MCP client with elicitation | shows "Allow this action" to the user |
| Code Mode | pauses and resumes scripts on holds |

## See

- Source: `server/index.js:813`
