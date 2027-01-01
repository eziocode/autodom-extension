# Firefox support: audit and design

Status: **approved 2026-12-30**, with decisions 1–4 as recommended.

Goal: every AutoDOM tool and service behaves the same in Firefox as in Chromium, from one codebase, with no Chromium regressions. Where Firefox cannot do something, the tool returns a clear error with the reason.

## How this was checked

- **Code**: `extension/` and `server/` at `eb5b303` (v8.6.0).
- **MDN**: browser-compat-data 8.1.14 (2026-12-17), plus the MDN and Extension Workshop pages linked below.
- **Real Firefox 162.0.2** (macOS, headless, throwaway profile): API probes, then AutoDOM's unmodified code with a generated Firefox manifest, driven MCP client → server → extension → page. Marked **[run]**.
- Marked **[docs]**: from MDN only. Marked **[untested]**: still to be proven by the end-to-end suite.
- Chromium baseline: `node --test tests/*.test.mjs` gave 1077 pass, 0 fail, 1 skipped; at `1ad29fc` (v8.6.2, the branch base) it gives 1086, 0 and 1. The Chrome end-to-end baseline has not been run yet (plan task 2).

AutoDOM shipped a Firefox build until 2.2.2 (2026-04-29), then dropped it. Its manifest is in git history (`cb5ff85^:extension/manifest.firefox.json`). Some `IS_FIREFOX` branches remain in the service worker.

## Status words

| Word | Meaning |
|---|---|
| **As is** | Works in Firefox with today's code |
| **Shim** | Same logic, small adapter underneath |
| **Different** | Needs its own Firefox implementation, same tool contract |
| **Not possible** | No Firefox extension API can do it; returns a clear error |

## Services

| Service | chrome.* APIs | Firefox | Finding and replacement |
|---|---|---|---|
| Background | service worker, `importScripts` | **Shim** | `background.service_worker` is unsupported. Use `background.scripts` in the same order as the `importScripts` calls. Loads without errors [run]. |
| Bridge socket | `WebSocket` | **Shim** | The default MV3 policy upgrades `ws://127.0.0.1` to TLS, so the link never forms [run]. Declaring `content_security_policy.extension_pages: "script-src 'self'"` fixes it [run]. |
| Staying alive | `offscreen`, `alarms`, socket keepalive | **Different** | Firefox suspends the event page after 30 s **even while WebSocket messages flow in either direction** [run]. Messages to self, `storage` calls and pending fetches do not help [run]. Calling `runtime.getPlatformInfo()` every 20 s does: alive at 68 s with the default timeout [run]. Alarms wake it after suspension. |
| Bridge sign-in (origin check) | `Origin` header | **Different** | Chromium's extension ID is fixed. Firefox gives every install a random `moz-extension://<uuid>`, so the server rejects it. Allowing all `moz-extension://` origins would let any add-on in. Replacement: the bridge sends a one-time challenge, and the native helper, which Firefox lets only our add-on ID call, makes the proof for it. No reusable secret is sent. |
| Native helper | `runtime.sendNativeMessage` | **Shim** | Needs `allowed_extensions` (not `allowed_origins`) and Mozilla's own folders and registry keys [docs]. |
| Two browsers at once | server browser registry | **Shim** | Routing already exists: each agent is bound to one browser. Firefox labels itself "Chromium" today because `navigator.userAgentData` is missing [run]. Fix the label, then prove routing. |
| Chat panel | `sidePanel`, `runtime.connect` | **Different** | `sidebar_action` with `sidebarAction.toggle()`. It must be called directly in the user's click, before any `await` [run: rejected otherwise]. |
| Toolbar button, badge | `action` | **As is** | Click opens the sidebar through `action.onClicked`. |
| Shortcuts | `commands` | **Shim** | An extension cannot override a shortcut Firefox already uses [docs]. Ctrl+Shift+K opens the Web Console. Firefox build uses Alt+Shift+K and Alt+Shift+L [untested]. |
| Settings popup, storage | `storage.local/session` | **As is** | [run] |
| Admin policy | `storage.managed` | **Shim** | Works through Firefox policies; throws when no policy exists, which the code already handles. No schema support, so the `storage` manifest key is removed. |
| Tab groups | `tabGroups`, `tabs.group` | **As is** | Needs Firefox 139+ [run]. |
| Site access | `host_permissions` | **Different** | Users can revoke it. Detect with `permissions.contains` and `onRemoved`; ask with a button that calls `permissions.request`. |
| Schedules, workflows, notifications | `alarms`, `storage`, `notifications` | **As is** | Alarms do not survive a browser restart, so they are recreated at start-up. The code already does this [untested in Firefox]. |
| Step snapshots | `debugger` | **Shim** | Uses `tabs.captureTab`, no debugger needed. |
| Tab recording (chat only) | `tabCapture`, `offscreen` | **Different** | Neither exists. The event page records frames from `captureTab` into `MediaRecorder` [run]. **Video only, no sound.** |
| AI providers | `fetch` | **As is** | The same CSP change keeps `http://localhost` providers working. The Ollama hint must also name `moz-extension://*`. AutoDOM has no account sign-in of its own; "sign-in" is the CLI's state, read by the server. |
| Built-in AI in the chat panel | Chrome's Prompt API | **Not possible** | Chrome-only. The panel already treats it as unavailable. |
| Updates | `runtime.requestUpdateCheck`, `update_url` | **Different** | `requestUpdateCheck` is missing. Firefox updates a signed .xpi from its own JSON file. The existing `updates.json` has another format, so Firefox gets `firefox-updates.json`. |
| Native packaging | manifest `key`, zip | **Different** | Fixed add-on ID, Mozilla-signed .xpi. |

