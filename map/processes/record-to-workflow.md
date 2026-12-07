---
type: process
status: verified
verified: 2026-12-05 @ 97d8275
description: "Record user/agent actions → draft with variables and secrets → save → replay with self-heal"
consumes: [../objects/browser-runtime/sw-tool-handlers.md, ../objects/storage/feature-flags.md]
produces: [../objects/storage/workflows-runs.md]
---

# record-to-workflow

How a taught task is captured, saved and replayed.

## Input → Movement → Output

`workflow_record_start` installs a recorder in the tab (ISOLATED world). Clicks, typing,
selects and navigations become steps with locator bundles. Stop returns a draft (typed values →
`{{variables}}`, passwords → secrets). Save stores it in `chrome.storage` and mirrors it to disk.
Replay tries locators in order; a miss heals and writes the new locator back.

## Why this shape

Replay without an LLM is cheap and deterministic; heal keeps it working when the page changes,
and writing the heal back makes the next run deterministic again.

## Steps

1. MCP `workflow_record_start` (`server/index.js:11556`) → engine `recordStart`
   (`extension/background/workflow-engine.js:2261`, handler map `:3361`).
2. `workflow_record_stop` (`server/index.js:11568`) → `recordStop` (`:2294`): draft; secret
   detection (`:1443-1489`). Or `workflow_from_recording` from a session recording
   (`server/index.js:11759`, engine `:3378`).
3. `workflow_save` (`server/index.js:11581`) → `wfSave` (`:3007`) → `chrome.storage`
   `autodom.workflows`; mirror `WORKFLOW_MIRROR` → `~/.autodom/workflows/<id>.json`.
4. `workflow_run` (`server/index.js:11631`) → `runWorkflow` (`:2816`) → per step locator bundle →
   `healStep` (`:2547`) on miss (vision heal when an AI provider is on, flag `visionHeal`).

## If you change this

- **Hits:** recorder page library `VERSION` (`workflow-engine.js:36`); workflow JSON;
  `tests/workflow-engine.test.mjs`, `tests/workflow-advanced.test.mjs`, `tests/playback.test.mjs`.
- **Does not hit:** Code Mode scripts.

## Surfaces

| Surface | Role |
|---|---|
| user (chat `/teach`) | records |
| IDE agent | `workflow_*` tools |

## See

- Objects: [workflows-runs](../objects/storage/workflows-runs.md)
- Source: `extension/background/workflow-engine.js:2261`; docs `docs/WORKFLOWS.md`
