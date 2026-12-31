---
type: object
cluster: storage
universe: live
status: verified
verified: 2026-12-31 @ 5d57750
title: "Step trail"
description: "Low-res JPEG after each AI action, kept in a 0700 temp dir until the session ends"
entity: ../../../server/step-trail.js
---

# Step trail

"Step snapshots" in the popup = `step_trail` tool + `STEP_FRAME` messages. Extension captures, server stores
in a temp folder.

## Why this shape

Lets a person (or agent) see what happened per step without keeping a log. Frames show page content, so the
store is strict: 0700 root owned by the user and never a symlink, 0600 files, validated client ids, image
magic check, size cap, ring of frames, deleted when the session ends (`server/step-trail.js`). Labels never
include typed text or URL queries (`extension/background/step-trail.js`).

## Shape

- Path `<AUTODOM_STEPS_DIR or tmpdir>/autodom-steps-<uid>/<clientId>/NNNNNN.jpg|.json`
  (`server/step-trail.js`, `defaultStepsRoot`); `STEP_LIMITS` (200 frames default, cap 500);
  `createStepTrail`.
- `<clientId>` is the session's tag (`sessionTag`, see [sessions](../bridge/sessions.md)), never its id;
  `step_trail`, `token_stats` and `finish_session` read and delete the calling session's frames only
  (`frameClient("existing")`).
- Deleted on `finish_session`, when the extension ends the session (`_handleStepsDrop`), process exit, idle
  TTL (15 min), **Clear** in Storage & cache. A worker that is gone ends no session: its sessions' frames stay until then.
- Extension: `shouldCapture` and label rules in `extension/background/step-trail.js`; capture in
  `_withStepCapture` (`extension/background/service-worker.js`).
- A frame is a plain picture of the viewport from `_tabSize.capture`, shrunk in the worker (`_stepSnap`).
  Never a scaled `clip` in Chrome, which repaints the live tab at that scale: two overlapping captures left
  the user's tab at a sixth of its size (8.1.0 to 8.6.2). Firefox does not repaint (`can.scaledCapture`) and
  makes the picture small itself. While the browser is still busy with the last picture, an action gets no
  frame and no `step`.
- Server: `STEP_FRAME` handler (`server/index.js`); tool `step_trail`.
- Flags `stepCapture` owned / all / off, width 480, quality 40, max 200
  (`extension/background/feature-flags.js`).

## Connected to

- **joins:** [feature-flags](feature-flags.md); [tab-isolation](tab-isolation.md) (`owned` = tabs AutoDOM
  opened).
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

- Source: `server/step-trail.js`