## Tools

`browser_*` aliases follow the tool they map to.

| Tools | chrome.* APIs | Firefox | Notes |
|---|---|---|---|
| navigate, open_new_tab, list_tabs, switch_tab, close_tab, wait_for_new_tab, pin_tab, unpin_tab, get_pinned_tab, finish_session | `tabs`, `tabGroups`, `windows` | **As is** | [run: navigate, open_new_tab, list_tabs, finish_session]. `about:`, `chrome:` and `file:` addresses are refused by Firefox; error text to be made clear. |
| click, type_text, fill_form, press_key, key_down, key_up, select_option, scroll, double_click, right_click, middle_click, force_click, click_by_index, type_by_index, batch_actions | `scripting` | **As is** | [run, except type_by_index]. Events are `isTrusted: false` in **both** browsers today. |
| hover, click_at_coordinates | `scripting`, `debugger` | **As is**; `trusted:true` **Not possible** | Default mode works [run]. |
| drag_and_drop | `scripting`, `debugger` | **As is** (html5); `mode:"mouse"` **Not possible** | HTML5 drop works [run]. |
| take_snapshot, get_dom_state, query_elements, deep_query, extract_text, extract_data, get_html, get_page_info, get_bounding_box, get_dom_details, get_computed_style, check_element_state, set_attribute | `scripting` | **As is** | [run, except extract_data]. `take_snapshot mode:"ax"` is **Not possible**. |
| list_iframes, iframe_interact, list_shadow_roots, shadow_interact | `scripting`, `webNavigation` | **As is** | Safe frame targeting needs `documentId`, Firefox 153+ [run; shadow_interact untested]. |
| wait_for_element, wait_for_text, wait_for_navigation, wait_for_network_idle | `scripting`, `tabs` | **As is** | [run, except wait_for_navigation] |
| list_popups, switch_to_popup, close_popup, wait_for_popup | `windows` | **As is**, one gap | Real Firefox blocks `window.open` from a synthetic click [run with the blocker on]. Report `popup_blocked` with the URL instead of staying silent. |
| take_screenshot | `debugger`, `tabs.captureVisibleTab` | **Shim** | Today full page fails and background shots activate the tab. `tabs.captureTab` does background, element and full page without activating it [run]. |
| handle_dialog | `debugger` | **Different** | See "Dialogs". |
| get_console_logs | `debugger` | **Different** | Hook `console`, `error`, `unhandledrejection` and CSP events before page scripts run. Browser-made messages (network failures, deprecations) are not available. |
| get_network_requests, wait_for_request, har_start, har_status, har_entries, har_stop | `debugger` | **Different** | `webRequest` for method, status, headers and timing; `filterResponseData` for bodies. |
| network_rules | `debugger` | **Different** | block, delay and modify through blocking `webRequest` [run]. mock: see "Mocks". |
| evaluate_script, execute_code, execute_async_script | `scripting`, `debugger` | **As is**; strict-CSP pages **Not possible** within Mozilla policy | Works on normal pages [run]; blocked by CSP on strict pages [run]. See "Decision 2". |
| upload_file | `debugger` | **Different** | An add-on cannot read a path. Once the call has passed the user's rules, the add-on asks the server for the contents by the call's ID; the server reads the paths it kept from that call; the page gets a real `File` [run]. |
| set_viewport, emulate viewport | `debugger`, `windows` | **Different** | The tab moves to its own popup window of the exact size [run: 375×667]. The window took focus [run, headless]. |
| set_geolocation | `debugger` | **Different** | Page-level override before page scripts run [run]. |
| emulate: userAgent, network | `debugger` | **Different** | Header plus `navigator` override [run: header]. Offline, latency and download speed through `webRequest`; upload speed not possible. |
| emulate: colorScheme, cpuThrottle, locale, timezone, touch, deviceScaleFactor, isMobile; emulate_media | `debugger` | **Not possible** | No per-tab API. Firefox's colour-scheme setting changes the user's whole browser. |
| print_to_pdf | `debugger` | **Not possible** | `tabs.saveAsPDF` opens a save dialog and returns no data. |
| performance_start_trace, performance_stop_trace | `debugger` | **Not possible** | No tracing API for add-ons. |
| get_cookies, set_cookie, delete_cookie, clear_cookies | `cookies` | **Shim** | [run]. A tab in a Firefox container needs its own `storeId`. |
| get_storage, set_storage | `scripting`, `cookies` | **As is** | [run] |
| list_downloads, wait_for_download | `downloads` | **As is** | [run: list_downloads] |
| fetch_page_source, browser_fetch_raw, verify_artifact_counts | `scripting` | **As is** | [run: fetch_page_source] |
| media_list, media_control, media_get_captions, media_capture_frame, media_sample_frames, media_verify_playback, media_read_chunk, image_list, image_get_data, canvas_interact | `scripting`, capture | **As is** / **Shim** for frame capture | [run: media_list, image_list] |
| workflow_record_start, workflow_record_stop, workflow_save, workflow_list, workflow_get, workflow_delete, workflow_run, workflow_run_many, workflow_export, workflow_from_recording, workflow_view, start_recording, stop_recording, get_recording, get_session_summary | `scripting`, `storage` | **As is** | [run: workflow_list, start_recording, stop_recording] |
| macro_record_start, macro_record_stop, macro_replay, tab_recording_start, tab_recording_status, tab_recording_stop (chat only) | `scripting`, `tabCapture`, `offscreen` | **As is** (macros) / **Different** (recording) | See "Tab recording" above. |
| schedule_create, schedule_list, schedule_update, schedule_delete | `alarms`, `storage` | **As is** | [run: schedule_list] |
| webmcp_list_tools, webmcp_call_tool | `scripting` | **As is** | Reports `supported:false` when the page has no WebMCP, which is every Firefox page today [run]. |
| step_trail, approval_rules (internally approval_rules_get, approval_rules_set, takeover_set), confirm_action, cancel_action, autodom_diagnostics | mostly server | **As is** | Safety flow is unchanged. [run: step_trail, autodom_diagnostics] |
| run_code, code_api, use_tool, script_save, script_list, script_get, script_delete, run_list, run_get, run_cancel, run_undo, run_report_view, audit_query, get_tool_tiers, site_notes, recall, token_stats, get_pending_chat_requests, respond_to_chat | none (server) | **As is** | `run_code` runs in the server's QuickJS sandbox, not the browser [run]. |

