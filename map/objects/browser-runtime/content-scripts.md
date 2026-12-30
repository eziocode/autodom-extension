---
type: object
cluster: browser-runtime
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
title: "Content scripts"
description: "Only session-border.js is declared (all URLs); run-indicator.js is injected during a chat run"
entity: ../../../extension/content/session-border.js
---

# Content scripts

Code that lives in web pages. Declared in the manifest: `common/webext-api.js` +
`content/session-border.js` on `<all_urls>` at `document_idle`. Everything else is injected when
needed.

## Why this shape

A script on every page costs every page. So only the tiny session border (blue frame +
"take over" pill on tabs in an AutoDOM session) is declared, and tool code runs through
`chrome.scripting.executeScript` per call. A page can read and click whatever is in its document, so
the chat is not a content script: a page gets an indicator in a closed shadow root and no more.

## Shape

- Manifest block: `extension/manifest.json:73-84`.
- `session-border.js`: overlay id `__bmcp_session_border`, reads `autodom.features`
  (`overlaySessionBorder`, `overlayTakeoverPill`) directly: `extension/content/session-border.js:1-25`.
- Firefox only, registered while linked: `extension/firefox/dialog-hook.js` and, as code of the page,
  `extension/firefox/dialog-page.js`, for the page's three dialog functions ([firefox-protocol](firefox-protocol.md)).
- `run-indicator.js`: "Automation running" with Stop, injected by `_showRunIndicator` in the
  service worker into the tab the user looks at while a chat run is active; follows
  `AGENT_RUN_STATE_CHANGED` and the flag `overlayAutomationRunning`; Stop needs a trusted click.
- `session-border.js` also removes the chat history that versions up to 8.6.2 left in a page's
  `sessionStorage`.
- What a page's scripts may send to the service worker is a short list in
  `extension/background/senders.js` (see [action-gate](../permissions/action-gate.md)).
- Tool page functions: `executeInTab(..., world = "MAIN")` (`extension/background/service-worker.js:8799`); workflow recorder runs in
  the ISOLATED world (`extension/background/workflow-engine.js:23-28`).

## Connected to

- **joins:** [chat-panel](chat-panel.md) (the run the indicator shows); [feature-flags](../storage/feature-flags.md) (copies
  defaults); [sw-tool-handlers](sw-tool-handlers.md).
- **looks-like-but-is-not:** tool page functions (injected per call, not content scripts).

## If you change this

- **Hits:** adding a declared script runs it on every page; overlay flag names must match
  `feature-flags.js`.
- **Does not hit:** tool behaviour.
- **Outside the tree:** unpacked installs pick up manifest changes only after a manual reload. See [effects](../../effects/CONTEXT.md).

## Surfaces

| Surface | Role |
|---|---|
| every web page | hosts border, and the indicator during a run |
| user | sees border, clicks take over |

## See

- Source: `extension/content/session-border.js`
