---
type: process
status: verified
verified: 2026-12-19 @ 7167b66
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

1. MCP `workflow_record_start` (`server/index.js:11932`) → engine `recordStart`
   (`extension/background/workflow-engine.js:2261`, handler map `:3361`).
2. `workflow_record_stop` (`server/index.js:11944`) → `recordStop` (`:2309`): draft; secret
   detection (`:1458-1504`). Or `workflow_from_recording` from a session recording
   (`server/index.js:12135`, engine `:3393`).
3. `workflow_save` (`server/index.js:11957`) → `wfSave` (`:3022`) → `chrome.storage`
   `autodom.workflows`; mirror `WORKFLOW_MIRROR` → `~/.autodom/workflows/<id>.json`.
4. `workflow_run` (`server/index.js:12007`) → `runWorkflow` (`:2831`) → per step locator bundle →
   `healStep` (`:2562`) on miss (vision heal when an AI provider is on, flag `visionHeal`).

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
