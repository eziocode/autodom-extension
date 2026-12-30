# Firefox Support Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every AutoDOM tool and service works in Firefox 153+ with the same contract as Chromium, or returns a clear error, from one codebase and one build command.

**Architecture:** The tools keep calling a DevTools-style interface. On Chromium that interface *is* `chrome.debugger`. On Firefox it is a shim that answers the same commands with `webRequest`, `tabs.captureTab` and page hooks, so tool logic and response formats stay shared. One adapter, `AutoDOMBrowser`, holds every browser difference and is chosen by feature detection. The Firefox manifest is generated from the Chromium one.

**Tech Stack:** Chrome MV3 and Firefox MV3 (event page), Node 20.19+/22.12+/23+, `node --test`, Marionette for driving Firefox, `web-ext` for lint and signing.

**Spec:** `docs/superpowers/specs/2026-12-30-firefox-support-audit.md` (audit table, measurements, decisions 1–4). Read it first.

Work on branch `feat/firefox-support`, cut from `main` at `1ad29fc` (v8.6.2). The owner accepted decisions 1–4 as recommended on 2026-12-30.

## Global Constraints

- One shared codebase. Browser differences live only in `extension/background/browser-adapter.js` and `extension/firefox/`. No `IS_FIREFOX` and no user-agent checks in tools.
- Tool names, schemas, response formats and error formats stay identical. Errors stay `{ error: "<text>" }`.
- Impossible features return exactly `<tool or option> is not possible in Firefox: <reason>`. Never a false success and never a silent skip.
- The `confirm_action` / `cancel_action` flow and both risk-tier tables are unchanged.
- `strict_min_version` is `153.0`. Add-on ID is `autodom@eziocode.github.io`.
- `extension/manifest.json` stays the Chromium manifest, with its `key`. Chromium never loads anything in `extension/firefox/`.
- Do not use the `userScripts` API and do not relax page CSP headers (Mozilla policy).
- Nothing is submitted to Mozilla. `web-ext sign` runs only from the manual workflow input in Task 9, after the owner says so.
- Tests never touch the real home folder, `~/AutoDOM`, real browser profiles, real `NativeMessagingHosts` folders, the registry, or ports 9876–9880. Firefox runs with a throwaway profile.
- Before changing a shared helper, list its callers and run each caller's tests.
- After every task: `node --test tests/*.test.mjs` stays at 0 failures (baseline 1086 pass, 1 skipped), and the Chrome end-to-end run matches the Task 2 baseline.
- A map card that cites changed code is updated in the same task, then `python3 -I map/_tools/index.py objects/<cluster>` and `python3 -I map/_tools/links.py map`.

## Review Focus

1. **An agent never answers a held dialog** (it crashed, or the bridge restarted). The page must not stay frozen: the dialog is released to the native one after 5 minutes, on `finish_session`, or on takeover. → Task 5
2. **A site with a service worker opens a dialog.** The worker may see the held request first; the page must still block and get the answer, or fall back to the native dialog. → Task 5
3. **Streaming or very large responses during network capture** (server-sent events, video). They reach the page without delay, and stored bodies are capped. → Task 6
4. **The user revokes site access mid-session.** The next tool call names the cause and the fix, and works again after access is granted, without a restart. → Task 8
5. **The native helper was never registered for Firefox.** The panel says "Run `autodom setup`, then restart Firefox", not a generic connection error. → Task 3

---

### Task 1: One build, two packages

**Files:**
- Create: `scripts/firefox-manifest.mjs`, `scripts/build-extensions.mjs`
- Modify: `scripts/build-chrome.sh` (exclude `/firefox/`), `.github/workflows/build.yml`
- Test: `tests/firefox-manifest.test.mjs`

**Interfaces:**
- Produces: `toFirefoxManifest(chromeManifest: object): object`; `FIREFOX_ID`, `FIREFOX_MIN_VERSION`. `node scripts/build-extensions.mjs` writes `dist/chrome/`, `dist/firefox/`, `dist/autodom-chrome-<v>.zip`, `dist/autodom-firefox-<v>.zip`.

- [ ] **Step 1: Write the failing tests**

