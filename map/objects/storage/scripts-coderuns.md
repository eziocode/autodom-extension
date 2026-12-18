---
type: object
cluster: storage
universe: live
status: verified
verified: 2026-12-19 @ 7167b66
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

- Layout: `server/automation-store.js:1-15`; `autodomHome`, `:22`; id rule `SAFE_ID` 1–80 of
  `[A-Za-z0-9_-]`, `:26`.
- Scripts: `saveScriptFile` (`:60`, 0600, atomic), `readScriptFile` (`:71`), `listScriptFiles`
  (`:86`), `deleteScriptFile` (`:105`).
- Runs: `CODE_RUNS_KEEP = 50` (`:116`), `saveCodeRun` (`:126`), replay files
  `saveCodeRunReplay` / `readCodeRunReplay` / `deleteCodeRunReplay` (`:141-160`),
  `listCodeRuns` (`:194`), `pruneCodeRuns` (`:210`).
- Tools: `script_save` (`server/index.js:10232`), `script_list` (`:10306`), `run_list` (`:12148`).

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

- Source: `server/automation-store.js:60`
