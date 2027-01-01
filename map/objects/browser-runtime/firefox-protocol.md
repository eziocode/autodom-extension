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
    65,000 px on a side) is an error, never a cut one. A `clip` counts in the protocol's units, CSS px
    at 100% browser zoom, and becomes the page's own px here.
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
    is an error that names the next one, with the texts of the worker, and nothing is answered. This holds until the tab closes. Only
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
  is kept and access that comes back works at once. Tools inject through its `executeScript`, which turns
  "Missing host permission", Firefox's text for both cases, into "no access" or "restricted page", and
  marks that error object (`isRefusal`). A page can throw the same words, so text is never read for it. `RESTRICTED_HOSTS` copies a
  Firefox preference that an add-on cannot read. The button is in the side panel
  (`extension/sidepanel/site-access.js`, message `SITE_ACCESS`).
  - The first blank document of a new tab takes no script while its page is on the way (Chromium holds the
    script). `pageComes` waits for that page: until the call's own time is up, or it is cancelled. Until
    then the error says "not answered yet", and "blank" or "restricted" only of a tab that has loaded.
  - Three states: all websites, some, none. `tabs.captureTab` needs all of them, whatever the tab
    shows, so with some a picture or a recording is refused in its own words. Tools that run steps
    are not asked about, their steps are.
  - Access is judged by the frame, not the tab: Firefox refuses a frame of a site that is not
    allowed with "… for the tab or frames", and leaves it out when others answer. `closedFrame`
    says so (`executeInFrames` puts it on its result as `closed`, for the media tools).
  - `webRequest` reports only requests to allowed websites: `unseenRequests` is the note of
    `wait_for_network_idle`, and `emulationNote` says what emulation does not reach.
  - Without access the resets of an emulation and `set_viewport` still run; a reset says what the open
    page may keep. `noAccess(address)` is the reason other files give.
  - Pictures go through its `captureTab` only: `chrome.tabs.captureTab` read without access stays
    undefined until the background page restarts.
- `extension/firefox/recorder.js` (`AutoDOMFirefoxRecorder`): tab recording with the messages and
  replies of [offscreen](offscreen.md), in the background page: 10 pictures a second on a canvas, into
  `extension/common/tab-recorder.js`. Works on a hidden tab, has no sound, keeps the background page awake while it
  records or holds a video.
- `extension/firefox/emulation-domain.js` with `extension/firefox/emulation-page.js`: user agent,
  location, network conditions and page size of one tab.
  - Header, offline, latency and download speed: `webRequest` listeners with that `tabId`, there only
    while something is emulated. Speed counts unpacked bytes. Upload speed is not possible, so the
    3G/4G presets are refused.
  - What a page asks its window (`navigator.userAgent`, `appVersion`, `onLine`, location) comes from
    `emulation-page.js`. An HTML answer's content is held with `filterResponseData` until
    `webNavigation.onCommitted` has put it into the document, so it is there before the
    page's first script, whatever the page's policy, the latency and how busy the page is. The content
    is let go when the document goes away, or will not begin: the tab is not loading any more (looked at
    every second), or after 15 s. A document that begins only then gets its values late. So does one
    that nothing held: one from the site's service worker, for which Firefox reports no request, or an
    earlier one that begins while the next is held (told apart by address). The next reply on the tab
    then says that it may have read the real values (`noteOnReply`); not for a page from the history. The values are read right before each call into the page:
    its tab may be given back meanwhile. Frames with no request of their own (`about:blank`,
    `srcdoc`) get it a moment late. Firefox itself makes `navigator.userAgent` follow the request's
    header, so after a reset the open page is told the browser's own.
  - Size: the tab moves to a popup window, which is resized until the page has exactly that size, and
    back to its window and group on reset. The user's window keeps its size and gets the focus back. A
    popup of the site that AutoDOM owns is resized itself; a popup of the user's is refused, and so is a tab
    the user may have opened (`staysPut`), which AutoDOM never moves. Asked for by
    `extension/background/tab-size.js` in both browsers; an error with `stuck` keeps the size on its record.
  - It ends on reset, when the tab closes or when the session ends, not on a detach. An adopted tab is
    given back through `onGiveBack`; without tab isolation the last client that asked ends it
    (`onRelease`, or 2 min without the server). Every page call has a limit of 2 s, tabs do not wait for
    each other, and `finish_session` says what could not be put back. A tab that closes comes back to its
    window first; when nothing else stays there, `keepHome` opens a blank tab, so that the window stays.
  - What a chat or the panel set (`kept`, by name) stays when the clients' sessions end. Reset, closing
    the tab and giving an adopted tab back end it all, and the one who set a value last counts.
  - The background page is kept awake while something is emulated: listeners for one tab cannot wake
    it. Kept in `chrome.storage.session` too (`__autodom_firefox_emulation`), in case it starts anew.
  - `emulating` runs `emulate`, `set_viewport` and `set_geolocation`: after an error it puts back what
    was set before the call, and the error names what it could not.
  - Offline, Firefox stays on the page before; `leavePage` makes that an error when the call itself
    lost the page. Closing never fails because of it.
  - Parts of an option have their own reason in `NOT_POSSIBLE`, as
    `Emulation.setDeviceMetricsOverride.mobile`; `_emulateParts` in the service worker asks for them.
