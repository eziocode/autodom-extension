---
type: object
cluster: storage
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
title: "Workflows and runs"
description: "Taught tasks in chrome.storage (source of truth), one-way mirror to ~/.autodom/workflows"
entity: ../../../extension/background/workflow-engine.js
---

# Workflows and runs

"Teach a task" / "Routine" in the UI = a workflow in `AutoDOMWorkflow`
(`extension/background/workflow-engine.js`): ordered steps whose targets are locator bundles,
replayed without an LLM and self-healed when the page changes.

## Why this shape

Record once, replay deterministically. Each target stores many locator strategies (testid, id,
role+name, label, text, css, xpath, bbox, shadow path) tried most- to least-stable; a heal writes
the winning locator back so the next run is deterministic again
(`extension/background/workflow-engine.js:1-12`). The extension owns the data so workflows run
with no bridge; the disk mirror exists so routines can be reviewed and checked into git.

## Shape

- Keys in `chrome.storage.local`: `autodom.workflows`, `autodom.workflowRuns` (cap from flag
  `runHistoryLimit`, hard max 200), `autodom.wf.recording`, `autodom.wf.lastDraft`,
  `autodom.runUndo` (20 runs), `autodom.codeRunUndo`: `extension/background/workflow-engine.js:1966-1973`.
- `autodom.codeRunUndo` is written by `_withUndoCapture` in `extension/background/service-worker.js`,
  one step per tool call of a script. When a dialog interrupts the call, the step keeps what was read
  before it, and gets the fields' previous values once the dialog is answered; what the page did after
  the dialog opened is not recorded.
- Secrets: typed passwords become `secret` variables with empty defaults
  (`:42`, `:1458-1504`); exports print `<secret>` / env var names.
- Engine: `recordStart` (`:2261`), `recordStop` (`:2309`), `healStep` (`:2562`),
  `runWorkflow` (`:2831`), `wfSave` (`:3022`), `hydrate` (`:2213`).
- `run_cancel` ends a run within about a second, also in the middle of a step: every wait of a run goes
  through `unlessCancelled`. A step asks the worker right before it acts in the page (`AUTODOM_WF_ACT`,
  answered by `mayAct`), healed ones too, so a cancelled run never acts late, and a step that did act is
  reported as done with its undo data even when a dialog keeps the page from answering. An element that
  the page took away during the question is looked for again, and asked about again (`askToAct`);
  from then on a hidden one is not used, and the step ends in `notFound`.
- While the user has the tab (`pauseRuns`) that question is answered with no as well. A step that has not
  acted by then, or whose time ran out meanwhile, is neither failed nor healed: it is done again from its
  start once the tab is handed back (`heldBack`). One that had acted is not repeated.
- When the page goes away in the middle of a step, the step goes on in the new page only if it had not
  asked yet (`actInPage`, `execLib`). After its yes nobody knows whether it acted: the step fails with
  "It is not known whether this step acted", and is neither repeated nor healed. A field that `run_undo`
  puts back has no such question; it is tried again only when the browser says the call never ran.
- Disk mirror (one-way, extension → server): SW sends `WORKFLOW_MIRROR`
  (`extension/background/service-worker.js:7316`) → `_handleWorkflowMirror`
  (`server/index.js:5371`, extension socket only) → `saveWorkflowFile` writes
  `~/.autodom/workflows/<id>.json` without `lastRun` (`server/automation-store.js:34-44`).
  MCP saves mirror via `_mirrorWorkflow` (`server/index.js:12238`).
- Back from disk only on explicit import: `workflow_save {path}` → `readRoutineFile`
  (`server/index.js:12291`, `server/automation-store.js:233`), only from the folders in
  `server/file-access.js`.

## Connected to

- **owns:** workflow definitions, run history, undo data.
- **owned-by:** service worker.
- **joins:** [schedules](schedules.md) (scheduled runs); [tab-isolation](tab-isolation.md)
  (runs open background tabs); [feature-flags](feature-flags.md) (`visionHeal`,
  `defaultRunMode`, `runHistoryLimit`, `parallelConcurrency`).
- **looks-like-but-is-not:** session recording (`start_recording`), HAR, saved Code Mode
  scripts ([scripts-coderuns](scripts-coderuns.md)).

## If you change this

- **Hits:** workflow JSON shape → disk mirror, exports (`toPlaywright`, `toMarkdown`),
  `parseRoutine`, saved workflows of every user (no migration layer seen); page library
  `VERSION` (`:40`) when page-side code changes; tests `tests/workflow-*.test.mjs`,
  `tests/playback.test.mjs`, `server/test/test-automation-e2e.cjs`; docs `docs/WORKFLOWS.md`.
- **Does not hit:** Code Mode scripts; server tiers (workflow tools are tiered there separately).
- **Outside the tree:** `~/.autodom/workflows/*.json` copies users review or check into git. See [effects](../../effects/CONTEXT.md).

## Surfaces

| Surface | Role |
|---|---|
| chat panel `/teach`, popup | record, run |
| MCP `workflow_*` tools | record, save, run, export |
| `~/.autodom/workflows/` | read-only copy |

## See

- Source: `extension/background/workflow-engine.js`