### Synthetic events

Page actions already use synthetic events in Chromium. Only three paths send trusted input there: `hover trusted`, `click_at_coordinates trusted`, and `drag_and_drop mode:"mouse"` (also its default when it can attach). Firefox add-ons cannot create trusted input. Sites that check `isTrusted`, need a user gesture (popups, clipboard, fullscreen, file picker) or rely on real `:hover` styling behave as they do for untrusted calls.

### Dialogs

- **Today**: a page dialog in Firefox makes `click` time out, then blocks later calls [run].
- **Replacement**: a content script registered at `document_start` replaces `alert`, `confirm` and `prompt`. The replacement makes a blocking same-origin request that the extension intercepts and holds, so the page stops exactly as it would for a real dialog. `handle_dialog` supplies the answer and cancels the request, so nothing reaches the network.
- **Proven [run]**: the page blocks, `confirm` and `prompt` return the agent's answer, it works under `default-src 'self'`, and it catches dialogs opened by the first inline script (4 of 4).
- **Limits**: pages with `connect-src 'none'` or an opaque origin fall back to the native dialog. AutoDOM reports it as open and says only the user can answer. "Leave site?", print and file-picker dialogs cannot be answered.
- In tabs AutoDOM does not own, the native dialog is shown as usual.

### Mocks

