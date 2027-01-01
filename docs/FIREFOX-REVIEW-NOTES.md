# AutoDOM for Firefox: notes for Mozilla reviewers

AutoDOM lets the user's own AI tool work in the user's browser. Its authors run no server.

Update of the listed 2.1.0. New: `nativeMessaging` (proof of who links), `webRequest*`, `notifications`, `downloads`, `alarms`, `tabGroups`, `webNavigation`. 2.1.0 declared no data; now all that tools hand on is declared.

## Local bridge

- One WebSocket to `ws://127.0.0.1:9876` (or another port): the AutoDOM bridge on the same computer, installed with `npm install -g @aswincodes/autodom && autodom setup`.
- Bridge and add-on first prove themselves to each other by one-time challenge. The helper `com.autodom.bridge` (native messaging, this add-on only) makes the proofs.
- The `extension_pages` CSP is stricter than the default. That would upgrade `ws://127.0.0.1` to TLS.

## Code run in pages

- `execute_code`, `evaluate_script`, `execute_async_script`: JavaScript from the user's AI tool, or from the AI provider chosen in the chat, runs in the page being worked on. Highest risk class of the approval rules. It never runs in the add-on's pages, whose code is all in this package. Page CSP is not changed; where it forbids such code, the tool returns an error.
- Packaged scripts wrap page functions: `alert`, `confirm`, `prompt` (all pages while linked, soon undone outside AutoDOM's tabs); `console`, `fetch`, `XMLHttpRequest`, `navigator` values, `window.open` and pointer capture only in a tab a tool works in.

## Permissions

- `<all_urls>`, `activeTab`, `scripting`, `tabs`, `tabGroups`, `webNavigation`: read, use and photograph the pages worked on; group its tabs.
- `webRequest`: wait for requests; network tools.
- `webRequestBlocking`: hold a page dialog until it is answered; block, delay or change one tab's requests for `network_rules` and emulation.
- `webRequestFilterResponse`: copy bodies for a recording; hold a new page's text until our script is in it; slow a download for an emulated speed. Content is not altered.
- `cookies`: cookie tools. `downloads`: list, await, save files.
- `storage`: settings, rules, schedules, run history, saved workflows with the text they type. `alarms`: schedules, reconnecting.
- `notifications`: waiting approvals, scheduled runs. `clipboardWrite`: copy buttons.
- `nativeMessaging`: start the bridge, make the proofs.
- Private windows: only if the user allows it. Exceptions to "nothing is kept": SECURITY.md, "Incognito windows".

## Declared data

It goes to the local bridge and on to the user's AI tool, and to the AI provider the user sets up. Nothing goes to the authors.

- `websiteContent`: page text and pictures.
- `websiteActivity`: clicks, typing, requests in its tabs.
- `browsingActivity`: tab addresses and titles.
- `authenticationInfo`: cookies, for cookie tools and recordings.

## Source

Not minified or bundled: https://github.com/eziocode/autodom-extension. `node scripts/build-extensions.mjs` copies `extension/` to `dist/firefox` and makes its `manifest.json`.
