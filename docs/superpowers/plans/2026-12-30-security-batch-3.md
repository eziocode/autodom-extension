# Security Batch 3 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Web pages cannot see or use AutoDOM's interface, and password values do not reach agents.

**Architecture:** The chat runs in the side panel only; a small content script keeps the indicator. `extension/background/senders.js` holds the message table and `extension/background/secret-fields.js` the result pass; `service-worker.js` calls both at one place each.

**Tech Stack:** No new dependencies, `node --test`, MV3 service worker.

**Spec:** `docs/superpowers/specs/2026-12-30-security-batch-3-design.md`

## Global Constraints

- No new dependency or extension permission.
- The Firefox and session-isolation branches edit `service-worker.js`: keep edits local.
- Update the map cards of changed code, then run `map/_tools/index.py` and `links.py`.
- One commit per task, test first.

## Review Focus

- A chat run started in the side panel while the user looks at another tab: the indicator is there and Stop works (Task 1).
- A run survives a page reload: the indicator comes back (Task 1).
- The settings page inside the side panel still loads and saves with the new CSP (Tasks 2, 3).
- A password field switched to visible text by the site's "show" button is still hidden (Task 4).
- A page whose password is a common word: other text on the page is not altered (Task 4).

### Task 1: The chat leaves web pages (02, 18)

**Files:** Create `extension/content/run-indicator.js`; modify `chat-panel.js`, `chat-panel.css`, `service-worker.js`, `manifest.json`; delete `tests/chat-panel-reload.test.mjs`; test `tests/sw-chat-surface.test.mjs`, `tests/run-indicator.test.mjs`.

- [ ] Failing test: a loading tab gets no chat code; both shortcuts open the side panel, L also focuses the prompt; prompts never go to a tab; the indicator is in a closed root, follows the run state and the setting, stops only on a trusted click; old `sessionStorage` keys are removed.
- [ ] Implement, pass, commit.

### Task 2: Framing (16)

**Files:** modify `manifest.json`; test `tests/manifest-security.test.mjs`.

- [ ] Failing test: no `popup/*` or `sidepanel/*` in `web_accessible_resources`; the CSP has `script-src 'self'`, `object-src 'none'`, `base-uri 'none'` and `frame-ancestors 'self'`.
- [ ] Implement, check in Chrome that a page cannot frame them and the side panel still shows the settings, commit.

### Task 3: Senders (17)

**Files:** Create `extension/background/senders.js`; modify `service-worker.js`; test `tests/senders.test.mjs`.

**Produces:** `senderKind(sender, { extensionId, root }) -> "panel"|"offscreen"|"page"|null`; `mayHandle(type, kind) -> boolean`.

- [ ] Failing test: every type the worker handles is listed; each type is refused from the kinds that do not need it; an unlisted type and another extension are refused; existing panel and settings messages still work.
- [ ] Implement, pass, commit.

### Task 4: Password values (11)

**Files:** Create `extension/background/secret-fields.js`; modify `service-worker.js` (`_runToolHandler`); test `tests/secret-fields.test.mjs`.

**Produces:** `hideValues(result, secrets) -> result`; page function `collectSecrets() -> string[]`.

- [ ] Failing test: each read tool that returns a value; HTML attributes; frames and shadow roots; a common-word password leaves other text alone; empty fields; results without strings cost no page call.
- [ ] Implement, measure the added time per call in Chrome, commit.

### Task 5: Documents and full check

- [ ] `SECURITY.md`, `README.md`, `docs/WORKFLOWS.md`, `CHANGELOG.md`, map cards.
- [ ] Unit and process suites; every tool in Google Chrome against `main`; the side panel, both shortcuts, the settings page and the indicator in Chrome.