Redirecting to a `data:` address fails under the page's CSP [run], and replacing the response body still sends the request to the real server [run]. So `fetch` and `XMLHttpRequest` mocks are answered inside the page, with exact status and headers. Any other mocked request is cancelled and reported as not deliverable. A mocked request never reaches the real server.

## Minimum version: 153

Firefox 153 is the current ESR, released 2026-07-21; ESR 140 is retired. It is the first version with `documentId` targeting, which stops an action landing on a page that navigated in between. It also covers MAIN world (128), `tabs.group` (138), `tabGroups` (139) and data consent (140).

## Packaging facts

- Release Firefox installs only Mozilla-signed add-ons. Self-distributed ("unlisted") add-ons are signed after automated checks and may be reviewed by a person at any time.
- `data_collection_permissions` is required for new add-ons. Mozilla counts data sent outside the add-on or browser, including to native apps. AutoDOM sends page content to the local bridge and to the chosen AI provider, so `none` (the old value) would be wrong. Proposed `required`: `websiteContent`, `websiteActivity`, `browsingActivity`, `authenticationInfo` (cookies).

## Decisions needed

1. **Accept the "Not possible" list**: trusted input; accessibility-tree snapshot; PDF; performance trace; colour scheme, media, CPU, locale, timezone, touch, device scale and mobile emulation; upload throttling; code on strict-CSP pages; sound in tab recordings; browser-made console messages; native dialogs on `connect-src 'none'` pages; popups from synthetic clicks.
2. **Strict-CSP code execution**: `userScripts.execute` works technically [run], but [Mozilla's policy](https://extensionworkshop.com/documentation/publish/add-on-policies/) allows that API "for user script managers only". Recommendation: do not use it; return an error.
3. **Signing risk**: the same policy says add-ons must "not load remote code for execution". `execute_code`, `evaluate_script` and `execute_async_script` run code sent by the agent, so Mozilla may refuse to sign, or later block, a build that has them. Recommendation: keep them and explain them in the reviewer notes. If Mozilla objects, removing them from the Firefox build becomes a new decision for you.
4. **Add-on ID**: recommendation `autodom@eziocode.github.io`. The old ID was a personal email address and would be public. The ID cannot change after release.

## Sources

- [Extension CSP](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Content_Security_Policy)
- [Background scripts](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Background_scripts)
- [host_permissions](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/host_permissions)
- [userScripts](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/userScripts)
- [Native manifests](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Native_manifests)
- [browser_specific_settings](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/browser_specific_settings)
- [commands](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/commands)
- [Signing](https://extensionworkshop.com/documentation/publish/signing-and-distribution-overview/), [updating](https://extensionworkshop.com/documentation/manage/updating-your-extension/), [data consent](https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/)
