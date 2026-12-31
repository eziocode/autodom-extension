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

- `extension/firefox/dialogs.js` with two content scripts: the events
  `Page.javascriptDialogOpening` / `Closed` and `Page.handleJavaScriptDialog`.
  - `extension/firefox/dialog-page.js` runs as code of the page and wraps `alert`, `confirm` and
    `prompt` in a `Proxy`. It asks `extension/firefox/dialog-hook.js`, in the add-on's own world, which
    blocks in a synchronous request to `<origin>/__autodom_dialog__?<random id>`. A blocking
    `webRequest` listener, always registered, holds it, reads the dialog from the hook, writes the
    answer there and cancels. Every such request is cancelled, whoever sent it, so none reaches a
    site. The page can see the address in its performance entries: a random ID, no text.
  - Held only in tabs AutoDOM opened (with `dialogWatch: always` also in adopted ones), while linked,
    with `dialogWatch` not `off` and without a takeover; at most 5 minutes, 5 in a tab, 50 in all.
    Otherwise, and on pages whose policy blocks the request, the browser's own dialog opens. In a tab
    AutoDOM works in it is then reported with `onlyUser` (why the agent cannot answer), and
    answering it is the "not possible" error.
  - An answer goes to the dialog the agent was told about, by its ID (`dialogId` in the opening event;
    the worker says when a reply with it has left). When that one is gone, `handle_dialog`
    is an error that names the next one, and nothing is answered. This holds until the tab closes. Only
    in a tab where no dialog was named or answered yet is one answered without having been named.
  - With `dialogWatch: off` nothing is registered; a tab AutoDOM works in gets the scripts at each
    navigation instead, so that its native dialogs are still reported.
  - A tab that still has the wrappers of an earlier run of the add-on is not watched until it is
    reloaded. Nothing marks them: a mark the page could read would let it recognise the browser.
  - Both scripts are registered only while linked. A tab that is not AutoDOM's gets the browser's own
    functions back a moment after its page starts, an adopted one when it is given back
    (`onTabReleased` in `extension/background/tab-isolation.js`).
  - When the add-on is updated, turned off or removed, its own world dies but the page's part does
    not: it catches the error and calls the browser's function, also where the page has saved one of
    the wrappers. All open requests are ended in the background page's `unload`.
  - What a page can tell: `String(confirm)` has no name, a frame called `dialog` in a stack, and
    "Object" in place of its own code in one error text.
  - `leavePage`: the "leave this page?" question cannot be seen or answered, so the page is asked to
    tell just before `navigate`, `close_tab` and `finish_session`.

- `extension/firefox/site-access.js` (`AutoDOMFirefoxAccess`): the user can take the access to
  websites away. `_runToolHandler` asks `toolRefusal` before each tool that needs a page, so nothing
  is kept and access that comes back works at once. `pageRefusal` turns "Missing host permission",
  Firefox's text for both cases, into "no access" or "restricted page". `RESTRICTED_HOSTS` copies a
  Firefox preference that an add-on cannot read. The button is in the side panel
  (`extension/sidepanel/site-access.js`, message `SITE_ACCESS`).
  - Three states: all websites, some, none. `tabs.captureTab` needs all of them, whatever the tab
    shows, so with some a picture or a recording is refused in its own words. Tools that run steps
    are not asked about, their steps are.
  - Access is judged by the frame, not the tab: Firefox refuses a frame of a site that is not
    allowed with "… for the tab or frames", and leaves it out when others answer.
  - Pictures go through its `captureTab` only: `chrome.tabs.captureTab` read without access stays
    undefined until the background page restarts.
- `extension/firefox/recorder.js` (`AutoDOMFirefoxRecorder`): tab recording with the messages and
  replies of [offscreen](offscreen.md), in the background page: 10 pictures a second on a canvas, into
  `extension/common/tab-recorder.js`. Works on a hidden tab, has no sound, keeps the background page awake while it
  records or holds a video.

## Connected to

- **owns:** the set of attached tabs, the command table, the held dialogs, the hook's registration.
- **owned-by:** the background page.
- **joins:** [browser-adapter](browser-adapter.md), [sw-tool-handlers](sw-tool-handlers.md).
- **looks-like-but-is-not:** `_debuggerAttached` in the service worker, which tracks the same tabs
  for both browsers.

## If you change this

- **Hits:** `tests/firefox-cdp-shim.test.mjs`, `tests/firefox-dialogs.test.mjs`,
  `tests/firefox-access.test.mjs`, `tests/firefox-recorder.test.mjs`; end-to-end groups
  `capture`, `files`, `dialogs`, `restricted` and `media`. Changing the
  expressions in `_stepSnap` or `toolUploadFile` breaks their match in `page-domain.js`.
- **Does not hit:** Chromium, which never loads these files.

## Surfaces

| Surface | Role |
|---|---|
| service worker | sends commands, listens to events |
| pages in AutoDOM's tabs | run `dialog-page.js` and `dialog-hook.js` |

## See

- Source: `extension/firefox/cdp-shim.js`, `extension/firefox/page-domain.js`,
  `extension/firefox/dialogs.js`, `extension/firefox/dialog-hook.js`, `extension/firefox/dialog-page.js`,
  `extension/firefox/site-access.js`, `extension/firefox/recorder.js`