```js
const m = toFirefoxManifest(chrome);
assert.equal(m.version, chrome.version);
for (const k of ["key", "update_url", "side_panel", "storage"]) assert.equal(k in m, false);
for (const p of ["debugger", "sidePanel", "offscreen"]) assert.equal(m.permissions.includes(p), false);
for (const p of ["webRequestBlocking", "webRequestFilterResponse"]) assert.ok(m.permissions.includes(p));
assert.deepEqual(m.optional_permissions ?? [], []);
assert.equal(m.background.service_worker, undefined);
assert.equal(m.background.scripts.at(-1), "background/service-worker.js");
assert.equal(m.content_security_policy.extension_pages, "script-src 'self'");
assert.deepEqual(m.browser_specific_settings.gecko, {
  id: "autodom@eziocode.github.io", strict_min_version: "153.0",
  update_url: "https://eziocode.github.io/autodom-extension/firefox-updates.json",
  data_collection_permissions: { required: ["websiteContent", "websiteActivity", "browsingActivity", "authenticationInfo"] },
});
assert.deepEqual(m.sidebar_action, { default_panel: "sidepanel/index.html", default_title: "AutoDOM", default_icon: chrome.icons, open_at_install: false });
assert.equal(m.commands["toggle-chat-panel"].suggested_key.default, "Alt+Shift+K");
assert.equal(m.commands["toggle-inline-ai"].suggested_key.default, "Alt+Shift+L");
```

  Second test, `background scripts match importScripts order`: parse the `importScripts(...)` names from `service-worker.js` and assert they equal `background.scripts` minus the `firefox/` files and the worker itself. Third test: the Chromium zip and folder contain no `firefox/` path, and `dist/chrome/manifest.json` is byte-identical to `extension/manifest.json`.

- [ ] **Step 2: Run** `node --test tests/firefox-manifest.test.mjs`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement.** `build-extensions.mjs` calls `build-chrome.sh`, then writes the Firefox folder and zip.
- [ ] **Step 4: Run** the tests and `npx --yes web-ext@latest lint -s dist/firefox`. Expected: PASS; lint reports 0 errors. List any warnings in the commit body.
- [ ] **Step 5: Commit** `build: generate Chrome and Firefox packages from one command`

### Task 2: End-to-end harness for both browsers

Built before any behaviour change, so it records today's Chrome results as the baseline.

**Files:**
- Create: `tests/e2e/run.mjs`, `tests/e2e/cases.mjs`, `tests/e2e/fixture-server.mjs`, `tests/e2e/mcp-client.mjs`, `tests/e2e/firefox.mjs`, `tests/e2e/chrome.mjs`, `tests/e2e/baseline-chrome.json`

**Interfaces:**
- Produces: `node tests/e2e/run.mjs --browser chrome|firefox [--group <name>] [--headed]`. It prints one row per case and writes `dist/e2e/<browser>.json` as `[{ tool, case, status: "pass"|"fail"|"limitation", ms, detail }]`.
- A case is `{ tool, name, group, args, check(result, page), firefox?: { error: RegExp } }`. `firefox.error` is an approved limitation: the case passes there only if the tool returns that error.
- Each driver exports `launch({ extensionDir, headed }) → { page(urlPart) → { eval(js) }, restart(), close() }`.

- [ ] **Step 1: Write the drivers.** Firefox: Marionette over TCP, `Addon:Install` with `temporary: true`, and a fixed origin through the `extensions.webextensions.uuids` pref. Chrome: `--remote-debugging-pipe --enable-unsafe-extension-debugging` with `Extensions.loadUnpacked`; `CHROME_BIN` overrides the binary. The server runs with a temporary `HOME` and `TMPDIR`, its own port and `AUTODOM_BROKER=0`; the extension gets that port through `mcpPort` storage.
- [ ] **Step 2: Write the cases.** At least one per name in the audit's tool table, and `run.mjs` fails if a tool from `tools/list` or `use_tool` has no case. `check` reads the page itself, not only the tool's reply. Groups: `core`, `frames` (same- and cross-origin), `shadow`, `editable`, `files`, `tabs`, `dialogs`, `csp`, `restricted`, `network`, `emulation`, `capture`, `lifecycle`. Turn Firefox's popup blocker back on (`dom.disable_open_during_load: true`), because Marionette disables it.
- [ ] **Step 3: Run the groups in parallel on Chrome.** Save `baseline-chrome.json`. A Chrome failure here is an existing bug: list it for the owner, do not fix it in this branch.
- [ ] **Step 4: Run on Firefox** with the Task 1 build. Expected: failures match the audit's "Shim", "Different" and "Not possible" rows. Investigate any other failure before going on.
- [ ] **Step 5: Commit** `test: add an end-to-end suite that drives Chrome and Firefox`

