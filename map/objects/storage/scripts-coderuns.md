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

Code Mode's disk store in `server/automation-store.js`: saved scripts (`script_save`) and `run_code` run
records, under `~/.autodom` (`AUTODOM_HOME` overrides).

## Why this shape

Scripts run in the bridge, so the server is their only home (unlike workflows). Run records let `run_list` /
`run_get` show what happened; a replay file lets a paused run resume after the bridge restarts. Writes are
temp-then-rename, mode 0600.

## Shape

- Layout: `server/automation-store.js`; `autodomHome`; id rule `SAFE_ID` 1–80 of `[A-Za-z0-9_-]`.
- Scripts: `saveScriptFile` (0600, atomic), `readScriptFile`, `listScriptFiles`, `deleteScriptFile`.
- Runs: `CODE_RUNS_KEEP = 50`, `saveCodeRun`, replay files `saveCodeRunReplay` / `readCodeRunReplay` /
  `deleteCodeRunReplay`, `listCodeRuns`, `pruneCodeRuns`.
- `run_code {resume}` takes only a record that says "paused" and `resumable`, with its replay file. One that says
  "running" (`_markGoingOn`, `server/index.js`), or has a call that was running, answers that the last call may
  or may not have been done.
- A run record carries `session`, a tag (none for a schedule or in single mode), from the start of the run.
  While that session is live, `run_get`, `run_list`, `run_undo`, `run_cancel` and `run_code {resume}` of
  another answer as if there were no such run (`_mayUseCodeRun`, `server/index.js`); the id is never in a
  reply. `finish_session` stops its session's running and paused scripts (`cancelSession` in
  `server/codemode/index.js`).
- Before a paused run goes on, and before its approved call is made, the record says "running" and the replay file
  is gone (`_markGoingOn`): after a crash nothing can be done twice.
  Until the next hold nothing writes "paused" (`goingOn` in `server/codemode/index.js`). `tests/run-record-crash.test.mjs`.
- No record of a session in incognito; one of a session not known yet waits in memory (`_unsavedRuns`): [incognito](../permissions/incognito.md).
- Tools: `script_save` (`server/index.js`), `script_list`, `run_list`.

## Connected to

- **owns:** script files, code run records.
- **owned-by:** bridge process.
- **joins:** [code-mode](../tools/code-mode.md); [schedules](schedules.md) (scheduled scripts run via
  `RUN_SCRIPT`).
- **looks-like-but-is-not:** [workflows-runs](workflows-runs.md) (extension-owned, step replay, no LLM); the
  removed popup Scripts tab (see `AUTOMATION.md`).

## If you change this

- **Hits:** script / run JSON shape (no version field seen); `tests/script-save-policy.test.mjs`,
  `tests/codemode.test.mjs`, `tests/run-record-crash.test.mjs`.
- **Does not hit:** `chrome.storage`.
- **Outside the tree:** users' existing `~/.autodom/scripts` and `runs` files. See
  [effects](../../effects/CONTEXT.md).

## Surfaces

| Surface | Role |
|---|---|
| MCP clients | save, list, run |
| scheduler (via bridge) | runs unattended |

## See

- Source: `server/automation-store.js`
