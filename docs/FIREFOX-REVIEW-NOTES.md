# AutoDOM for Firefox: notes for Mozilla reviewers

AutoDOM lets the user's own AI tool (IDE agent or command-line client) work in the user's browser. Unlisted. There is no AutoDOM server or account.

## Local bridge

- One WebSocket to `ws://127.0.0.1:9876` (or another port): the AutoDOM bridge on the same computer, installed with `npm install -g @aswincodes/autodom && autodom setup`.
- Bridge and add-on prove themselves to each other first, with one-time challenges. The helper `com.autodom.bridge` (native messaging, for this add-on only) makes the proofs.
- The `extension_pages` CSP is stricter than the default. It is declared because the default upgrades `ws://127.0.0.1` to TLS.

## Code run in pages

- `execute_code`, `evaluate_script`, `execute_async_script`: JavaScript from the user's AI tool, or from the AI provider chosen in the chat, runs in the page being worked on. A stated purpose, in the highest risk class of the approval rules. It never runs in the add-on's pages, whose code is all in this package. `userScripts` is not used, page CSP is not changed; where it forbids such code, the tool returns an error.
- Packaged scripts wrap page functions: `alert`, `confirm`, `prompt` (all pages while linked, soon undone in tabs that are not AutoDOM's); `console`, `fetch`, `XMLHttpRequest`, `navigator` values, `window.open` and pointer capture only in a tab a tool works in. `session-border.js` marks such tabs.

## Permissions

- `<all_urls>`, `activeTab`, `scripting`, `tabs`, `tabGroups`, `webNavigation`: read, use and photograph the pages the user's AI tool works on; its tabs get their own group.
- `webRequest`: wait for requests; network tools.
- `webRequestBlocking`: hold a page dialog until it is answered (a request that never leaves); block, delay or change one tab's requests for `network_rules` and emulation.
- `webRequestFilterResponse`: copy bodies for a recording; hold a new page's text until our script is in it (console, network, HAR, mocks, emulation); slow a download for an emulated speed. Content is not altered.
- `cookies`: cookie tools. `downloads`: list, wait for and save files.
- `storage`: settings, approval rules, schedules, run history, saved workflows with the text they type. `alarms`: schedules, reconnecting.
- `notifications`: waiting approvals, scheduled runs. `clipboardWrite`: copy buttons.
- `nativeMessaging`: start the bridge, make the proofs.

## Declared data

It goes to the local bridge, which gives it to the user's AI tool, and to the AI provider the user sets up. Nothing goes to the authors.

- `websiteContent`: page text, structure, screenshots.
- `websiteActivity`: clicks, typing, requests in tabs being worked in.
- `browsingActivity`: tab addresses and titles.
- `authenticationInfo`: cookies, for the cookie tools and recordings.

## Source

Not minified or bundled: https://github.com/eziocode/autodom-extension. `node scripts/build-extensions.mjs` copies `extension/` to `dist/firefox` and makes its `manifest.json`.
