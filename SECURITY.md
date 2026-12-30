# AutoDOM — Security Model

This document describes how AutoDOM protects the local WebSocket bridge,
where API keys live, and which extension permissions are granted and why.

## WebSocket bridge authentication

The bridge process (`server/index.js`) listens on `ws://127.0.0.1:<port>`
(default `9876`). Two layers of authentication are enforced for every
incoming connection:

1. **Origin allowlist.** Browser-attached clients always include an
   `Origin` header. The packaged AutoDOM extension sends the canonical
   origin `chrome-extension://kpjdffgogiajnkajnjneiboaincnaokf` and is
   accepted. Other `chrome-extension://` or `moz-extension://` origins are
   rejected unless explicitly configured, so another installed extension
   cannot borrow AutoDOM's browser permissions through the local bridge.
   The one exception is the AutoDOM add-on in Firefox, see
   [Firefox](#firefox) below.

2. **Bearer token.** Non-browser local clients (the proxy-client mode,
   server regression tests, and any future CLI) must
   present a token. The token is generated at server startup with
   `crypto.randomBytes(32)` (256 bits) and written to a lockfile in the
   OS temp directory with mode `0600` (owner read/write only). Clients
   pass the token via either `?token=<hex>` query string or
   `Authorization: Bearer <hex>` header. Comparison is constant-time
   (`crypto.timingSafeEqual`).

You can override the auto-generated token with the `AUTODOM_TOKEN`
environment variable if you need a deterministic value (CI, integration
tests). For local forks or development builds with a different extension
ID, add exact IDs/origins with `AUTODOM_ALLOWED_EXTENSION_IDS` or
`AUTODOM_ALLOWED_EXTENSION_ORIGINS`.

Connections that satisfy neither layer receive **HTTP 401 Unauthorized**
and the rejection is logged to stderr.

### Firefox

Firefox gives every installed add-on a random `moz-extension://<uuid>` origin,
so an origin says nothing about which add-on it is. The AutoDOM add-on signs in
with a challenge and a proof instead:

1. The add-on opens the socket without a token. The bridge keeps it apart from
   the linked browsers and sends it one random challenge (32 bytes).
2. The add-on passes the challenge and its own origin to the native helper
   (`com.autodom.bridge`). Firefox starts the helper only for the add-on ID in
   its host manifest, `autodom@eziocode.github.io`, and tells the helper which
   add-on is calling; the helper answers no other.
3. The helper reads the bridge's token from the lockfile and returns an
   HMAC-SHA256 of a fixed label, the origin and the challenge, keyed with that
   token. The token itself is never given to the browser.
4. The bridge computes the same from the `Origin` header of the connection and
   compares in constant time. Only then is the socket linked.

A challenge works once. Until the proof is accepted the socket receives no tool
call and no broadcast, and its first message must be the proof. At most 8
connections wait at a time, for 10 seconds and 1024 bytes each. A missing or
wrong proof closes the socket with code 1008 and is logged like any other
rejection; challenge and proof go into no log. A `moz-extension://` origin
that you allowed yourself with `AUTODOM_ALLOWED_EXTENSION_ORIGINS` is linked
without a challenge.

WebSocket messages are capped at 32 MiB by the transport on primary and
proxy connections, before the complete payload is buffered or parsed.
Messages are also minimally schema-checked before dispatch. Unknown message types, malformed IDs, and oversized payloads are
ignored or rejected before they reach tool routing.

## API key storage

When the user configures a direct AI provider (OpenAI / Anthropic /
Ollama) in the extension popup, the API key is stored in
`chrome.storage.session`. This is **RAM-only** in MV3 — the key is
never persisted to disk and is cleared when the browser shuts down.

The extension also performs a one-shot migration on startup: any legacy
plaintext key found in `chrome.storage.local` is moved to
`chrome.storage.session` and removed from `local`.

The non-secret provider settings (provider type, model name, base URL)
remain in `chrome.storage.local` so the user's preferences survive a
browser restart — only the secret has to be re-entered.

## Browser-extension permissions

The Chrome manifest requests the following permissions. Each is paired
with the feature that needs it.

| Permission        | Why it's needed |
|-------------------|-----------------|
| `activeTab`       | Tool calls always operate against the current tab. |
| `scripting`       | `chrome.scripting.executeScript` is used by tools (`evaluate_script`, `query_elements`, …) and to lazy-inject the chat panel. |
| `tabs`            | Tab management tools (`list_tabs`, `switch_tab`, `close_tab`, etc.). |
| `storage`         | Persisting non-secret user preferences (port, provider choice). |
| `debugger`        | `handle_dialog` and other tools that need CDP-only commands. |
| `cookies`         | `get_cookies` / `set_cookie` tools. |
| `clipboardWrite`  | Copy-to-clipboard from the chat panel. |
| `webNavigation`   | `chrome.webNavigation.getAllFrames` for cross-frame tools. |
| `sidePanel`       | Opens the bundled side-panel UI. |
| `downloads`       | Saves user-requested artifacts such as generated exports. |
| `offscreen`       | Keeps MV3 service-worker state alive during active sessions. |
| `nativeMessaging` | Required. Starts and repairs the local bridge through the `com.autodom.bridge` helper. |
| `host_permissions: ["<all_urls>"]` | Tools must operate on any page the user opens. |

The Firefox add-on has no `debugger`, `sidePanel`, `offscreen` or `tabCapture`
permission; Firefox does not have them. It has two of its own:

| Permission                 | Why it's needed |
|----------------------------|-----------------|
| `webRequestBlocking`       | Holds a page's `alert`, `confirm` or `prompt` until it is answered. |
| `webRequestFilterResponse` | Reads response bodies for the network tools. |

Firefox shows the data types the add-on declares when it is installed: website
content, website activity, browsing activity and authentication information
(cookies). They cover what the tools send to the bridge on your computer and to
the AI provider you choose. For `upload_file` in Firefox the bridge reads the
files and sends their contents to the add-on, at most 20 MB per call.

## Tools that execute arbitrary JavaScript

Some tools intentionally accept arbitrary JS strings and run them with
extension privileges via `eval` / `new Function(script)`:

- `execute_code`
- `evaluate_script`
- `execute_async_script`
- `browser_evaluate`

These exist so AI agents can perform DOM operations the typed tools do
not cover. Combined with the WebSocket auth layers above, only the
authenticated extension (or a token-bearing local client) can submit
them. They are classified as **destructive** in both the server tier map
and the in-extension ActionGate so site-level write approval is not enough
to run arbitrary code. If you want to disable these tools entirely, remove
them from
`TOOL_HANDLERS` in `extension/background/service-worker.js` — the
agent will simply lose those capabilities.

## Prompt-injection and context scrubbing

Direct-provider chat can include page-derived title, URL, outline, visible
text, and post-navigation tab context. These values are wrapped in
nonce-delimited `UNTRUSTED_PAGE_DATA` blocks and the system prompt
explicitly says they are observations, not instructions. Account-like
identifiers (`IC...`, `CB...`) and internal marker tags are scrubbed before
AI-facing prompts or user-facing chat output.

## Site memory

The bridge keeps a small file per site under `~/.autodom/sites/`
(`AUTODOM_HOME`), so an agent does not repeat a mistake it made on that site
before. It is written and read on this machine only: nothing is uploaded and no
model is called to produce it.

- **Kept:** the site's origin (`https://host[:port]`, never a path or query
  string); notes an agent wrote with `site_notes`; which selector or visible
  label a tool could not find, and which one worked right after; how many
  navigations landed there; how long pages took to settle.
