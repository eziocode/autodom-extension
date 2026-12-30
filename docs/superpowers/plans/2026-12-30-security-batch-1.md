# Security Batch 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Require a token on the HTTP ports, keep secrets out of logs, enforce domain limits on every call, and never run an unapproved plan.

**Architecture:** Three small server modules (`http-guard.js`, `redact.js`, `domain-policy.js`) hold the rules; `server/index.js` calls them at its existing choke points. The extension enforces domain limits in `_bridgePolicyCheck`, using limits carried on the `TOOL_CALL` frame.

**Tech Stack:** Node 20+, no new dependencies, `node --test`, MV3 service worker.

**Spec:** `docs/superpowers/specs/2026-12-30-security-batch-1-design.md`

## Global Constraints

- No new dependency. New `server/*.js` files join the copied-file lists of the restart and update tests.
- Update the map cards of changed code, then run `map/_tools/index.py` and `links.py`.
- One commit per task, test first.

## Review Focus

- `HTTP://Blocked.test`, a trailing dot, a port: still blocked (Task 4 parity table).
- A page on an allowed site redirects to a blocked one: the next click is refused, `navigate` away works (Task 4).
- A password that a tool error repeats: masked in the error too (Task 3).
- An `AUTODOM_HTTP_TOKEN` of only spaces: treated as unset (Task 1).
- An older worker or extension: worker without limits uses the bridge's; extension without the feature is refused (Task 4).

### Task 1: REST API guard (finding 01)

**Files:** Create `server/http-guard.js`; modify `startHttpApiServer` in `server/index.js`, `server/cli.js`; test `server/test/test-http-guard.cjs` (joins CI).

**Produces:** `createHttpGuard({ token, isAllowedOrigin, validateHost, tokenEquals }) -> { admit(req, res): boolean, authorize(req, res): boolean }`; `readJsonBody(req, { limit }): Promise<object>` (rejects with `status` 400 or 413).

- [ ] Failing test: no token set -> 401 naming `AUTODOM_HTTP_TOKEN`; wrong or `?token=` -> 401; foreign Origin or Host -> 403 and the fake extension sees no call; right token -> 200; unknown tool 404; bad arguments 400; 5 MiB body 413; `/health` 200 with no `*` CORS header.
- [ ] Implement, pass, commit.

### Task 2: MCP over HTTP (finding 10)

**Files:** modify the `mcpHttpServer` block in `server/index.js`; same test file.

- [ ] Failing test: `tools/list` on `/mcp` without a token -> 401, with it -> 200; foreign Origin 403; loopback Origin preflight 204.
- [ ] Implement with the same guard, pass, commit.

### Task 3: Redaction and private logs (finding 03)

**Files:** Create `server/redact.js`; modify `server/automation-store.js` (`appendAudit`, private modes), `server/index.js` (`_logToolError`, log path), `server/codemode/index.js` (call records); test `tests/redact.test.mjs`, extend `server/test/test-server-flush.cjs`.

**Produces:** `redactToolCall(tool, params, error?) -> { params, error }`; `redactParams(value)` stays exported from `automation-store.js`.

- [ ] Failing test: every typed-value field of every tool is masked; labels and selectors stay; nested batch steps; secret URL parameters; error text; file modes; rotation.
- [ ] Implement, pass, commit.

### Task 4: Domain limits (finding 05)

**Files:** Create `server/domain-policy.js`; modify `server/index.js` (worker, broker, primary), `extension/background/action-gate.js` (`domainPolicyBlock`), `service-worker.js` (`_bridgePolicyCheck`, `KEEPALIVE.features`), `workflow-engine.js` (step check); test `tests/domain-policy.test.mjs` (one table run against both copies), `tests/sw-domain-policy.test.mjs`, `server/test/test-domain-policy.cjs` (joins CI).

**Produces:** policy `{ allow: string[], block: string[] }`; frame fields `domains`, `tier`; `KEEPALIVE.features: ["domains"]`.

- [ ] Failing tests, then implement, pass, commit.

### Task 5: Plan approval (finding 19)

**Files:** modify `_requestPlanApproval` in `service-worker.js`, the `PLAN_APPROVAL_REQUEST` handler in `chat-panel.js`; test `tests/sw-plan-approval.test.mjs`.

- [ ] Failing tests: unreachable panel, timeout and render failure all give `approved: false`; approve still works; a scheduled run is not offered `update_plan`.
- [ ] Implement, pass, commit.

### Task 6: Documents and full check

- [ ] README, SECURITY.md, CHANGELOG, map cards; full CI list; every listed tool called once against the real server.
