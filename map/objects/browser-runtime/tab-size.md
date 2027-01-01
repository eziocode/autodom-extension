---
type: object
cluster: browser-runtime
universe: live
status: verified
verified: 2026-12-30 @ dc52c6e
title: "Tab size"
description: "The only code that captures a tab over CDP or sets its device metrics; keeps the user's tab at its real size"
entity: ../../../extension/background/tab-size.js
---

# Tab size

`AutoDOMTabSize` (`extension/background/tab-size.js`), one instance `_tabSize` in the service
worker.

## Why this shape

Chrome does not scale the picture of a clipped `Page.captureScreenshot`: it repaints the live tab,
then restores the state it found. Two overlapping captures therefore left the tab shrunken, and
page metrics did not show it. So viewport pictures are plain, one capture runs per tab at a time,
and a timeout ends only the caller's wait. A reset sent after the debugger has detached is ignored
by Chrome, so it always comes first.

## Shape

- `capture` (viewport plain; `fullPage` clipped, then restored), `isBusy`, `settled`. The one turn
  per tab waits for nothing but Chrome; where it stands among the other turns of a call:
  [tool-lanes](../bridge/tool-lanes.md).
- `repaints: false` (Firefox, `can.scaledCapture` in [browser-adapter](browser-adapter.md)): a picture
  never changes the live tab, so `capture` takes a `clip` and there is nothing to restore. In Chrome a
  `clip` is an error.
- `setSize` / `resetSize` / `releaseClient`: explicit sizes per client id (`ses_…`), kept in
  `chrome.storage.session` under `autodom.tabSize`; hold owner `"size"` on the debugger.
- After a reset `relayout` has a hidden page (it says so itself: `document.visibilityState`) photographed once: Chrome leaves a hidden page at the old
  size until it is shown or drawn, and the next call or session would work on that.
- CDP counts in screen units, tools in CSS px: `_setTabSize` and the full-page clip multiply by the
  tab's zoom (`_tabZoom` in the service worker).
- When a session ends, its sizes go after its running calls: `onBeforeRelease` →
  `_releaseTabSizes` for tabs it does not hold, `onGiveBack` → `_giveTabBack` for each it held that
  stays open, nothing for one that closes. `_giveTabBack` first drops what needs no answer from the page
  (network rules, dialog state, other holds), gives the reset 1.5 s, then detaches in any case: Chrome
  drops every override with the debugger, so nothing of the session reaches the next one. A client the tab
  module has no record of (isolation off) has none of that: `onRelease` → `_releaseUntrackedSizes`,
  at once.
- `beforeDetach`: called by `detachDebuggerSafe`. `forget`: tab closed or debugger gone.
- `resetSize` ends with one plain picture: Chrome leaves a hidden page at the old size until something draws it.

## Connected to

- **owns:** every `Page.captureScreenshot` and `Emulation.*DeviceMetricsOverride` that is sent.
- **joins:** [step-trail](../storage/step-trail.md) frames; `take_screenshot`, `set_viewport`,
  `emulate` in [sw-tool-handlers](sw-tool-handlers.md); [tab-isolation](../storage/tab-isolation.md)
  through `onGiveBack` (every tab that leaves a session and stays open), `onBeforeRelease` and
  `onRelease`; [firefox-protocol](firefox-protocol.md), which answers the capture command.
- **looks-like-but-is-not:** Chrome's debugger bar, which takes 56 px from every tab in the window
  while any tab is attached; no extension can hide it.

## If you change this

- **Hits:** all screenshots and step frames; what the user sees in their own tab;
  `tests/tab-size.test.mjs`, `tests/sw-tab-size.test.mjs`, `tests/e2e/size.mjs`.
- **Does not hit:** the browser window: nothing in AutoDOM resizes it.

## Surfaces

| Surface | Role |
|---|---|
| MCP `set_viewport`, `emulate`, `take_screenshot` | ask for a size or a picture |
| user | sees their tab keep its size |

## See

- Source: `extension/background/tab-size.js:1`
