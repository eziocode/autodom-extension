# Security Batch 2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Held actions run only on the user's approval, and cookie, fetch and file tools have limits.

**Architecture:** `server/tool-tiers.js`, `server/approvals.js` and `server/file-access.js` hold the rules; `server/index.js` calls them at the existing choke points. The extension judges sites in `_bridgePolicyCheck` and shows approvals in its popup.

**Tech Stack:** Node 20+, no new dependencies, `node --test`, MV3 service worker.

**Spec:** `docs/superpowers/specs/2026-12-30-security-batch-2-design.md`

## Global Constraints

- No new dependency or extension permission. New `server/*.js` files join the copied-file lists of the restart and update tests.
- Update the map cards of changed code, then run `map/_tools/index.py` and `links.py`.
- One commit per task, test first.

## Review Focus

- The agent opens the popup page in a tab and clicks Approve: refused, because the sender has a tab (Task 2).
- Two IDE sessions have a hold at the same time: each answer reaches its own session (Task 2).
- The user approves after `confirm_action` gave up waiting: the next `confirm_action` runs it once (Task 2).
- An upload path that is a symlink to a key file, or `..` out of an allowed folder: refused (Task 4).
- `get_cookies` for a sibling subdomain of the current site: asks once, then not again in that session (Task 3).

### Task 1: One risk table (24)

**Files:** Create `server/tool-tiers.js`, `extension/background/tool-tiers.js`; modify `server/index.js`, `action-gate.js`, `service-worker.js` (importScripts); test `tests/tool-tiers.test.mjs`.

**Produces:** `getToolTier(tool, params) -> "read"|"write"|"destructive"`; `toolRisk(tool, params) -> "read"|"debug-read"|"write"|"destructive"`; `globalThis.AutoDOMToolTiers` with the same two.

- [ ] Failing test: the shared blocks are identical; every registered tool is listed; both sides give the same tier for every tool and for the parameter-dependent cases; `open_new_tab`, `set_cookie`, `upload_file` are held in confirm mode; `page.eval` is held in confirm mode.
- [ ] Implement, pass, commit.

### Task 2: Approval only from the user (04)

**Files:** Create `server/approvals.js`, `extension/background/approvals.js`, `extension/popup/approvals.js`; modify `server/index.js`, `service-worker.js`, `popup.html/js/css`; tests `tests/approvals.test.mjs`, `tests/sw-approvals.test.mjs`, `server/test/test-approvals.cjs` (joins CI).

**Produces:** `createApprovals({ ttlMs, now }) -> { hold(entry), get(id), decide(id, approved), wait(id, { ms, signal }), take(id), drop(id), list() }`; frames `APPROVAL_REQUEST`, `APPROVAL_DONE`, `APPROVAL_DECISION`, `INTERNAL_APPROVAL`; `KEEPALIVE.features` gains `"approvals"`.

- [ ] Failing test: `confirm_action` alone never runs the call; approve in the browser runs it once with the held parameters; reject, expiry and no browser do not run it; a decision from a worker socket is ignored; a worker behind the broker gets its own answer; the worker accepts the popup only.
- [ ] Implement, pass, commit.

### Task 3: Other sites' data (07)

**Files:** modify `action-gate.js` (`siteDataNeed`, target of URL tools), `service-worker.js` (`_bridgePolicyCheck`, `_adminPolicyBlock`, `toolGetCookies`, raw fetch), `server/domain-policy.js` and its copy, tool schemas in `server/index.js`; tests `tests/site-data.test.mjs`, `tests/sw-site-data.test.mjs`.

**Produces:** `siteDataNeed(tool, params, pageUrl) -> null | { host, why }`.

- [ ] Failing test: values hidden by default; `values:true` and another site ask; approval is remembered per client and host and forgotten at the end of the session; `credentials:"omit"` does not ask; blocklists stop reads of a blocked URL and a redirect to one.
- [ ] Implement, pass, commit.

### Task 4: Uploads (06)

**Files:** Create `server/file-access.js`; modify `server/index.js` (`callExtensionTool` pre-check, batch steps), `service-worker.js`; tests `tests/file-access.test.mjs`, `tests/sw-upload.test.mjs`.

**Produces:** `allowedFolders({ env, home, cwd, tmp, appHome }) -> string[]`; `readableFile(path, folders) -> Promise<string>`; `writableFile(path, folders, { overwrite }) -> Promise<string>`; both reject with a message that names the rule and `AUTODOM_FILE_DIRS`.

- [ ] Failing test: outside folder, symlink out, `..`, hidden segment, key names, folder instead of file are refused; a normal file passes as its real path; every upload asks; a batch cannot contain one unasked.
- [ ] Implement, pass, commit.

### Task 5: Exports and imports (15)

**Files:** modify `server/automation-store.js`, `server/har-export.js`, `server/index.js`; tests in `tests/file-access.test.mjs`, `tests/har-export.test.mjs`, `tests/approvals-audit.test.mjs`.

- [ ] Failing test: exports outside the folders, over an existing file, through a symlink or into a hidden folder are refused; modes are 0600; imports follow the same folders.
- [ ] Implement, pass, commit.

### Task 6: Documents and full check

- [ ] `SECURITY.md`, `README.md`, `docs/WORKFLOWS.md`, `skills/autodom/SKILL.md`, guide text, `CHANGELOG.md`, map cards.
- [ ] Unit and process suites; every tool in Google Chrome on `main` and on the branch, with each difference explained.