### Task 3: Adapter, event page and link

**Files:**
- Create: `extension/background/browser-adapter.js`, `extension/firefox/adapter.js`
- Modify: `extension/background/service-worker.js`, `server/index.js` (`verifyClient`), `server/native-host.js`, `server/native-host-install.js`, `server/setup/platform.js`, `server/setup/cli.js`
- Test: `tests/browser-adapter.test.mjs`, `tests/native-host-install.test.mjs`, `server/test/test-wsauth.mjs`, `server/test/test-multi-browser.cjs`

**Interfaces:**
- Produces `globalThis.AutoDOMBrowser`:
  - `engine: "chromium" | "gecko"`, `name(): string`
  - `cdp`: `chrome.debugger` on Chromium, the Task 4 shim on Firefox
  - `can: { trustedInput, axTree, cspEval, tabSound }` (booleans)
  - `keepAwake(on: boolean): void`, `panel.toggle(windowId): Promise<boolean>`
  - `notPossible(what: string, reason: string): { error: string }`
- Produces on the server: `firefoxProof(authToken, origin, challenge): string | null` = hex HMAC-SHA256, keyed with the auth token, of `JSON.stringify(["autodom-firefox-extension", origin, challenge])`. Native command `{ cmd: "link-token", port, origin, challenge }` → `{ ok, proof }`.
- Socket messages for a Firefox origin: bridge `LINK_CHALLENGE { challenge }`, add-on `LINK_PROOF { proof }`, bridge `LINK_ACCEPTED`. (First built with a token in the socket address; replaced because the address is not private inside a browser and the token could be used again.)

- [ ] **Step 1: Write the failing tests**
  - `chromium adapter is a pass-through`: `AutoDOMBrowser.cdp === chrome.debugger`, `engine === "chromium"`, every `can` flag is `true`, `keepAwake(true)` starts no timer.
  - `no browser checks outside the adapter`: no match for `IS_FIREFOX|isFirefox\(` in `extension/background/*.js`.
  - `keepAwake on gecko calls getPlatformInfo every 20 s and stops when off`.
  - `gecko name is Firefox`.
  - Socket auth, all with a `moz-extension://` origin: the right proof for the bridge's challenge is accepted with `_authBy === "origin"`; no proof, a wrong proof, a proof for another origin and a used proof are refused. A socket that has not proven itself can do nothing, and closes after 10 s. Every existing case is unchanged.
  - `link-token` answers only when the helper's caller argument is `autodom@eziocode.github.io`.
  - The Firefox host manifest has `allowed_extensions: ["autodom@eziocode.github.io"]` and no `allowed_origins`, in `Mozilla/NativeMessagingHosts` (macOS), `.mozilla/native-messaging-hosts` (Linux) and `HKCU\Software\Mozilla` (Windows). Chromium manifests are unchanged.
  - Two fake browsers, "Chrome" and "Firefox", linked together: client A bound to Chrome and client B bound to Firefox each get replies only from their own browser. When Firefox closes, B gets the existing `BROWSER_CLOSED_RESULT` once.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** Replace each `chrome.debugger` use with `AutoDOMBrowser.cdp` and each `IS_FIREFOX` branch with a `can` flag. On Firefox, the socket opens without a token; the helper makes the proof for the bridge's challenge, and the link counts from `LINK_ACCEPTED`. `keepAwake` follows the existing `_bridgeLongIdle()` rule, so an idle Firefox can still sleep. With no helper, the status text is exactly ``Run `autodom setup`, then restart Firefox.``
- [ ] **Step 4: Run** the unit tests, the process tests in `server/test/`, and `run.mjs --group lifecycle` on both browsers. Expected: the link survives 90 s idle, a server restart and a browser restart.
- [ ] **Step 5: Commit** `feat: link Firefox to the bridge through one browser adapter`

### Task 4: Firefox shim, screenshots and uploads

