# Security Batch 4 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The browser and the server prove themselves to each other, and the secret behind it ends.

**Architecture:** `server/link-auth.js` holds the token, the proofs and the files; `server/index.js` and `server/native-host.js` use it. `extension/background/link-proof.js` is the extension's half, a small state machine without `chrome.*`; `service-worker.js` drives it.

**Tech Stack:** Node `crypto`, `ws`, MV3 service worker, `node --test`. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-30-security-batch-4-design.md`

## Global Constraints

- No new dependency or extension permission. Same message names as `feat/firefox-support`.
- Challenge, proof and token go into no log and no error text.
- Every test loads `tests/helpers/isolate.cjs` first and stays in its folder. Chrome runs use a throwaway profile; the helper is registered inside that profile only.
- A new server file joins the copied-file lists of the restart and update tests.
- Map cards change with the code; one commit per task, test first.

## Review Focus

- The browser's helper and the IDE's server have different `TMPDIR`: they still link (Task 1).
- The server restarts or updates while linked: the browser links again without the user (Tasks 2, 3).
- Two users' servers on one port: the browser refuses the foreign one and says why (Task 2).
- An old extension that stays old after a reload is not reloaded in a loop (Task 3).
- `autodom revoke` during a running call: the call ends with an error, the next one works (Task 4).

### Task 1: Token, proofs and files

**Files:** Create `server/link-auth.js`; modify `server/index.js`, `server/bridge-client.js`, `server/native-host.js`; test `tests/link-auth.test.mjs`, `tests/native-host.test.mjs`.

**Produces:** `linkProof(token, role, {port, origin, challenge}) -> hex|null`; `createToken({fixed, now, lifeMs, graceMs}) -> {current(), matches(t), proves(role, facts, proof), rotate({grace})}`; `writeLinkFile(port, data)`, `readBridgeSecret(port) -> {pid, port, token}|null`, `readOwnFile(path) -> string|null`; helper command `link-token {port, challenge, mine} -> {proof, expect}`.

- [ ] Failing tests: a proof differs by role, port, origin and challenge; malformed input gives none; a rotated token is accepted for the grace time only; a fixed one does not rotate; linked, foreign-owned and group-writable files are ignored; the helper refuses the command line, another extension's origin and a dead server.
- [ ] Implement, pass, commit.

### Task 2: Both sides prove themselves

**Files:** Create `extension/background/link-proof.js`; modify `server/index.js`, `service-worker.js`; test `tests/link-proof.test.mjs`, `tests/sw-link-proof.test.mjs`, `server/test/test-link-proof.cjs`, `server/test/test-wsauth.mjs`; helpers `bridge-harness.cjs`, `fake-bridge.mjs`, `sw-harness.mjs`, `tests/e2e/chrome.mjs`.

- [ ] Failing tests: an Origin alone links nothing and gets no tool call; a wrong, repeated or late proof closes the socket; a wrong Host is refused; the extension runs nothing before `LINK_OK` and closes on a wrong one; with the right proofs everything works as before.
- [ ] Implement, pass, check with a real Chrome and the real helper, commit.

### Task 3: Self-repair

- [ ] Failing tests: no challenge → no KEEPALIVE, only status and update messages, tool calls ignored; a server that updates itself is linked afterwards; an old extension is told to reload once, then refused; no helper → "Set up AutoDOM".
- [ ] Implement, pass, try both ways against the released 8.6.2, commit.

### Task 4: Header only, expiry, revoke

**Files:** modify `server/index.js`, `server/bridge-client.js`, `server/native-host.js`, `server/setup/cli.js`, `launcher/autodom.mjs`; test `server/test/test-link-proof.cjs`, `tests/setup-cli.test.mjs`.

**Produces:** `BRIDGE_REVOKE` → `BRIDGE_REVOKE_RESULT {ok, browsers, clients}`, accepted from token holders only; `revokeBridge(port)`; `autodom revoke`.

- [ ] Failing tests: a token in the URL is refused; after the life time a new token is in both files, old links stay, the old token stops after the grace time; revoke closes every link, workers and browser are back by themselves, the old token is dead at once.
- [ ] Implement, pass, commit.

### Task 5: Documents and full check

- [ ] `SECURITY.md`, `README.md`, `CHANGELOG.md`, `INSTALL.md` where they describe the link, map cards.
- [ ] Unit and process suites; every tool in Google Chrome against `main`; the side-panel scenarios.
