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

`globalThis.AutoDOMBrowser`, made by `extension/background/browser-adapter.js` and, in the Firefox build
only, replaced by `extension/firefox/adapter.js`.

## Why this shape

One codebase serves both browsers, so a tool asks what the browser can do and never which browser it is. The
engine is decided by which files load, not by the user agent: `scripts/firefox-manifest.mjs`
(`FIREFOX_SCRIPTS`) puts the Firefox files right after the adapter. Chromium's `importScripts` list has only
the adapter.

## Shape

- `engine` (`"chromium"` / `"gecko"`), `name()` (the brand, "Chromium" when the brands say no more;
  "Firefox").
- `cdp`: `chrome.debugger`, or `AutoDOMFirefoxCdp` in Firefox ([firefox-protocol](firefox-protocol.md)),
  read on every use because its file loads later. For a command it does not answer, `_withoutDevTools(tool,
  method)` in the service worker gives the "not possible" error with the reason from `cdp.whyNot(method)`.
- `can.trustedInput`, `can.axTree`, `can.cspEval`, `can.tabSound`, `can.localFiles` (open a file by its
  path), `can.showToCapture` (bring a hidden tab forward for a moment to photograph it): all true on
  Chromium, false in Firefox. `can.watchQuietly` (learn of dialogs without a debugging bar, so in every tab
  AutoDOM acts on) is the reverse, and so is `can.scaledCapture` (photograph a part of the page, or at
  another scale, without repainting the live tab: [tab-size](tab-size.md)). `can.sizeInCssPx`,
  `can.sizeOutlivesDebugger`: how `tab-size.js` asks for a size, and whether a detach ends it; true only in
  Firefox.
- `isViewportWindow(windowId)`: that window, which may close with its tab and is no popup of the page
  (`list_popups`, `wait_for_popup`, `switch_to_popup`, `close_popup`). Never on Chromium.
- `giveBack(tabId)`: ends all emulation in a tab that is the user's again. `giveBackMs`: how long the hooks
  of a hand-back may take (2 s; 10 s in Firefox, where the tab may have to come back from a window of its
  own).
- `tabSize`: the worker's `tab-size.js`, put there by the worker. `userIsAway(windowId)`: a window made for
  a tab's size that the user is not in; never on Chromium.
- `emulating(getTab, clientId, work)`: runs a tool that emulates something; Firefox makes it all or nothing
  and notes who asked. `noteOnReply(tabId)`: what `_callHandler` adds to the `note` of the next reply about
  the tab that an agent reads. For the server it is in `__tell` too: `server/dialog-notes.js` adds it to the
  reply if the tool, or a script, left it out. `emulationNote(options)`: the reply's `note`, with what the
  options in use do not reach in Firefox.
- `keepAwake(on)`: nothing on Chromium. In Firefox `runtime.getPlatformInfo()` every 20 s, because the event
  page is suspended after 30 s even while socket messages flow. Driven by `_syncOffscreenKeepalive`, so it
  follows `_bridgeLongIdle()`: after 10 minutes without a link or a call Firefox may sleep.
- `panel.toggle(windowId)`: `sidePanel.open`, or a close message over the panel page's `autodom-sidepanel`
  port; `sidebarAction.toggle()` in Firefox, which refuses it outside the user's own click or key press,
  before anything is awaited. `panel.needsGesture` says so: the toolbar icon (`action.onClicked`, only
  there) and the shortcuts then call it first. `panel.otherWay`: what a notification tells the user when it
  still did not open.
- `linkChanged(on)` (a proven link only), `takeoverChanged(tabId, on)`: told by the service worker; Firefox
  decides with them who answers a page's dialogs. Nothing on Chromium.
- `isDialogOpen(tabId)`: asked before a tool is refused with `DIALOG_OPEN`; Firefox does not report the end
  of a dialog whose frame was removed.
