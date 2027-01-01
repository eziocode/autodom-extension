---
type: process
status: verified
verified: 2026-12-19 @ 2f1ae7b
description: "chrome.alarms fires → workflow, prompt shortcut, or saved script (via bridge) runs in a background tab"
consumes: [../objects/storage/schedules.md, ../objects/storage/workflows-runs.md, ../objects/storage/scripts-coderuns.md]
produces: [../objects/storage/workflows-runs.md, ../objects/storage/scripts-coderuns.md]
---

# scheduled-run

How a schedule fires and what it runs.

## Input → Movement → Output

An alarm `autodom.sched.<id>` fires in the service worker. The scheduler looks up the schedule and runs its
target: a workflow (in the extension), a prompt shortcut (direct AI provider), or a saved Code Mode script
(sent to the bridge as `RUN_SCRIPT`). The outcome becomes the schedule's last status.

## Why this shape

MV3 workers sleep; alarms wake them. Scripts run only where Code Mode lives, the bridge, so a scheduled
script needs an IDE-started bridge and is skipped otherwise.

## Steps

1. `onAlarm` → `fire(id, "schedule")` (`extension/background/scheduler.js`); start-up `reconcile` re-arms
   and fires missed runs once.
2. Wiring `makeScheduler({...runWorkflow: _scheduledWorkflowRun...})`
   (`extension/background/service-worker.js`).
3. Workflow: `_scheduledWorkflowRun` → `runWorkflow`; tab closed after unless `keepTab`.
4. Script: `_scheduledScriptRun` → `RUN_SCRIPT` → `_handleRunScript` (`server/index.js`) →
   `_runSavedScriptUnattended` (the run's client id is bound to the browser that sent `RUN_SCRIPT`,
   released when the run ends) → `RUN_SCRIPT_RESULT`. Its calls say `unattended`: never in incognito unless the
   script asks for it.

## If you change this

- **Hits:** alarm names; runner client id / tab isolation; `tests/scheduler.test.mjs`.
- **Does not hit:** MCP clients (no client is in the loop).

## Surfaces

| Surface | Role |
|---|---|
| user | creates schedules |
| browser | must be open |

## See

- Objects: [schedules](../objects/storage/schedules.md)
- Source: `extension/background/scheduler.js`
