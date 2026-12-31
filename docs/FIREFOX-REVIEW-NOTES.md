# AutoDOM for Firefox: notes for Mozilla reviewers

AutoDOM lets the user's own AI tool (an IDE agent or a command-line client) work in the user's browser. It is distributed by its authors (unlisted). There is no AutoDOM server and no AutoDOM account.

## Local bridge

- The add-on opens one WebSocket to `ws://127.0.0.1:9876` (the port can be changed), where the AutoDOM bridge runs on the same computer. The user installs it with `npm install -g @aswincodes/autodom && autodom setup`.
- Bridge and add-on prove themselves to each other before anything else passes, with one-time challenges. The helper `com.autodom.bridge` makes the proofs over native messaging; its host manifest allows only this add-on's ID.
- `extension_pages` CSP is stricter than the default (`script-src 'self'`, `object-src 'none'`, `base-uri 'none'`, `form-action 'none'`, frames only of and by the add-on). It is declared also because the default one upgrades `ws://127.0.0.1` to TLS.

## Tools that run code in a page

- `execute_code`, `evaluate_script` and `execute_async_script` run JavaScript in the page the AI tool works on. The code comes from the user's AI tool through the bridge, or from the AI provider the user chose in the chat panel. That is a stated purpose of the add-on. They are in the highest risk class of AutoDOM's approval rules.
- The code never runs in the add-on's own pages. The add-on's logic is all in this package.
- The `userScripts` API is not used, and page CSP headers are not changed. Where a page's CSP forbids such code, the tool returns an error.

## Permissions that may need a reason

- `<all_urls>`, `scripting`, `tabs`, `webNavigation`: the user's AI tool works on the pages the user names.
- `webRequest`, `webRequestBlocking`: page dialogs are held until they are answered; network inspection and rules for a tab the tool works in.
- `webRequestFilterResponse`: reads response bodies when network capture is asked for.
- `cookies`: the cookie tools.
- `nativeMessaging`: starts the bridge and makes the proofs.

## Declared data types

Data goes to the bridge on this computer, which gives it to the AI tool that the user connected, and, when the user sets up the chat panel, to the AI provider they chose. Nothing goes to the authors.

- `websiteContent`: page text, structure and screenshots the tools return.
- `websiteActivity`: clicks, typing and network requests in tabs the tools work in.
- `browsingActivity`: addresses and titles of tabs.
- `authenticationInfo`: cookies, when a cookie tool is called.

## Source

No minified, bundled or generated code. Source: https://github.com/eziocode/autodom-extension. `node scripts/build-extensions.mjs` copies `extension/` to `dist/firefox` and derives its `manifest.json` (`scripts/firefox-manifest.mjs`).
