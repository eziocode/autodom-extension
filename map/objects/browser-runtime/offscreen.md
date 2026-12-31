---
type: object
cluster: browser-runtime
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
title: "Offscreen document"
description: "Keepalive heartbeat for the SW and host for the tab video recorder (MediaRecorder)"
entity: ../../../extension/offscreen.js
---

# Offscreen document

`extension/offscreen.html` + `offscreen.js`: a hidden extension page with two jobs.

## Why this shape

MV3 service workers can be suspended and cannot hold a `MediaStream`. The offscreen document keeps long MCP
sessions warm (optional heartbeat) and owns the tab-capture stream and `MediaRecorder` for tab video
recording (`extension/offscreen.js`).

## Shape

- Recorder protocol `AUTODOM_REC_START` / `STOP` / `STATUS` / `RELEASE`, messages tagged
  `__autodom_recorder: true`: `extension/offscreen.js`.
- Created in one place, `_openOffscreenDocument` (`extension/background/service-worker.js`), for the
  keepalive and the recorder alike; it is never made anew while it is there. The first order to the recorder
  waits until the page answers (`_ensureOffscreenRecorder`), and an idle page is not closed under one. Needs
  `offscreen` permission, `tabCapture` is optional.
- `extension/common/tab-recorder.js` (`AutoDOMTabRecorder.make`) holds the caps, the `MediaRecorder` part
  and the replies for both browsers; `offscreen.js` brings the stream.
- Firefox has no such page: `extension/firefox/recorder.js` takes the same messages, with a `tabId` in place
  of the stream ([firefox-protocol](firefox-protocol.md)).
- A session's video stops when it gives the tab back and is freed when the session ends; the user's is left
  alone (`_tabRecordingBy`, `_endTabRecording`, `extension/background/service-worker.js`).
- Saved through SW `DOWNLOAD_LAST_RECORDING` (chrome.downloads), which then releases the blob.

## Connected to

- **joins:** [sw-tool-handlers](sw-tool-handlers.md) (media handlers `tab_recording_*`);
  [chat-panel](chat-panel.md) (record toggle).
- **looks-like-but-is-not:** [step-trail](../storage/step-trail.md), [har](../storage/har.md), workflow
  recorder, session `start_recording` (the other three "recordings").

## If you change this

- **Hits:** recorder protocol; `common/tab-recorder.js` also Firefox; `tests/offscreen-recorder.test.mjs`,
  `tests/sw-offscreen.test.mjs`, `tests/firefox-recorder.test.mjs`.
- **Does not hit:** tool calls other than tab recording.

## Surfaces

| Surface | Role |
|---|---|
| service worker | creates, messages |
| user | starts tab recording from chat toolbar |

## See

- Source: `extension/offscreen.js`, `extension/common/tab-recorder.js`
