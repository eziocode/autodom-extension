---
type: object
cluster: permissions
universe: live
status: verified
verified: 2026-12-31 @ 5d57750
title: "Confirmation hold"
description: "Server parks a gated call for 5 min until the user approves it (inline or in the side panel)"
entity: ../../../server/approvals.js
---

# Confirmation hold

A held tool call in the bridge: an entry of `createApprovals` (`server/approvals.js`) made by
`_holdForConfirmation`. It runs only on the user's yes: an inline MCP approval answer, or a click in the
browser's side panel. `confirm_action` waits for that answer; it cannot give it.

## Why this shape

Both gates that say "ask" (server confirm mode, extension approval rules) end in one place, so an IDE agent
sees one protocol: a `confirmRequired` result with a `confirmId`. The hold stores the MCP tool's own
`execute` and params, so an approved call re-runs in full (post-processing included) with exactly the params
the user saw, never the retried request's.

## Shape

- `server/approvals.js`: `hold` (random id, 5 min, at most 20 waiting, 10 of one owner), `decide` (first
  answer only), `wait`, `take` (once, only if approved), `drop`, `dropOwner` (its session is over).
- `_holdForConfirmation(...)` in `server/index.js`: stores tool, params, domain, tier, rule, MCP `execute`,
  the request it was held in (its session) and its `owner`, the client id the call goes out as; returns
  `{confirmRequired, confirmId, message}`.
- Asking in the browser: `_showApproval` → `APPROVAL_REQUEST` (a worker sends it as `INTERNAL_APPROVAL`, and
  the broker stamps the worker's client id on it) → `extension/background/approvals.js` keeps it, badge and
  notification (a click on it cannot open the sidebar in Firefox and says so) →
  `extension/sidepanel/approvals.js` draws it. The answer comes back as `APPROVAL_DECISION`, accepted only
  from a linked browser, and in the browser only from the side panel (no `sender.tab`). `APPROVAL_DONE`
  withdraws a request. A request has two ids: `clientId`, the process its answer goes to, and `session`, the
  owner. The session's own browser asks (`_deliverApproval`), and a worker that asks is from then on the one
  that serves it.
- In storage and in the notification only what is known to be normal (`mayStore` in
  `extension/background/approvals.js`): [incognito](incognito.md). The side panel shows the question in full;
  it hears of changes by `APPROVALS_CHANGED`, not by the storage.
- Site: the one the call names, else the page the call acts on (`_approvalPage`: the tab it names, else its
  session's), else none; never the page the user looks at. The side panel looks the page up again when it
  shows the question, and its answer brings `shown` along (`APPROVAL_DECISION`); an answer to a question
  that has changed since is refused. A session no browser knows yet has no page and is not asked for. A call
  whose tab is gone answers `NO_AUTODOM_TAB`. Which tab a call acts on: `_tabNamed` in the service worker;
  `run_undo` of a tab that is somebody else's by now names none. The empty tab made for an approved call
  counts as no page (`madeTabId`). The first question's reason is kept (`why`) when it is asked again, and a
  paused script waits for the new hold. Test: `tests/sw-held-page.test.mjs`,
  `tests/session-approvals.test.mjs`.
- The session's `task` is shown as the agent's words, one plain line of 40 characters (`agentLabel` in
  `extension/background/approvals.js`), below what is decided; not in the notification.
- A session that ends takes its requests along: `finish_session`, and `SESSION_RELEASED`, which the port
  holder passes to the worker as `SESSION_OVER`. A restart in place waits while something is held, and a
  worker keeps its link (`approvals.size()`).
- Made by: confirm mode (`AUTODOM_CONFIRM_MODE=true` / `--confirm-mode`, destructive only,
  `server/index.js`, proxied) and by an extension `approvalRequired` result (`server/index.js`); also Code
  Mode page-eval and saved-script paths.
- Released by `confirm_action` after the user's yes, `cancel_action`, or inline elicitation:
  `_askForApproval` → `_resumeApprovedTool` → `_runApprovedCall` under `confirmedToolContext`.
- Only the owner may decide: `_ownHold` (`server/index.js`) checks the caller before it looks at the hold.
  Another session's `confirmId` is answered like one that does not exist and stays pending; without a
  session id both tools answer `SESSION_REQUIRED`. A hold is always somebody's: a held `script_save`,
  `page.eval` or schedule change settles the session first (`_holdOwner`).
- The answer counts for one page. A hold keeps `shown: { site, tabId }`: from the extension's
  `approvalRequired` result, or asked for first with the internal call `__approval_page` (`_holdOnPage`;
  null when the call names its URL, `actsOnPage` in `action-gate.js`). The approved call carries it as
  `approvedFor`, plus `asked` when the server held it. The extension compares just before it acts
  (`handleToolCallWithRecording`): another site or tab, or no page given, returns `pageChanged`, runs
  nothing and stores no grant, and the server holds it again. The chat agent's prompts (`executeAgentTool`)
  and `CONFIRM_SUBMIT_ACTION` compare too.
- A paused `run_code` script resumes or gets `ApprovalDenied` instead (`codeMode.isSuspended`).

## Connected to

- **owns:** the confirmId lifecycle.
- **owned-by:** the process of the MCP client (a worker behind a broker); lost on restart.
- **joins:** [server-tiers](server-tiers.md), [action-gate](action-gate.md) (producers);
  [code-mode](../tools/code-mode.md) (suspended runs); [audit-log](../storage/audit-log.md)
  (`held_for_confirmation`, confirmed, declined entries).
- **looks-like-but-is-not:** the ActionGate chat-panel prompt (`ACTION_GATE_REQUEST`), which is about the
  chat agent's own calls and never creates a confirmId.

## If you change this

- **Hits:** `confirmRequired` result shape (agents and `tests/permission-gating.test.mjs` read it); the
  5-minute expiry text in `confirm_action` errors; Code Mode resume (`run_code {resume}`); elicitation
  clients (`_clientSupportsInlineApproval`); the `approvals` entry in `KEEPALIVE.features` (a browser
  without it cannot ask). Tests: `tests/approvals.test.mjs`, `tests/sw-approvals.test.mjs`,
  `tests/sw-held-page.test.mjs`, `server/test/test-approvals.cjs`.
- **Does not hit:** how risk is classified (server-tiers / ActionGate decide that); the extension's own
  prompt flow.

## Surfaces

| Surface | Role |
|---|---|
| IDE agent | receives `confirmId`; `confirm_action` waits for the user, `cancel_action` drops it |
| browser side panel | lists what waits; Approve / Reject |
| MCP client with elicitation | shows "Allow this action" to the user |
| Code Mode | pauses and resumes scripts on holds |

## See

- Source: `server/index.js`
