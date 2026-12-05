---
type: object
cluster: permissions
universe: live
status: verified
verified: 2026-12-05 @ cc7daaf
title: "Server tool tiers and domain guardrails"
description: "TOOL_TIERS risk levels and allow/block domain lists, checked before a call leaves the server"
entity: ../../../server/index.js
---

# Server tool tiers and domain guardrails

The bridge's own risk label for every MCP tool (`read` / `write` / `destructive`, map `TOOL_TIERS`)
and the operator's domain allow/block lists that gate non-read calls.

## Why this shape

The server must decide before the call reaches the browser, without asking the extension:
confirm mode and the domain lists are operator settings (env / CLI), not user settings. Unknown
tools default to `write`, so a new tool is never silently treated as read-only.

## Shape

- `TOOL_TIERS` Map, ~165 entries (82 read, 56 write, 27 destructive): `server/index.js:999`.
- `getToolTier(tool, params)`: parameter-aware for `fetch_page_source` / `browser_fetch_raw`
  (GET/HEAD = read), `network_rules`, `iframe_interact` / `shadow_interact`, `browser_tabs`;
  else `TOOL_TIERS.get(tool) || "write"`: `server/index.js:1173-1191`.
- `ALLOWED_DOMAINS` / `BLOCKED_DOMAINS` from `AUTODOM_ALLOWED_DOMAINS` / `--allowed-domains`
  and `AUTODOM_BLOCKED_DOMAINS` / `--blocked-domains`: `server/index.js:576-591`.
- `isDomainAllowed(domain, tier)`: read always passes, no domain passes, blocklist before
  allowlist, subdomains match: `server/index.js:851-884`.
- Applied in `callExtensionTool` for non-read tiers: `server/index.js:5205-5251`. Only
  `navigate` and the raw-fetch tools supply a domain; for every other tool `checkDomain` is null,
  so the lists do not apply to them (comment at `:5235-5236`).
- Same checks on the primary for proxied calls: `server/index.js:3863-3892`.
- `get_tool_tiers` MCP tool exposes the map (tier `read`, `server/index.js:1003`).

## Connected to

- **owns:** the server tier vocabulary `read` / `write` / `destructive`.
- **owned-by:** the bridge process ([bridge-roles](../bridge/bridge-roles.md)).
- **joins:** [confirmation-hold](confirmation-hold.md) (destructive + confirm mode holds the call);
  [audit-log](../storage/audit-log.md) (`_auditToolCall` records tier per call).
- **looks-like-but-is-not:** [action-gate](action-gate.md) `classify` / `tierOf`: a second,
  separate tier table in the extension with different names (`safe-read`, `debug-read`,
  `mutating`, `destructive`). A third copy, `TIERS` in
  `extension/background/workflow-engine.js:3454`, is exported as `AutoDOMWorkflow.tiers` but no
  reader exists in `extension/` or `tests/` at cc7daaf (ghost).

## If you change this

- **Hits:** adding a tool: add it here AND to `ActionGate` sets
  (`extension/background/action-gate.js:46` onward), or each side falls back to its own default
  (`write` / `mutating`). Confirm-mode behaviour for any tool moved to or from `destructive`.
  Audit entries (read tools are skipped unless `AUTODOM_AUDIT=all`, `server/index.js:826`).
  Tests: `tests/tool-contract.test.mjs`, `tests/permission-gating.test.mjs`.
- **Does not hit:** user approval rules (`approval_rules`) — those use `ActionGate.tierOf`, not
  this map. Enterprise `blockedUrlPatterns` — enforced in the extension only.

## Surfaces

| Surface | Role |
|---|---|
| IDE agent (MCP client) | reads via `get_tool_tiers`; gets `blocked: true` results |
| operator (env / CLI flags) | writes domain lists and confirm mode |
| extension | none (never sees these lists) |

## See

- Source: `server/index.js:999`
