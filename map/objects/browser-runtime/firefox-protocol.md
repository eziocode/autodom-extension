---
type: object
cluster: browser-runtime
universe: live
status: verified
verified: 2026-12-30 @ c6eb446
title: "Firefox protocol stand-in"
description: "AutoDOMFirefoxCdp: answers the DevTools protocol commands tools send, with Firefox's own APIs"
entity: ../../../extension/firefox/cdp-shim.js
---

# Firefox protocol stand-in

`globalThis.AutoDOMFirefoxCdp`, what `AutoDOMBrowser.cdp` is in Firefox
([browser-adapter](browser-adapter.md)). Same members as `chrome.debugger`.

## Why this shape

Firefox has no `chrome.debugger`. The tools send commands such as `Page.captureScreenshot`;
answering those commands leaves the tools the same in both browsers.

## Shape

- `attach`, `detach`, `sendCommand`, `onEvent`, `onDetach`. `detach` fires `onDetach` too, which
  Chrome's own does not.
- `registerDomain(domain, { [command]: async (tabId, params) => result })`: how a file adds
  commands. `emit(tabId, method, params)`: an event, for attached tabs only.
- `NOT_POSSIBLE`: the one table of reasons, by command, else domain, else the general one.
  `whyNot(method)` reads it (null: the command is answered); `refusal(what, method)` makes the error
  for an option.
- `extension/firefox/page-domain.js`:
  - `Page.captureScreenshot` with `tabs.captureTab`, which photographs a hidden tab as it is. WebP is
    re-encoded from PNG, at most 16383 px on a side. A picture Firefox cannot make whole (about
    65,000 px on a side) is an error, never a cut one.
  - `Runtime.evaluate` and `Runtime.callFunctionOn` answer only the exact texts that `_stepSnap` and
    `toolUploadFile` send; Firefox runs no text as code there.
  - `DOM.setFileInputFiles` takes the contents (`fileData`) that the tool asked the bridge for
    ([tool-call](../../processes/tool-call.md)), and only in the document the tool checked.

## Connected to

- **owns:** the set of attached tabs, the command table.
- **owned-by:** the background page.
- **joins:** [browser-adapter](browser-adapter.md), [sw-tool-handlers](sw-tool-handlers.md).
- **looks-like-but-is-not:** `_debuggerAttached` in the service worker, which tracks the same tabs
  for both browsers.

## If you change this

- **Hits:** `tests/firefox-cdp-shim.test.mjs`; end-to-end groups `capture` and `files`. Changing the
  expressions in `_stepSnap` or `toolUploadFile` breaks their match in `page-domain.js`.
- **Does not hit:** Chromium, which never loads these files.

## Surfaces

| Surface | Role |
|---|---|
| service worker | sends commands, listens to events |

## See

- Source: `extension/firefox/cdp-shim.js`, `extension/firefox/page-domain.js`