- `extension/firefox/net-domain.js`: `Network.*` and the page's load events, made from
  `chrome.webRequest` and `webNavigation` for `debug-capture.js` and `har-recorder.js`.
  - A request is told once its headers are known: the content type decides what is redacted.
  - Bodies are copied with `filterResponseData`, only for a recording (`maxPostDataSize` above 0),
    each piece after the page has it; at most 1 MB each, 64 MB in all, for 10 s after the end.
  - A request the page's service worker answers gets its status from the page's performance entries;
    without one in 60 s it is told with status 0 and as uncertain. So is, after 60 s, each one without
    a `documentId` (a worker's, or a page's with `keepalive`).
  - Firefox sends no `Sec-Fetch-Mode` to plain http (except localhost); there `modeOf` tells a call that
    wants to read the answer by its `Origin`. A POST with a form's content type has one in any case, and `null` can,
    except with GET and HEAD, also be sent to the page's own site. If no
    content reached the page, that is a refused `XMLHttpRequest` (the page's record names it), or, for
    `fetch`, uncertain: the answer to a `no-cors` call brings none either when it is JSON or empty.
  - Firefox reports a cross-site answer the page may not read as a success. A missing or wrong
    `Access-Control-Allow-Origin` is seen here. Where it depends on cookies (`*`, or no
    `Allow-Credentials`), `isAllowed` decides: content that passes a stream filter reached the page, so it
    was allowed; of a refused answer nothing passes. Else a call that shows cookies (`Cookie` or
    `Sec-Fetch-Storage-Access`) was refused. Else the page's record. Without cookies to be seen nothing
    follows: a worker's call never has the second header. A request without `documentId` can be a worker's, so no page's record is used
    for it. It is judged by the headers as the browser made them, not as a rule sends them. Content is waited
    for at most 15 s after the end of a request, which a low emulated speed can exceed. What stays uncertain: an empty answer to a
    worker, and a worker's refused `XMLHttpRequest` with cookies to another site. Shared and service workers belong to no tab
    and are not captured.
  - `extension/firefox/page-records.js` matches the page's records (no IDs) by address, start and
    document. Preflights have none; a cancelled one can have the answer's status when that had
    begun, and a call cancelled at once has a record though no request is told. The page's clock is
    compared with the add-on's each time, because it can stand still while the computer sleeps. Where
    it stays open whose record it is, the request is uncertain: `uncertain` in the lists, also with `failedOnly`, and the entry's `comment` in a HAR.
    `har_entries` and `wait_for_request` with status `failed` leave them out and say so in `note`.
  - With access to some websites only, `webRequest` leaves out requests to the others. The network tools
    and a HAR's comment say so (`unseenRequests`). `network_rules` do not reach them either: `add` and
    `list` say so, and a rule that names only such a website is an error (`rulesReach`). A mock of
    the page's own calls needs no access.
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
- **Emulation, rules and captures on one tab.** Each has listeners and stream filters of its own, and ends
  by itself. A page's text passes all filters in turn; each lets go once its script is in, and none
  waits for another. Offline comes before the rules, except for a mock, which needs no request. A
  latency and a `delay` rule add up. A rule's header goes before the emulated user agent
  (`listenLast`). `emulate` sends `Network.enable` without parameters, which starts no capture here.

## Connected to

- **owns:** the set of attached tabs, the command table, the held dialogs, the hook's registration,
  the requests, bodies and paused calls of captured tabs, the emulation of each tab and its popup windows.
- **owned-by:** the background page.
- **joins:** [browser-adapter](browser-adapter.md), [sw-tool-handlers](sw-tool-handlers.md),
  [tab-size](tab-size.md) (sends the capture command).
- **looks-like-but-is-not:** `_debuggerAttached` in the service worker, which tracks the same tabs
  for both browsers.

## If you change this

- **Hits:** `tests/firefox-cdp-shim.test.mjs`, `tests/firefox-dialogs.test.mjs`,
  `tests/firefox-access.test.mjs`, `tests/firefox-recorder.test.mjs`, `tests/firefox-net-domain.test.mjs`,
  `tests/firefox-emulation.test.mjs`; end-to-end groups `capture`, `files`, `dialogs`, `network`,
  `restricted`, `media`, `emulation` and `csp`. Changing the
  expressions in `_stepSnap` or `toolUploadFile` breaks their match in `page-domain.js`.
- **Does not hit:** Chromium, which never loads these files.

## Surfaces

| Surface | Role |
|---|---|
| service worker | sends commands, listens to events |
| pages in AutoDOM's tabs | run `dialog-page.js`, `dialog-hook.js` and, while emulated, `emulation-page.js` |
| pages in captured or mocked tabs | run `console-hook.js`, `console-page.js`, `records-hook.js`, `mock-hook.js`, `mock-page.js` |

## See

- Source: `extension/firefox/cdp-shim.js`, `extension/firefox/page-domain.js`,
  `extension/firefox/dialogs.js`, `extension/firefox/dialog-hook.js`, `extension/firefox/dialog-page.js`,
  `extension/firefox/site-access.js`, `extension/firefox/recorder.js`,
  `extension/firefox/emulation-domain.js`, `extension/firefox/emulation-page.js`,
  `extension/firefox/net-domain.js`, `extension/firefox/page-records.js`, `extension/firefox/fetch-domain.js`, `extension/firefox/page-hooks.js`,
  `extension/firefox/console-hook.js`, `extension/firefox/console-page.js`,
  `extension/firefox/records-hook.js`, `extension/firefox/mock-hook.js`, `extension/firefox/mock-page.js`