- `dialogReported(tabId, dialogId, clientId)`, `dialogNotReported(tabId, dialogId, clientId)`: a reply that
  names this dialog has left for that client's agent, or did not get there. A client that was told of none,
  on a tab where another one was, is told first. `dialogToAnswer(tabId, clientId)`: the `dialogId` that
  keeps an answer from going to another one. Firefox only; Chromium answers the dialog that is open.
- `leavePage(what, tabId, leave)`: runs `leave()`. On Chromium a close gives up with an `error` when the
  page's question is reported, or after 3 s. In Firefox it gives the "not possible" error when the page asks
  the user before it is left, and an error when the tab is emulated offline.
- `panel.open`, `panel.openPrompt`, `panel.isOpen`: the same for opening it, with the cursor in the prompt,
  and whether one is open in any window.
- `captureSource`: the `source` that `get_console_logs` and `get_network_requests` name: "cdp", or "page"
  and "webrequest" in Firefox. `recorded` is the same for a HAR's comment, `note` what else the agent is
  told when a capture starts.
- `captureSource.uncertain`: finds in a status text why a request may have failed (Firefox).
  `consoleNote(tabId)`: what to say with the console messages.
- `networkRules(tabId, rules)`: told the rules of a tab before they apply; an error when the browser cannot
  do one, or a note for the reply. `whyNotType(resourceType)`: why requests cannot be picked by that type
  (Firefox: XHR and Fetch).
- `aboutAddon()` (Firefox only): `{ install, siteAccess }` for the `KEEPALIVE`'s `browser`, sent again when a
  permission changes. `install` is `management.getSelf()`'s `installType`: `development` is a temporary
  add-on, anything else an installed one.
- `siteAccess()`, `someAccess()`, `toolRefusal(tool, address, params, status)`, `pageComes(tabId,
  …)`, `isRefusal(error)`, `watchScripts(tabId)`, `closedFrame(tabId, open)`: may AutoDOM work on all or some
  websites, why a tool cannot run on that page, whether a refused page was only still on its way (and now
  is there), whether an error is the browser's own refusal of a script, how many scripts began and were
  refused, and which frame's site it may not enter. `executeScript(injection)` is the one to inject with. All but the first are missing or null on Chromium
  ([firefox-protocol](firefox-protocol.md)).
- `cookieStoreOf(tab)`: the tab's cookie store for `chrome.cookies`. Firefox names it on the tab; Chromium
  only in `cookies.getAllCookieStores()`. `isPrivateStore(storeId)`: that of the incognito windows.
- `captureVisible(tab, options)`: `captureVisibleTab`, in Firefox the guarded `captureTab`.
- `recorder(message)`: takes the `AUTODOM_REC_*` messages in Firefox. Null on Chromium, where the
  [offscreen](offscreen.md) document does.
- `onRecording(fn)`: told when a recording begins or ends, in Firefox only, which marks no recorded tab
  itself. The worker then shows "REC" on the toolbar icon (`_drawBadge` makes badge and title from what is
  true now; a waiting approval's number comes first, the title names both) and on the session border
  (`AUTODOM_RECORDING`), and `finish_session` names a recording that goes on.
- `setupHint`: every browser links with a proof from the helper ([ws-auth](../permissions/ws-auth.md));
  without the helper the status in Firefox is exactly ``Run `autodom setup`.``
- `restartAfterSetup`: whether the Bridge check adds "then restart the browser"; false in Firefox.
- `setupTakesId`: whether setup can add this extension's ID to the helper's callers (`--extension-id`);
  false in Firefox.
- `notPossible(what, reason)`: `{ error: "<what> is not possible in Firefox: <reason>" }`.

## Connected to

- **owns:** the side panel port registry (Chromium), the keep-awake timer (Firefox).
- **owned-by:** the background page.
- **joins:** [firefox-protocol](firefox-protocol.md), [sw-tool-handlers](sw-tool-handlers.md),
  [chat-panel](chat-panel.md), [native-host](../bridge/native-host.md).
- **looks-like-but-is-not:** `extension/common/webext-api.js`, whose `isFirefox` serves pages outside the
  background.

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
