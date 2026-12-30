---
type: object
cluster: permissions
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
title: "Server tool tiers and domain guardrails"
description: "TOOL_TIERS risk levels and allow/block domain lists, checked on the server and against the tab's page"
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

- `TOOL_TIERS` Map, ~165 entries (82 read, 56 write, 27 destructive): `server/index.js:1230`.
- `getToolTier(tool, params)`: parameter-aware for `fetch_page_source` / `browser_fetch_raw`
  (GET/HEAD = read), `network_rules`, `iframe_interact` / `shadow_interact`, `browser_tabs`;
  else `TOOL_TIERS.get(tool) || "write"`: `server/index.js:1408-1426`.
- Domain limits: `DOMAIN_LIMITS` (`server/index.js:619`) from `AUTODOM_ALLOWED_DOMAINS` /
  `--allowed-domains` and `AUTODOM_BLOCKED_DOMAINS` / `--blocked-domains`. Rules in
  `server/domain-policy.js`: `limitTarget` (what a tool is judged by: `url`, `tab`, `steps`,
  `none`) and `checkCall`. Read tier always passes; blocklist before allowlist; subdomains match;
  an allowlist with no usable entry allows nothing.
- The server judges explicit targets, `_domainRefusal` (`server/index.js:967`), on the
  worker, on the broker (`_runInternalProxyCall`) and on the primary. The page in the tab is
  judged by the extension: the limits travel on the frame (`domains`, `tier`) and
  `_domainLimitBlock` checks them (`extension/background/service-worker.js:13611`), batch steps
  included; `_workflowStepGuard` (`:13622`) checks workflow steps.
- Each client is held to its own limits: a worker always sends its `domains`, even empty; only a
  frame without the field (an older worker) gets the broker's. A browser whose `KEEPALIVE`
  does not list the feature `domains` is refused calls that need the tab check.
- `get_tool_tiers` MCP tool exposes the map (tier `read`, `server/index.js:1234`).

## Connected to

- **owns:** the server tier vocabulary `read` / `write` / `destructive`.
- **owned-by:** the bridge process ([bridge-roles](../bridge/bridge-roles.md)).
- **joins:** [confirmation-hold](confirmation-hold.md) (destructive + confirm mode holds the call);
  [audit-log](../storage/audit-log.md) (`_auditToolCall` records tier per call).
- **looks-like-but-is-not:** [action-gate](action-gate.md) `classify` / `tierOf`: a second,
  separate tier table in the extension with different names (`safe-read`, `debug-read`,
  `mutating`, `destructive`).

## If you change this

- **Hits:** adding a tool: add it here AND to `ActionGate` sets
  (`extension/background/action-gate.js:46` onward), or each side falls back to its own default
  (`write` / `mutating`). Confirm-mode behaviour for any tool moved to or from `destructive`.
  Audit entries (read tools are skipped unless `AUTODOM_AUDIT=all`, `server/index.js:939`).
  A tool that does not act on the page in the tab: add it to `NO_CHECK_TOOLS` or `URL_TOOLS` in
  `server/domain-policy.js` AND in `extension/background/action-gate.js` (kept identical).
  Tests: `tests/tool-contract.test.mjs`, `tests/permission-gating.test.mjs`,
  `tests/domain-policy.test.mjs`, `tests/sw-domain-policy.test.mjs`,
  `server/test/test-domain-policy.cjs`.
- **Does not hit:** user approval rules (`approval_rules`) — those use `ActionGate.tierOf`, not
  this map. Enterprise `blockedUrlPatterns` — enforced in the extension only.

## Surfaces

| Surface | Role |
|---|---|
| IDE agent (MCP client) | reads via `get_tool_tiers`; gets `blocked: true` results |
| operator (env / CLI flags) | writes domain lists and confirm mode |
| extension | checks the lists against the page in the tab |

## See

- Source: `server/index.js:1230`