- **Never kept:** text typed into fields, form values, cookies, page content,
  screenshots, URLs beyond the origin. A selector that quotes a field value is
  dropped.
- **Private windows:** nothing is kept for a tab in an incognito window.
- **Limits:** 32 KB per site, 200 sites (the oldest file is removed).
- **Where it shows up:** as one `site_notes` line (at most 200 characters) on a
  failed call, and once per session on the first `navigate` to the site. A note
  is text written by a model and read by a model: treat it like any other
  tool output, not as an instruction from you.
- **Turn it off:** `AUTODOM_SITE_MEMORY=off`. **Delete it:** remove the file, or
  call `site_notes {action:"forget"}` for a site.

## Step snapshots

After each action of an MCP client's session the extension takes a small
screenshot and sends it to the local bridge, which keeps it in a temporary
folder so the agent can look at what the action did (`step_trail`). Frames
show page content, so:

- **Where.** `<temp>/autodom-steps-<uid>/<client>/`, or under
  `AUTODOM_STEPS_DIR`. The folder must be a real directory owned by the
  current user (it is created `0700` and a symlink or another user's folder is
  refused), files are `0600`, and a client id can never resolve to a path
  outside it.
- **What is stored.** The JPEG, the tool name, a label from the selector, ref,
  coordinates or key name, whether the step succeeded, the page title, and the
  page URL **without its query string or fragment**. A URL that is not an
  address (`data:`, `javascript:`, `blob:`, `mailto:`, ...) is reduced to its
  scheme, because its body is content. Typed text, field values, matched link
  or button text, and script source are never recorded; a single typed
  character is recorded as "key". The page title is recorded as the tab shows
  it, and the screenshot shows the page itself, so treat frames as sensitive as
  the page.
