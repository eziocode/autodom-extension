---
type: object
cluster: storage
universe: live
status: verified
verified: 2026-12-05 @ cc7daaf
title: "Schedules and shortcuts"
description: "chrome.alarms per schedule running a workflow, a prompt shortcut or a saved script"
entity: ../../../extension/background/scheduler.js
---

# Schedules and shortcuts

`AutoDOMScheduler` (`extension/background/scheduler.js`): timed runs, plus "shortcuts" (named
prompts exposed as `/<name>` in chat).

## Why this shape

MV3 service workers sleep, so each enabled schedule owns one `chrome.alarms` alarm set to its next
fire time. Alarms fire only while the browser is open; a missed run fires once at start-up
(`catchUp`) instead of once per missed slot (`extension/background/scheduler.js:1-21`).

## Shape

- Keys `autodom.schedules`, `autodom.shortcuts`; alarm prefix `autodom.sched.`; minimum every
  1 min: `extension/background/scheduler.js:24-27`.
- Specs: every N min, daily `HH:MM`, weekly `{days, time}`; `nextFireTime` (`:39`).
- `makeScheduler` (`:116`), `onAlarm` (`:290`); wired in SW
  `extension/background/service-worker.js:7140-7146`.
- Runners: workflow `_scheduledWorkflowRun` (`:7045`, background tab, closed unless `keepTab`);
  prompt shortcut (needs a direct AI provider); saved script `_scheduledScriptRun` (`:7092`)
  sends `RUN_SCRIPT` to the bridge and is skipped if no bridge is connected, waits up to 330 s.
- Server side: `_handleRunScript` (`server/index.js:4784`, extension socket only).

## Connected to

- **owned-by:** service worker.
- **joins:** [workflows-runs](workflows-runs.md); [scripts-coderuns](scripts-coderuns.md);
  [tab-isolation](tab-isolation.md) (runner client id); [action-gate](../permissions/action-gate.md)
  (schedule batch steps get bridge-style checks).
- **looks-like-but-is-not:** server-side cron (none exists; schedules need the browser open).

## If you change this

- **Hits:** alarm naming (orphan alarms on rename); `tests/scheduler.test.mjs`.
- **Does not hit:** workflow or script formats.

## Surfaces

| Surface | Role |
|---|---|
| popup / chat | create, edit |
| MCP `schedule_*` tools | create, list, update, delete |

## See

- Source: `extension/background/scheduler.js:116`
