---
type: object
cluster: storage
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
title: "Saved scripts and code runs"
description: "~/.autodom/scripts (only copy) and runs/ (newest 50 run records, replay files while paused)"
entity: ../../../server/automation-store.js
---

# Saved scripts and code runs

Code Mode's disk store in `server/automation-store.js`: saved scripts (`script_save`) and
`run_code` run records, under `~/.autodom` (`AUTODOM_HOME` overrides).

## Why this shape

Scripts run in the bridge, so the server is their only home (unlike workflows). Run records let
`run_list` / `run_get` show what happened; a replay file lets a paused run resume after the
bridge restarts. Writes are temp-then-rename, mode 0600.

## Shape

- Layout: `server/automation-store.js:1-16`; `autodomHome`, `:26`; id rule `SAFE_ID` 1–80 of
  `[A-Za-z0-9_-]`, `:30`.
- Scripts: `saveScriptFile` (`:64`, 0600, atomic), `readScriptFile` (`:75`), `listScriptFiles`
  (`:90`), `deleteScriptFile` (`:109`).
- Runs: `CODE_RUNS_KEEP = 50` (`:120`), `saveCodeRun` (`:130`), replay files
  `saveCodeRunReplay` / `readCodeRunReplay` / `deleteCodeRunReplay` (`:145-164`),
  `listCodeRuns` (`:198`), `pruneCodeRuns` (`:214`).
- Tools: `script_save` (`server/index.js:10458`), `script_list` (`:10532`), `run_list` (`:12374`).

## Connected to

- **owns:** script files, code run records.
- **owned-by:** bridge process.
- **joins:** [code-mode](../tools/code-mode.md); [schedules](schedules.md) (scheduled
  scripts run via `RUN_SCRIPT`).
- **looks-like-but-is-not:** [workflows-runs](workflows-runs.md) (extension-owned, step
  replay, no LLM); the removed popup Scripts tab (see `AUTOMATION.md`).

## If you change this

- **Hits:** script / run JSON shape (no version field seen); `tests/script-save-policy.test.mjs`,
  `tests/codemode.test.mjs`.
- **Does not hit:** `chrome.storage`.
- **Outside the tree:** users' existing `~/.autodom/scripts` and `runs` files. See [effects](../../effects/CONTEXT.md).

## Surfaces

| Surface | Role |
|---|---|
| MCP clients | save, list, run |
| scheduler (via bridge) | runs unattended |

## See

- Source: `server/automation-store.js:64`