**Files:**
- Create: `extension/firefox/cdp-shim.js`, `extension/firefox/page-domain.js`
- Create: `server/upload-bytes.js`
- Modify: `server/index.js` (`GET_UPLOAD_CONTENTS`), `extension/background/service-worker.js` (`toolUploadFile`)
- Test: `tests/firefox-cdp-shim.test.mjs`, `tests/upload-bytes.test.mjs`

**Interfaces:**
- Produces: `AutoDOMFirefoxCdp` with `attach`, `detach`, `sendCommand`, `onEvent`, `onDetach`, matching `chrome.debugger`. `registerDomain(name, { [method]: async (tabId, params) => result })` and `emit(tabId, method, params)` for Tasks 5–7. An unknown method rejects with `<method> is not possible in Firefox: <reason>`, with reasons from one table, `NOT_POSSIBLE`.
- Uploads: the `upload_file` call frame is the same for every browser and goes out at once. Where `can.localFiles` is false, the tool, after every gate and check, sends `GET_UPLOAD_CONTENTS { id }` with the call's own ID. The server process that owns the socket answers `UPLOAD_CONTENTS { id, fileData: [{ name, type, base64 }] }` or `{ id, error }`: only on the socket the call was sent to, only while it is pending, once, and from the paths it kept with the call. Contents are never logged, audited or recorded. (First built with `fileData` in the call frame; replaced because the read moved the upload behind the client's next call and happened before the user's rules were asked.)

- [ ] **Step 1: Write the failing tests**
  - Attach then detach fires `onDetach`; closing the tab fires it too.
  - `Page.captureScreenshot` with `clip {x:0,y:0,width:1200,height:4000,scale:1}` calls `captureTab` with that `rect` and never `tabs.update`; `format:"webp"` returns WebP data.
  - Upload: two files into a `multiple` input give the right names, sizes and one `change` event; a single input refuses two files with today's message.
  - A missing path, a folder, and a total over 20 MB each return `Upload failed: …` with the reason. The call frame is the same in both browsers, an upload keeps its place before the next call, and nothing is read for a call the rules refuse or hold.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests and groups `capture`, `files` on both browsers. Expected: PASS, and the user's active tab never changes during a capture.
- [ ] **Step 5: Commit** `feat: screenshots, step frames and uploads in Firefox`

### Task 5: Dialogs

**Files:**
- Create: `extension/firefox/dialog-hook.js` (content script, isolated world, all frames, `document_start`), `extension/firefox/dialogs.js`
- Test: `tests/firefox-dialogs.test.mjs`; `dialogs` group in `tests/e2e/cases.mjs`

**Interfaces:**
- Consumes: `registerDomain`, `emit` (Task 4).
- Produces: events `Page.javascriptDialogOpening { type, message, defaultPrompt }` and `Page.javascriptDialogClosed`; command `Page.handleJavaScriptDialog { accept, promptText }`. `handle_dialog` itself does not change.

Mechanism, proven in the audit: the hook replaces `alert`, `confirm` and `prompt` with `exportFunction`, then sends a synchronous request to `<origin>/__autodom_dialog__`. A blocking `webRequest` listener holds it. To answer, the extension writes the answer into the hook's isolated world, then cancels the request. In tabs AutoDOM does not own, the answer is "use the native dialog". The hook is registered only while linked and `dialogWatch` is not `off`.

- [ ] **Step 1: Write the failing tests**
  - Browser cases: click opening `confirm` returns with the dialog reported, then `accept` gives the page `true` and `dismiss` gives `false`; `prompt` returns the typed text, its default, or `null`; the same in an iframe, under `default-src 'self'`, and from the first inline script.
  - The fixture server never receives a `__autodom_dialog__` request.
  - `connect-src 'none'`: the tool reports the dialog open and says only the user can answer it.
  - A user's own tab shows its native dialog.
  - Review Focus 1: after 5 minutes (injected clock), `finish_session`, or takeover, the held page gets its native dialog.
  - Review Focus 2: a page controlled by a service worker that answers every fetch still blocks and gets the agent's answer, or shows the native dialog.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** group `dialogs` on both browsers. Expected: PASS.
- [ ] **Step 5: Commit** `feat: answer page dialogs in Firefox`

### Task 6: Console, network, HAR and rules

