---
type: object
cluster: storage
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
title: "HAR capture"
description: "Per-tab HAR 1.2 from CDP events, segmented per test case, secrets redacted; written to disk on har_stop"
entity: ../../../extension/background/har-recorder.js
---

# HAR capture

`AutoDOMHar` (`extension/background/har-recorder.js`) records a HAR 1.2 log per tab; `server/har-export.js`
writes it to disk.

## Why this shape

Built for API testing: a recording splits into named segments (one per test case), and each entry names the
AutoDOM tool call or user action that likely triggered it. Wire headers come from CDP ExtraInfo events.
Secrets (auth/cookie headers, sensitive query and body keys) are redacted unless `includeSensitive: true`
(`extension/background/har-recorder.js`). `_maskBody` decides by what a body looks like (JSON, multipart,
form), its type is a hint; broken JSON that names a secret is not saved. Addresses, also in headers:
`redactUrl` and `redactAddresses` in `debug-capture.js`, shared with `get_network_requests`,
`get_console_logs` and `network_rules`. Bodies come from the page: keep every pass linear, no recursion they
can drive, no throw: `redactUrl` runs while a network rule holds the request (`_answerPaused`). Not masked:
GraphQL text, XML, HTML, scripts.

## Shape

- Limits: 5000 entries, 256 KB/body default (1 MB max), 20 MB total default (64 MB max), 8 sessions, trigger
  window 3 s: `extension/background/har-recorder.js`.
- Lives in SW memory until stopped; exported as `globalThis.AutoDOMHar`.
- Whose it is: `_harTabs` (`extension/background/service-worker.js`, `startedBy`, null for the user and for
  a client without a session). A session's recording ends, unsaved, when it gives the tab back or ends
  (`_endRecordingsOf`); the user's goes on and keeps the debugger.
- Disk: `writeHarFiles` (one file or one per segment, optional curl script, `server/har-export.js`),
  `toCurl`, `writeArtifact` (also perf traces and PDFs). Where they may write: `server/file-access.js`
  (allowed folders, `0600`, no overwrite unasked).
- Tools `har_start`, `har_status`, `har_entries`, `har_stop`: `server/index.js`.
- `har_stop` waits for nothing in the page: one that shows a dialog answers only after it.

## Connected to

- **joins:** [workflows-runs](workflows-runs.md) (recorder user actions → `_userActions`);
  [sw-tool-handlers](../browser-runtime/sw-tool-handlers.md) (CDP via debug capture).
- **looks-like-but-is-not:** `get_network_requests` (live list, no HAR); [step-trail](step-trail.md).

## If you change this

- **Hits:** redaction lists; HAR shape consumers outside the repo (user's API tests);
  `tests/har-recorder.test.mjs`, `tests/har-masking.test.mjs`, `tests/har-export.test.mjs`,
  `tests/e2e/har.mjs` (Chrome).
- **Does not hit:** other recorders. What counts as a secret name is `isSensitiveName` in
  `debug-capture.js`; `server/redact.js` and `workflow-engine.js` have lists of their own.

## Surfaces

| Surface | Role |
|---|---|
| MCP `har_*` tools | start, read, stop |
| chat toolbar | tab record |

## See

- Source: `extension/background/har-recorder.js`
