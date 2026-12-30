# Security Batch 5 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Page text cannot steer a CLI, less data leaves the machine, updates carry the maintainer's signature.

**Architecture:** `server/cli-args.js` builds every CLI's arguments; `server/update-signature.js` signs and checks; `scripts/pack-crx.mjs`, `scripts/release-key.mjs` and `scripts/sign-release.mjs` are the maintainer's tools. The rest are small changes where the code is.

**Tech Stack:** `node:crypto`, `node --test`, GitHub Actions. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-30-security-batch-5-design.md`

## Global Constraints

- No new dependency or extension permission. No test uses a real AI account, a real key or the network.
- Every test loads `tests/helpers/isolate.cjs` first.
- One commit per task, failing test first; map cards change with the code.

## Review Focus

- A prompt over 1 MB, and one with quotes and line breaks, arrives whole on stdin (Task 1).
- A user who set `--allow-all-tools` or a sandbox in "extra arguments" keeps it (Task 1).
- A client that parses the first content block as JSON still can (Task 3).
- A local page (`file:`) opens for a developer who allowed file access, and says what to switch on otherwise (Task 4).
- A signature by the right key over an older version does not downgrade an install (Task 6).

### Task 1: What a chat CLI may do, and how it gets the prompt
**Files:** create `server/cli-args.js`; modify `server/index.js`; test `tests/cli-args.test.mjs`, `server/test/test-chat-cli.cjs`.
**Produces:** `cliArguments({kind, extraArgs, modelArgs, jsonArgs, isolationArgs, chatMcp, plannerOnly}) -> {args, stdin: true}`.
- [ ] Failing tests, implement, try each installed CLI against a local fake provider, commit.

### Task 2: Logs
**Files:** modify `server/index.js`, `server/broker-spawn.js`, `server/native-host.js`; test `server/test/test-log-privacy.cjs`.
- [ ] Failing tests: no prompt, page text or argument list in the output; modes 0600; an older, wider log is narrowed. Implement, commit.

### Task 3: Page text is data
**Files:** modify `server/index.js`, `server/guide.js`, `server/site-memory.js`; test `tests/page-text-note.test.mjs`.
- [ ] Failing tests: the instructions; the note on tools that return page text and on no other; first block unchanged; scripts see plain values; notes labelled. Implement, measure the tokens, commit.

### Task 4: Tabs, addresses, recorder
**Files:** modify `service-worker.js`, `providers.js`, `action-gate.js`, `server/index.js`; test `tests/sw-addresses.test.mjs`, `tests/sw-provider-data.test.mjs`, `tests/sw-action-recorder.test.mjs`.
- [ ] Failing tests, implement, commit one by one.

### Task 5: Release jobs
**Files:** create `scripts/pack-crx.mjs`; modify `release.yml`, `build.yml`; test `tests/pack-crx.test.mjs`, `tests/release-workflow.test.mjs`.
- [ ] Failing tests: the CRX verifies and has the extension's ID; the job that holds the key installs nothing; rights are read-only unless needed. Compare with a CRX packed by Chrome. Commit.

### Task 6: Signed updates
**Files:** create `server/update-signature.js`, `server/update-keys.json`, `scripts/release-key.mjs`, `scripts/sign-release.mjs`; modify `server/index.js`, `server/update-utils.js`, `scripts/update-unpacked.mjs`; test `tests/update-signature.test.mjs`, `tests/sign-release.test.mjs`, `server/test/test-server-self-update.cjs`, `test-owned-folder-update.cjs`.
**Produces:** `signUpdate(payload, privateKey) -> doc`; `verifyUpdate(doc, keys) -> payload`, throws; `gitUpdateToTag(root, version, runGit, {commit})`.
- [ ] Failing tests, implement, commit.

### Task 7: Dependencies, documents, full check
- [ ] The two advisories; permission table; `SECURITY.md`, `UPDATES.md`, `RELEASE-SIGNING.md`, `CHANGELOG.md`, map; unit and process suites; every tool in Chrome against `main`.