**Files:**
- Create: `extension/firefox/net-domain.js`, `extension/firefox/console-hook.js`, `extension/firefox/mock-hook.js`
- Modify: `extension/background/service-worker.js` (`source` value only)
- Test: `tests/firefox-net-domain.test.mjs`; `network` group

**Interfaces:**
- Consumes: `registerDomain`, `emit`.
- Produces the events and commands that `debug-capture.js` and `har-recorder.js` already use (`Network.*`, `Runtime.consoleAPICalled`, `Runtime.exceptionThrown`, `Log.entryAdded`, `Network.getResponseBody`) and `Fetch.*` for `network_rules`. Those two recorder files do not change. `source` is `"webrequest"` for network and `"page"` for console.

- [ ] **Step 1: Write the failing tests**
  - Feed recorded `webRequest` sequences (success, redirect, failure, cached, POST body) and assert the emitted events produce the same `getNetwork()` and HAR rows as the Chromium fixture in `tests/har-recorder.test.mjs`, apart from fields Firefox lacks. List those fields in the test.
  - Review Focus 3: an event stream reaches the page chunk by chunk; a stored body stops at the existing HAR body cap and is marked truncated.
  - Rules: `block` fails; `delay` waits; `modify` sets and removes headers; `mock` returns status 418, a custom header and a JSON body to `fetch` and to `XMLHttpRequest`, also under `default-src 'self'`, and **the fixture server receives no request**. A mocked image is cancelled and the rule reports it as not deliverable. `times`, `remove`, `clear` and `finish_session` stop rules.
  - Console: logs from the first inline script after a reload, uncaught errors, unhandled rejections and CSP violations are captured.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** Hooks install only on tabs being captured or mocked, and are removed when capture stops.
- [ ] **Step 4: Run** group `network` on both browsers. Expected: PASS.
- [ ] **Step 5: Commit** `feat: network, console, HAR and network rules in Firefox`

### Task 7: Emulation, code execution and clear limits

**Files:**
- Create: `extension/firefox/emulation-domain.js`
- Modify: `extension/background/service-worker.js` (`toolEmulate`, `toolSetViewport`, `toolExecuteCode`, cookie tools)
- Test: `tests/firefox-emulation.test.mjs`; groups `emulation`, `csp`

**Interfaces:**
- Consumes: `registerDomain`, `notPossible`, `can`.
- Produces: `Emulation.setGeolocationOverride`, `Emulation.setUserAgentOverride`, `Emulation.setDeviceMetricsOverride`, `Network.emulateNetworkConditions` and their resets.

- [ ] **Step 1: Write the failing tests**
  - Geolocation, user agent (header and `navigator.userAgent`), offline and latency work, survive a navigation, and end on reset.
  - Viewport 375×667 gives exactly those inner sizes; reset returns the tab to its window and group; the user's own window is not resized; focus returns to the user's window.
  - `emulate { userAgent, timezone }` on Firefox changes **nothing** and returns `emulate timezone is not possible in Firefox: …`. Unsupported options are checked before any are applied.
  - `print_to_pdf`, `performance_start_trace`, `performance_stop_trace`, `emulate_media`, `take_snapshot mode:"ax"`, `hover trusted:true`, `click_at_coordinates trusted:true` and `drag_and_drop mode:"mouse"` each return the `is not possible in Firefox` error.
  - On a strict-CSP page the three code tools return `… is not possible in Firefox: this page's security policy blocks code, and …`; on a normal page they work.
  - In a container tab, cookie tools read and write that container's cookies.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** Check whether `evaluate_script` and `execute_async_script` have a CSP fallback on Chromium (they do not today); do not add one here.
- [ ] **Step 4: Run** groups `emulation`, `csp` on both browsers. Expected: PASS or approved limitation.
- [ ] **Step 5: Commit** `feat: emulation in Firefox, and clear errors for what it cannot do`

### Task 8: Panel, access prompts and recording

**Files:**
- Create: `extension/firefox/recorder.js`
- Modify: `extension/background/service-worker.js` (command and action handlers, `executeInTab` errors, diagnostics), `extension/background/media-tools.js`, `extension/popup/popup.js`, `extension/popup/popup.html`, `extension/content/chat-panel.js`, `extension/background/providers.js` (Ollama hint)
- Test: `tests/firefox-access.test.mjs`, `tests/browser-adapter.test.mjs`; group `restricted`

