---
type: object
cluster: storage
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
title: "Step trail"
description: "Low-res JPEG after each AI action, kept in a 0700 temp dir until the session ends"
entity: ../../../server/step-trail.js
---

# Step trail

"Step snapshots" in the popup = `step_trail` tool + `STEP_FRAME` messages. Extension captures,
server stores in a temp folder.

## Why this shape

Lets a person (or agent) see what happened per step without keeping a log. Frames show page
content, so the store is strict: 0700 root owned by the user and never a symlink, 0600 files,
validated client ids, image magic check, size cap, ring of frames, deleted when the session ends
(`server/step-trail.js:1-21`). Labels never include typed text or URL queries
(`extension/background/step-trail.js:11-14`).

## Shape

- Path `<AUTODOM_STEPS_DIR or tmpdir>/autodom-steps-<uid>/<clientId>/NNNNNN.jpg|.json`
  (`server/step-trail.js:8`, `defaultStepsRoot` `:55`); `STEP_LIMITS` (`:37`, 200 frames default,
  cap 500); `createStepTrail` (`:100`).
- Deleted on `finish_session`, client gone, process exit, idle TTL, "Clear temp" (`:12-13`).
- Extension: `shouldCapture` and label rules in `extension/background/step-trail.js`; capture in
  `_withStepCapture` (`extension/background/service-worker.js:8093`), applied at `:7982`.
- A frame is a plain picture of the viewport from `_tabSize.capture`, shrunk in the worker
  (`_stepSnap`, `:8202`). Never a scaled `clip`: Chrome repaints the live tab at that scale, and
  two overlapping captures left the user's tab at a sixth of its size (8.1.0 to 8.6.2). While
  Chrome is still busy with the last picture, an action gets no frame and no `step`.
- Server: `STEP_FRAME` handler (`server/index.js:5466`); tool `step_trail` (`:12732`).
- Flags `stepCapture` owned / all / off, width 480, quality 40, max 200
  (`extension/background/feature-flags.js:48-51`).

## Connected to

- **joins:** [feature-flags](feature-flags.md); [tab-isolation](tab-isolation.md) (`owned` =
  tabs AutoDOM opened).
- **looks-like-but-is-not:** offscreen video recorder; session recording log; [audit-log](audit-log.md).

## If you change this

- **Hits:** file permissions and path checks (security); privacy of labels; tests
  `tests/step-trail.test.mjs`, `tests/step-trail-ext.test.mjs`, `tests/step-trail-e2e.test.mjs`,
  `tests/sw-step-trail.test.mjs`.
- **Does not hit:** tool results.

## Surfaces

| Surface | Role |
|---|---|
| MCP `step_trail` | reads frames |
| popup Step snapshots | toggles capture |

## See

- Source: `server/step-trail.js:100`
