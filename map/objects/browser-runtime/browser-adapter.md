---
type: object
cluster: browser-runtime
universe: live
status: verified
verified: 2026-12-31 @ 5d57750
title: "Browser adapter"
description: "AutoDOMBrowser: the one place for what differs between Chromium and Firefox"
entity: ../../../extension/background/browser-adapter.js
---

# Browser adapter

`globalThis.AutoDOMBrowser`, made by `extension/background/browser-adapter.js` and, in the Firefox
build only, replaced by `extension/firefox/adapter.js`.

## Why this shape

One codebase serves both browsers, so a tool asks what the browser can do and never which browser
it is. The engine is decided by which files load, not by the user agent:
`scripts/firefox-manifest.mjs` (`FIREFOX_SCRIPTS`) puts the Firefox files right after the adapter.
Chromium's `importScripts` list has only the adapter.

## Shape

- `engine` (`"chromium"` / `"gecko"`), `name()` (the brand, "Chromium" when the brands say no more;
  "Firefox").
- `cdp`: `chrome.debugger`, or `AutoDOMFirefoxCdp` in Firefox ([firefox-protocol](firefox-protocol.md)),
  read on every use because its file loads later. For a command it does not answer,
  `_withoutDevTools(tool, method)` in the service worker gives the "not possible" error with the reason
  from `cdp.whyNot(method)`.
- `can.trustedInput`, `can.axTree`, `can.cspEval`, `can.tabSound`, `can.localFiles` (open a file by its
  path), `can.showToCapture` (bring a hidden tab forward for a moment to photograph it): all true on
  Chromium, false in Firefox. Two are the reverse: `can.scaledCapture` (photograph a part of the page,
  or at another scale, without repainting the live tab: [tab-size](tab-size.md)) and `can.watchQuietly`
  (learn of dialogs without a debugging bar, so in every tab AutoDOM acts on).
- `keepAwake(on)`: nothing on Chromium. In Firefox `runtime.getPlatformInfo()` every 20 s, because the
  event page is suspended after 30 s even while socket messages flow. Driven by
  `_syncOffscreenKeepalive`, so it follows `_bridgeLongIdle()`: after 10 minutes without a link or a
  call Firefox may sleep.
- `panel.open`, `panel.openPrompt` (with the cursor in the prompt) and `panel.isOpen`: the same for the
  shortcut, the approval notification and the chat's questions.
- `panel.toggle(windowId)`: `sidePanel.open`, or a close message over the panel page's
  `autodom-sidepanel` port; `sidebarAction.toggle()` in Firefox, which refuses it outside the user's own
  click.
- `linkChanged(on)` (a proven link only), `takeoverChanged(tabId, on)`: told by the service worker;
  Firefox decides with them who answers a page's dialogs. Nothing on Chromium.
- `isDialogOpen(tabId)`: asked before a tool is refused with `DIALOG_OPEN`; Firefox does not report the
  end of a dialog whose frame was removed.
- `dialogReported(tabId, clientId)`, `dialogToAnswer(tabId, clientId)`: which dialog a tool has named to
  the agent, and the `dialogId` that keeps an answer from going to another one. Firefox only; Chromium
  answers the dialog that is open.
- `leavePage(what, tabId, leave)`: runs `leave()`. On Chromium a close gives up with an `error` when the
  page's question is reported, or after 3 s. In Firefox it gives the "not possible" error when the page
  asks the user before it is left.
- `setupHint`: the text shown when the helper is missing, which every browser needs for its link
  ([ws-auth](../permissions/ws-auth.md)). Null on Chromium (`_setupHintNow` makes it); in Firefox
  exactly ``Run `autodom setup`, then restart Firefox.``
- `setupTakesId`: whether setup can add this extension's ID to the helper's callers (`--extension-id`);
  false in Firefox.
- `notPossible(what, reason)`: `{ error: "<what> is not possible in Firefox: <reason>" }`.

## Connected to

- **owns:** the side panel port registry (Chromium), the keep-awake timer (Firefox).
- **owned-by:** the background page.
- **joins:** [firefox-protocol](firefox-protocol.md), [sw-tool-handlers](sw-tool-handlers.md),
  [chat-panel](chat-panel.md), [native-host](../bridge/native-host.md).
- **looks-like-but-is-not:** `extension/common/webext-api.js`, whose `isFirefox` serves pages outside
  the background.

## If you change this

- **Hits:** both files together (same members); `tests/browser-adapter.test.mjs`, which also fails on a
  browser check anywhere else in `extension/background/`; `tests/firefox-manifest.test.mjs`.
- **Does not hit:** the server, tool schemas.

## Surfaces

| Surface | Role |
|---|---|
| service worker, `debug-capture.js` | read |

## See

- Source: `extension/background/browser-adapter.js`, `extension/firefox/adapter.js`
