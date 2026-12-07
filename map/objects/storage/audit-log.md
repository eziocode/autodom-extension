---
type: object
cluster: storage
universe: live
status: verified
verified: 2026-12-05 @ 97d8275
title: "Audit log"
description: "Two logs: server ~/.autodom/audit/YYYY-MM-DD.jsonl (redacted) and extension autodomAuditLog (last 500)"
entity: ../../../server/automation-store.js
---

# Audit log

Two separate records. Server: daily JSONL files under `~/.autodom/audit/`. Extension:
`autodomAuditLog` in `chrome.storage.local`, written by ActionGate.

## Why this shape

The server sees every MCP call (agent and chat-user) and its gate decision; the extension sees
prompts and site decisions the server never sees. Params are redacted by key name before writing.

## Shape

- Server writer `_auditToolCall`: decision `executed` / `blocked` / `held_for_confirmation` /
  `deferred_user_takeover` / `error`, actor `agent` or `chat-user`; read-tier calls skipped unless
  `AUTODOM_AUDIT=all`; `AUTODOM_AUDIT=0` off: `server/index.js:823-859`.
- File + redaction: `auditFileFor` (`server/automation-store.js:256`), `redactParams` (key regex
  incl. pass/token/cookie/authorization/apikey, strings cut at 300, `:261-274`), `appendAudit`
  (`:276`), `queryAudit` (`:322`, max 1000).
- Retention: `pruneAudit` deletes daily files older than `AUTODOM_AUDIT_RETENTION_DAYS`
  (default 90, `0` keeps forever) (`server/automation-store.js:284-320`); run at bridge
  start-up and daily (`server/index.js:825-834`). Test `tests/audit-retention.test.mjs`.
- Tool `audit_query`: `server/index.js:11968`.
- Extension log: `appendAudit` / `getAuditLog`, cap `AUDIT_LIMIT = 500`,
  `extension/background/action-gate.js:42`, `:480-487`.

## Connected to

- **owned-by:** bridge (JSONL); service worker (extension log).
- **joins:** [server-tiers](../permissions/server-tiers.md), [confirmation-hold](../permissions/confirmation-hold.md),
  [action-gate](../permissions/action-gate.md).
- **looks-like-but-is-not:** [step-trail](step-trail.md) (screenshots, temporary, not a log).

## If you change this

- **Hits:** redaction regex (secrets on disk); entry fields read by `queryAudit` filters;
  `tests/approvals-audit.test.mjs`.
- **Does not hit:** whether a call runs (audit is after the decision).
- **Outside the tree:** users' existing `~/.autodom/audit/*.jsonl` files and anything that parses them. See [effects](../../effects/CONTEXT.md).

## Surfaces

| Surface | Role |
|---|---|
| MCP `audit_query` | reads server log |
| popup "Ask before act" | reads extension log |

## See

- Source: `server/automation-store.js:276`
