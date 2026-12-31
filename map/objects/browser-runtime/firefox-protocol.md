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

- `extension/firefox/net-domain.js`: `Network.*` and the page's load events, made from
  `chrome.webRequest` and `webNavigation` for `debug-capture.js` and `har-recorder.js`.
  - A request is told once its headers are known: the content type decides what is redacted.
  - Bodies are copied with `filterResponseData`, only for a recording (`maxPostDataSize` above 0),
    each piece after the page has it; at most 1 MB each, 64 MB in all, for 10 s after the end.
  - A request the page's service worker answers gets its status from the page's performance entries;
    without one in 60 s it is told with status 0 and as uncertain.
  - Firefox reports a cross-site answer the page may not read as a success. A missing or wrong
    `Access-Control-Allow-Origin` is seen here; whether cookies were allowed is asked of the page.
  - `extension/firefox/page-records.js` matches the page's records (no IDs) by address, start and
    document. Preflights have none; a cancelled one can have the answer's status. The page's clock is compared with the add-on's each time, because
    it can stand still while the computer sleeps. Where it stays open whose record it is, the request is
    uncertain: `uncertain` in the lists, also with `failedOnly`, and the entry's `comment` in a HAR.
    `har_entries` and `wait_for_request` with status `failed` leave them out and say so in `note`.
  - Not known: DNS, connect and TLS times, the initiator, fetch or XMLHttpRequest (both "XHR"), the
    parts of a multipart form.
- `extension/firefox/page-hooks.js` (`AutoDOMFirefoxHooks`): scripts in captured or mocked tabs only.
  The text of a new page is held back with a stream filter until they are in it (at most 3 s, and
  not past the background page's `unload`: what is not written by then the page never gets), so they run before its first script; an `about:blank` or `srcdoc` frame has no such text and can
  miss that. Also `Runtime.enable` and `Log.enable`. A
  page in an endless loop runs no script, so installing ends after 5 s and removing after 1 s. A hook
  the background page no longer knows, after a restart, gets `false` and leaves. Console messages
  of documents from before the tab's host changed are dropped: a frame in another process can send
  some after `debug-capture.js` has emptied its lists.
  - `records-hook.js`, with `Network.enable`: an observer in the add-on's own world that keeps the
    page's last 2000 records from the start of the capture, because the browser's own list stops at
    250. It also reads what the page sees (status 0 for an answer it was refused) with the page's own
    getter; if the page replaced that before the capture, such a request is uncertain.
  - `console-hook.js` hears errors, rejections and policy violations and describes values;
    `console-page.js` wraps the console methods in the page.
- `extension/firefox/fetch-domain.js`: `Fetch.*` for `network_rules`, in a blocking
  `onBeforeSendHeaders`. Mocks are answered in the page: `mock-page.js` wraps `fetch` and
  `XMLHttpRequest`, and `mock-hook.js` asks with `Fetch.requestPaused` and `onlyMock` before there is
  a request. Any other mocked request is cancelled, and the rule gets `notDelivered`.
  The hook goes in first: when the page takes no scripts, `add` is an error and the rules stay as they were.

## Connected to

- **owns:** the set of attached tabs, the command table, the held dialogs, the hook's registration,
  the requests, bodies and paused calls of captured tabs.
- **owned-by:** the background page.
- **joins:** [browser-adapter](browser-adapter.md), [sw-tool-handlers](sw-tool-handlers.md).
- **looks-like-but-is-not:** `_debuggerAttached` in the service worker, which tracks the same tabs
  for both browsers.

## If you change this

- **Hits:** `tests/firefox-cdp-shim.test.mjs`, `tests/firefox-dialogs.test.mjs`,
  `tests/firefox-net-domain.test.mjs`; end-to-end groups `capture`, `files`, `dialogs` and `network`. Changing the
  expressions in `_stepSnap` or `toolUploadFile` breaks their match in `page-domain.js`.
- **Does not hit:** Chromium, which never loads these files.

## Surfaces

| Surface | Role |
|---|---|
| service worker | sends commands, listens to events |
| pages in AutoDOM's tabs | run `dialog-page.js` and `dialog-hook.js` |
| pages in captured or mocked tabs | run `console-hook.js`, `console-page.js`, `records-hook.js`, `mock-hook.js`, `mock-page.js` |

## See

- Source: `extension/firefox/cdp-shim.js`, `extension/firefox/page-domain.js`,
  `extension/firefox/dialogs.js`, `extension/firefox/dialog-hook.js`, `extension/firefox/dialog-page.js`,
  `extension/firefox/net-domain.js`, `extension/firefox/page-records.js`, `extension/firefox/fetch-domain.js`, `extension/firefox/page-hooks.js`,
  `extension/firefox/console-hook.js`, `extension/firefox/console-page.js`,
  `extension/firefox/records-hook.js`, `extension/firefox/mock-hook.js`, `extension/firefox/mock-page.js`
