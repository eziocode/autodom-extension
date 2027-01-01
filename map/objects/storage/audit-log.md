---
type: object
cluster: storage
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
title: "Audit log"
description: "Two logs: server ~/.autodom/audit/YYYY-MM-DD.jsonl (redacted) and extension autodomAuditLog (last 500)"
entity: ../../../server/automation-store.js
---

# Audit log

Two separate records. Server: daily JSONL files under `~/.autodom/audit/`. Extension: `autodomAuditLog` in
`chrome.storage.local`, written by ActionGate.

## Why this shape

The server sees every MCP call (agent and chat-user) and its gate decision; the extension sees prompts and
site decisions the server never sees. What was typed is masked before writing, by tool and field, because a
field called `text` or `value` does not say that it holds a password.

## Shape

- Server writer `_auditToolCall`: decision `executed` / `blocked` / `held_for_confirmation` /
  `deferred_user_takeover` / `error`, actor `agent` or `chat-user`; read-tier calls skipped unless
  `AUTODOM_AUDIT=all`; `AUTODOM_AUDIT=0` off: `server/index.js`.
- File: `auditFileFor` (`server/automation-store.js`), `appendAudit`, `queryAudit` (max 1000). Files are
  `0600` in a `0700` folder; `secureAudit` tightens older ones at start-up and changes nothing in them.
- The server's stderr (a background server's log file) gets errors by `errorForLog` in `server/redact.js`: kind
  and place, never the message; of a chat only lengths (`server/test/test-log-privacy.cjs`).
- Redaction: `redactToolCall(tool, params, error)` in `server/redact.js`, shared with the tool error log and
  `run_code` call records. `text` and `value` are typed content and masked unless the tool uses `text` as a
  label (`LABEL_TEXT_TOOLS`); so are bodies, headers, variables, dialog text, fields with a secret name and
  secret URL parameters. A masked value is removed from the error text too. `redactParams` (key names only)
  is for a script's `input`.
- Tool error log: `<AUTODOM_HOME>/logs/tool-errors.log`, `appendToolError`, rotated to `.1` at 1 MiB. Shown
  in the popup's Logs tab.
- Retention: `pruneAudit` deletes daily files older than `AUTODOM_AUDIT_RETENTION_DAYS` (default 90, `0`
  keeps forever) (`server/automation-store.js`); run at bridge start-up and daily (`server/index.js`). Test
  `tests/audit-retention.test.mjs`.
- Each line has `session`, the tag of the session that made the call (`sessionTag`, `server/sessions.js`),
  never its id. `audit_query` counts the lines of other live sessions (`otherSessionEntries`) and never
  returns an id: whoever has one can act as that session.
- Of a call that is not known to be in a normal window only time and tool are written (`_whyNotWrite`): [incognito](../permissions/incognito.md).
- Tool `audit_query`: `server/index.js`.
- Extension log: `appendAudit` / `getAuditLog`, cap `AUDIT_LIMIT = 500`,
  `extension/background/action-gate.js`.

## Connected to

- **owned-by:** bridge (JSONL); service worker (extension log).
- **joins:** [server-tiers](../permissions/server-tiers.md),
  [confirmation-hold](../permissions/confirmation-hold.md), [action-gate](../permissions/action-gate.md).
- **looks-like-but-is-not:** [step-trail](step-trail.md) (screenshots, temporary, not a log).

## If you change this

- **Hits:** what reaches disk: a new tool that types or stores something is masked by default; add it to
  `LABEL_TEXT_TOOLS` only when its `text` is a visible label. Entry fields read by `queryAudit` filters.
  `tests/redact.test.mjs`, `tests/approvals-audit.test.mjs`, `server/test/test-log-privacy.cjs`.
- **Does not hit:** whether a call runs (audit is after the decision).
- **Outside the tree:** users' existing `~/.autodom/audit/*.jsonl` files and anything that parses them. See
  [effects](../../effects/CONTEXT.md).

## Surfaces

| Surface | Role |
|---|---|
| MCP `audit_query` | reads server log |
| popup "Ask before act" | reads extension log |

## See

- Source: `server/automation-store.js`