**Interfaces:**
- Consumes: `panel.toggle`.
- Produces: `AutoDOMBrowser.siteAccess(): Promise<boolean>`; recorder replies in the same shape as `offscreen.js` (`AUTODOM_REC_*`).

- [ ] **Step 1: Write the failing tests**
  - On Firefox, `sidebarAction.toggle()` runs before any `await` in the command and toolbar handlers. Chromium handlers are unchanged.
  - Review Focus 4: with access revoked, a tool returns `AutoDOM has no access to websites in Firefox. Open the AutoDOM panel and choose "Allow access to websites".` After granting, the next call works with no restart.
  - With access granted, `addons.mozilla.org`, `about:config` and the PDF viewer return a restricted-page error, not the access error.
  - A synthetic click whose `window.open` is blocked adds `page_changes.popup_blocked: { url }`.
  - Recording start, status and stop return a playable WebM; the existing size and time caps apply; the start reply says it has no sound.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** The "Allow access to websites" button calls `permissions.request({ origins: ["<all_urls>"] })` directly in its click handler.
- [ ] **Step 4: Check headed** in Firefox: toolbar click, both shortcuts, the settings view inside the sidebar, the in-page overlay, light and dark themes. Keep screenshots.
- [ ] **Step 5: Commit** `feat: Firefox sidebar, site access prompt and tab recording`

### Task 9: Updates, install and signing

**Files:**
- Modify: `scripts/build-update-manifests.mjs`, `scripts/verify-update-channel.mjs`, `.github/workflows/release.yml`, `extension/popup/popup.js`, `extension/background/service-worker.js` (update text), `server/setup/cli.js`, `server/setup/platform.js`
- Create: `scripts/dev-firefox.mjs`, `docs/FIREFOX-REVIEW-NOTES.md`
- Test: `tests/firefox-updates.test.mjs`, `tests/update-flow.test.mjs`, `tests/setup-cli.test.mjs`

**Interfaces:**
- Produces: `firefox-updates.json` = `{ addons: { "autodom@eziocode.github.io": { updates: [{ version, update_link, update_hash: "sha256:<hex>" }] } } }`. `node scripts/dev-firefox.mjs` builds, then starts Firefox with the add-on loaded for that session.

- [ ] **Step 1: Write the failing tests**: exact JSON shape; `updates.xml` and `updates.json` output unchanged; without `--xpi-url` no Firefox file is written; on Firefox the update button explains that Firefox updates the add-on itself and never offers the unpacked update; `autodom setup` lists Firefox and prints the signed .xpi link.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** In `release.yml`, add input `sign_firefox` (default `false`) and a job that runs `web-ext sign --channel unlisted` only when it is `true` and both secrets exist. The normal release never contacts Mozilla. The review notes explain the local bridge, the page-code tools and the declared data types.
- [ ] **Step 4: Test the update path locally.** Serve two builds over HTTPS from a temporary server into a throwaway Firefox Developer Edition profile that allows unsigned add-ons, and confirm the version changes. If that edition is not available, mark this **untested** in the report.
- [ ] **Step 5: Commit** `feat: Firefox install, update channel and opt-in signing`

### Task 10: Docs, full verification and report

**Files:**
- Modify: `README.md`, `INSTALL.md`, `UPDATES.md`, `SECURITY.md`, `CHANGELOG.md`, `enterprise/README.md` (Firefox `policies.json`), `map/` cards for the worker, socket auth, native host, offscreen, update manifest and content scripts

- [ ] **Step 1: Write the docs.** README covers Firefox install (signed and temporary), minimum version 153, and the limitations list from the audit.
- [ ] **Step 2: Run everything fresh**, in parallel where the parts are independent: unit tests, `server/test/` process tests, Code Mode benchmark, map link check, all end-to-end groups on Chrome and on Firefox 162 and 153 ESR. Expected: 0 failures; Chrome matches `baseline-chrome.json`.
- [ ] **Step 3: Run Chrome and Firefox linked to one server together** and confirm commands reach the bound browser through a restart of each.
- [ ] **Step 4: Write the report**: tool | Chrome result | Firefox result | notes, from the two JSON files, plus files changed and remaining gaps. Anything not run is marked **untested**; Windows and Linux are untested unless run there.
- [ ] **Step 5: Commit** `docs: Firefox install, minimum version and limitations`
