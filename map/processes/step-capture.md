---
type: process
status: verified
verified: 2026-12-05 @ cc7daaf
description: "After each AI action the SW screenshots the tab and ships a STEP_FRAME to the server's temp store"
consumes: [../objects/storage/feature-flags.md, ../objects/browser-runtime/sw-tool-handlers.md]
produces: [../objects/storage/step-trail.md]
---

# step-capture

How a step snapshot gets made and stored.

## Input → Movement → Output

A bridge action finishes in the SW. If the flag and rules allow, the SW numbers the step, takes a
small JPEG with a label that never contains typed text, and sends `STEP_FRAME`. The server
validates and writes it to the session's temp folder; `step_trail` reads it back.

## Why this shape

Capture after the action, not before, so the frame shows the result; skip held, cancelled or
failed calls so numbering matches what really happened.

## Steps

1. `_stepWanted` → `_withStepCapture` around the handler
   (`extension/background/service-worker.js:7519`, `:7610`).
2. `_stepAfter` skips `confirmRequired`, cancelled, dialog-open results (`:7622-7624`), numbers
   the step, starts capture; rules in `extension/background/step-trail.js`.
3. `STEP_FRAME` → `_handleStepFrame` (`server/index.js:4804`) → `createStepTrail` store
   (`server/step-trail.js:100`).
4. Read via `step_trail` (`server/index.js:11893`); removed on `finish_session` / client gone /
   exit / idle TTL.

## If you change this

- **Hits:** privacy of labels; frame limits; `tests/step-trail-e2e.test.mjs`, `tests/sw-step-trail.test.mjs`.
- **Does not hit:** tool results.

## Surfaces

| Surface | Role |
|---|---|
| IDE agent | reads trail |
| user | toggles in popup |

## See

- Objects: [step-trail](../objects/storage/step-trail.md)
- Source: `extension/background/service-worker.js:7610`