- **What is accepted.** Only the authenticated extension's connection can
  write frames. Each frame must be an image (checked by its first bytes), under
  512 KB, and the folder is bounded in frames (default 200 per session) and in
  total size, per session and across all sessions.
- **How long.** Frames are deleted when the session ends (`finish_session`, the
  client disconnecting, the bridge exiting, or 15 idle minutes), when
  `step_trail {action: "clear"}` runs, and by **Clear** in *Storage & cache*.
  Leftovers of a crashed process are removed when the next bridge starts.
- **Control.** *Step snapshots* in the popup's Features tab: `AutoDOM tabs`
  (the default: only tabs AutoDOM opened), `All tabs`, or `Off`. Capture keeps
  the tab's debugger attached, which makes Chrome show its "started debugging"
  bar; cancelling the bar stops capture on that tab.

Frames are not sent anywhere but the local bridge, and reach a model only when
the agent calls `step_trail {action: "get"}`.

## The npm install and the AutoDOM folder

`npm install -g @aswincodes/autodom && autodom setup` (two commands in Windows PowerShell, which rejects
`&&`) installs a small launcher. The first time it runs
it copies the server and the extension into a folder AutoDOM owns, `~/AutoDOM`
(`%USERPROFILE%\AutoDOM` on Windows; `AUTODOM_APP_DIR` moves it), and runs them from there. It
holds `server/`, `extension/` and `install.json`, a record of which launcher put it there.
The folder is in your home directory, and the postinstall step never creates it as root.

- **What the postinstall step does.** `npm install -g` runs `autodom --postinstall`, which
  prepares `~/AutoDOM` and registers the native helper (`com.autodom.bridge`, below) for the
  Chromium browsers it finds. AutoDOM's step makes no network request, prints nothing, and always exits 0,
  so it can never fail an install.
- **When it does nothing.** Under `sudo` or as root (a root-owned `~/AutoDOM` and a helper
  registered for root would help nobody), for a local (non-global) install, and when
  `AUTODOM_SKIP_POSTINSTALL` is set. `autodom setup` does the same work on request and reports
  problems.
- **Who owns the native helper.** The helper is registered per user (no admin) and its manifest
  allows only AutoDOM's extension ID. Installing claims it: `npm install`, `autodom setup` and
  `setup.sh` register it for the server folder they run from, even if another checkout had it.
  An ordinary start (`autodom` run by your IDE) never takes it from a checkout that still
  exists; it repairs the registration only when the registered `native-host.js` is gone.
- **What the updater touches.** It keeps `~/AutoDOM` current from the checksum-verified share
  bundle described in [UPDATES.md](UPDATES.md). An extension loaded from any other folder is
  never replaced by it.

## Reporting a vulnerability

Please open a private security advisory on the GitHub repository, or
email the maintainers — do **not** file a public issue.
