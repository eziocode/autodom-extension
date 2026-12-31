# AutoDOM

AutoDOM lets an MCP client (an IDE agent or CLI) drive a real browser: a Chromium
browser or [Firefox](#firefox).
It is two programs that talk over a local WebSocket:

- `server/`: a Node.js MCP server. Speaks MCP over stdio (optionally HTTP) to
  the client, and runs a WebSocket bridge on `127.0.0.1`.
- `extension/`: a Manifest V3 extension. Executes the tool calls in the
  browser through `chrome.scripting`, `chrome.tabs` and the DevTools protocol. In
  Firefox, which gives add-ons no DevTools protocol, Firefox's own APIs do that part.

Releases: [CHANGELOG.md](CHANGELOG.md). License: MIT.

Targeted clients: GitHub Copilot, JetBrains AI Assistant, Claude (Desktop and
Code), Cursor and Gemini CLI. Anything that speaks MCP over stdio should work.

## Contents

- [Architecture](#architecture)
- [Requirements](#requirements)
- [Install](#install)
- [Verify](#verify)
- [Client configuration](#client-configuration)
- [Tools](#tools)
- [Output compaction (ATK)](#output-compaction-atk)
- [Tab isolation](#tab-isolation)
- [Configuration reference](#configuration-reference)
- [Security model](#security-model)
- [Troubleshooting](#troubleshooting)
- [Repository layout](#repository-layout)
- [Development](#development)
- [Documentation](#documentation)

## Architecture

```
MCP client            AutoDOM server                    Extension (service worker)
(IDE / CLI)           server/index.js                   extension/background/
    |                        |                                  |
    |--- stdio, JSON-RPC --->|                                  |
    |                        |--- ws://127.0.0.1:9876 --------->|
    |                        |     mutual proof, or a token     |
    |                        |                                  |-- chrome.scripting  (DOM)
    |                        |                                  |-- chrome.tabs       (tabs)
    |<-- result (compacted) -|<-------------------------------- |-- chrome.debugger   (CDP)
```

Everything stays on loopback. The client never talks to the browser directly;
the server validates each frame, authenticates the extension, applies the
safety tier of the tool, and compacts the result before returning it.

Several clients can run at once. By default the port is owned by a detached
broker process (`index.js --bridge-only`) that no client owns; every client's
server process attaches to it as a worker, so one client quitting never takes
the others' tools down. The owner writes a lock file (PID, port, token; mode
`0600`) in the OS temp directory. `AUTODOM_BROKER=0` restores the legacy mode,
where the first instance owns the port and later ones proxy through it. A
bridge that finds a newer `server/` on disk restarts
itself in place (`AUTODOM_AUTO_RESTART=0` disables this).

## Requirements

| Item | Requirement |
|---|---|
| Node.js | 20.19+, 22.12+ or 23+ (`node -v`) |
| Browser | Chrome or Edge for managed install; Brave best effort; Arc, Ulaa, and other browsers use the unpacked/manual path. Firefox 153 or newer: see [Firefox](#firefox) |
| Client | Any MCP client; the installer configures IntelliJ-family IDEs, VS Code, Cursor, Claude Desktop and Gemini CLI |
| Port | `9876` on `127.0.0.1`, changeable with `--port` |
| Privileges | None for the npm install; one-time admin prompt for managed browser policy from a clone (skippable) |

## Install

```bash
npm install -g @aswincodes/autodom && autodom setup
```

Windows PowerShell 5.1 does not accept `&&`; run the two commands on separate lines:

```powershell
npm install -g @aswincodes/autodom
autodom setup
```

Supported installs are `npm install -g @aswincodes/autodom` and `npx -y @aswincodes/autodom`; pnpm global installs are
not supported yet (the first start fails with a clear error). npm 11 may warn that it skipped the
package's install scripts; that is harmless, because `autodom setup` does the same work.

1. **Install** with the line above (Node.js 20.19+, 22.12+ or 23+).
2. **Add the extension.** `autodom setup` opens the `extension` folder in your file manager with
   it selected, copies its path, and opens your browser's extensions page. Turn on Developer
   mode, then drag the folder onto the page (or press Load unpacked and paste the path). Setup
   then waits until the extension links to the bridge and says so.
3. **Point your AI tool at AutoDOM.** The MCP server is the command `autodom`, with no
   arguments:

   ```json
   { "mcpServers": { "autodom": { "command": "autodom" } } }
   ```

   On Windows, Node-based clients cannot start npm's `autodom.cmd` shim directly; use
   `{ "command": "cmd", "args": ["/c", "autodom"] }` there.

   ```toml
   [mcp_servers.autodom]
   command = "autodom"
   ```

   For Claude Code: `claude mcp add --scope user autodom -- autodom` (every project; on Windows `-- cmd /c autodom`).

The first run copies the server and the extension into `~/AutoDOM` (`%USERPROFILE%\AutoDOM` on
Windows; `AUTODOM_APP_DIR` picks another folder: a full path, since `~` is not expanded, set in
your login environment, since the helper the browser starts does not see a value set only in a
shell) and runs them from there. AutoDOM keeps that
folder current itself, both halves together, so new versions arrive without npm; see
[UPDATES.md](UPDATES.md). `autodom setup` takes `--port <n>`, `--browser <id|none>`,
`--browser-dir <folder>`, `--extension-id <id>` and `--no-wait` ([INSTALL.md](INSTALL.md)), and can be re-run at any time (for example for a second browser).

### From a clone (development, fleets)

```bash
git clone https://github.com/eziocode/autodom-extension.git
cd autodom-extension

./setup.sh                                               # macOS / Linux / Git Bash; WSL only with a browser inside WSL
powershell -ExecutionPolicy Bypass -File .\setup.ps1     # Windows
```

The installer:

1. checks the Node.js version and runs `npm install` in `server/`;
2. detects installed IDEs and writes the MCP entry for each;
3. enables AutoDOM for GitHub Copilot and JetBrains AI Assistant;
4. writes and verifies managed-policy files for Chrome and Edge (and Brave on
   a best-effort basis), which needs one `sudo` or UAC prompt.

Afterwards restart the browser and check that `ExtensionSettings` is active on
its policy page (`chrome://policy`, `edge://policy`). Managed install and
updates only work once the browser has accepted the policy. Then restart the
IDE so it reloads its MCP config. The extension popup should show Ready.

Options: `--no-auto-update` (`-NoAutoUpdate` on PowerShell) skips the update
channel; `--name autodom-edge --port 9877` registers a second instance for a
second browser profile.

Already running from a clone? AutoDOM now installs with npm and updates itself:
`npm install -g @aswincodes/autodom && autodom setup` (in Windows PowerShell, run `npm install -g @aswincodes/autodom`
and `autodom setup` as two commands). In a terminal, setup asks `[Y/n]` for each old IDE
entry it finds, keeps a backup named `<file>.autodom-backup-<YYYYMMDD-HHMMSS>` before each
rewrite, and asks the old bridge to stop once nothing is using it. Without a terminal it
changes nothing and lists the entries. Your clone is left as it is. Details are in
[INSTALL.md](INSTALL.md). The popup's **Config** tab shows snippets for Claude Code, Claude
Desktop, Codex, Cursor, VS Code, JetBrains (Copilot and AI Assistant), Gemini CLI and Windsurf.

### Firefox

The Firefox add-on has the same tools, with the same names and answers, as the Chromium extension.
Navigation, reading, clicking, forms, tabs, dialogs, screenshots, uploads, network and console
capture, HAR files, network rules, workflows, schedules, Code Mode and the chat work. A tool or
option that Firefox does not allow says so:
`<tool or option> is not possible in Firefox: <reason>`.

- **Version:** Firefox 153 or newer. It is the first version in which an add-on can aim an action at
  one exact page, so a click cannot land on a page the tab went to meanwhile, and it is the current
  long-term version (ESR).
- **For users:** `autodom setup --browser firefox` prints the link of the add-on. **No signed add-on is
  published yet**, and release versions of Firefox install only signed ones. Setup says so until then.
- **For development:** `node scripts/dev-firefox.mjs` starts Firefox with the add-on for one session.
- **Tested with** Firefox 153 ESR (153.9) and 162 on macOS. Not tested: Windows, Linux, and an update from one signed
  version to the next.

The main limits:

- no real mouse input (`trusted: true`), so native sliders and some lists cannot be dragged, and a click opens
  no new window: the reply gives its address instead;
- no PDF, performance trace or accessibility snapshot;
- no emulation of colour scheme, language, time zone, touch, CPU speed or pixel ratio. Size, user
  agent, location, offline, latency and download speed work;
- no script tools (`execute_code`, `evaluate_script`) on pages whose security policy forbids such code;
- a mock answers only the page's own `fetch` and `XMLHttpRequest` calls;
- recordings have no sound, and uploads take at most 20 MB per call;
- you approve actions in the sidebar (Alt+Shift+K, or AutoDOM's icon).

[INSTALL.md](INSTALL.md#firefox) has every step, access to websites, and
[all limits](INSTALL.md#limits-in-firefox) with the reason and what to do instead.

### Status words

The extension links to the bridge by itself; there is nothing to click. The popup
shows one status word:

| Word | Meaning |
|---|---|
| Ready | This browser is linked and is the active one |
| In use | An agent is working in this browser right now |
| Standby | Another linked browser is active; press **Use this browser** to switch |
| Set up AutoDOM | The native helper is not installed; run the line the popup shows, `npm install -g @aswincodes/autodom && autodom setup` (on Windows it names the two commands `npm install -g @aswincodes/autodom`, then `autodom setup`; from a clone: `setup.sh`, `setup.ps1` on Windows) |
| Problem | The link failed; the line under the word says why, and Bridge check can fix it |

With two or more browsers linked, the popup lists them and which one is active. Tool
calls go to the active browser; **Use this browser** makes the one you are looking at
active, and the other browser's popup updates by itself. The port field is under
**Advanced** at the bottom of the Config tab. Manual steps for each IDE are in
[INSTALL.md](INSTALL.md).

## Verify

`scripts/mcp-selftest.mjs` starts a server, performs the MCP handshake and
checks the tool list. Pass the server path as an absolute path.

```bash
node scripts/mcp-selftest.mjs "$PWD/server/index.js" --port 9945
```

Expected: every line prefixed with a check mark, ending with
`autodom_diagnostics reports a bridge role`. Stop a running bridge with
`node server/index.js --stop [--port N]`.

## Client configuration

With the npm install the entry is the command `autodom` and nothing else (shown in
[Install](#install)). Running from a clone, any stdio MCP client needs the same
entry with the path to `server/index.js`. The path must be absolute, because
IDE working directories are unpredictable.

```json
{
  "mcpServers": {
    "autodom": {
      "command": "node",
      "args": ["/absolute/path/to/autodom-extension/server/index.js"]
    }
  }
}
```

| Client | Config location |
|---|---|
| IntelliJ family | Settings, Tools, MCP Servers |
| VS Code, Cursor | `.vscode/mcp.json` in the workspace |
| Claude Desktop (macOS) | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Gemini CLI | `~/.gemini/settings.json` |

Environment variables go in an `env` block of the same entry. See the
[configuration reference](#configuration-reference).

Optional transports, both off by default:

- `--mcp-http-port N` (or `AUTODOM_MCP_HTTP_PORT`): stateless Streamable HTTP
  at `/mcp`.
- `--http-port N` (or `AUTODOM_HTTP_PORT`): a plain REST API,
  `POST /tools/<name>` with a JSON body. Useful for scripts and CI without an
  MCP client. `session` and `task` go in the body, and the answer carries
  `session`.

Both need `AUTODOM_HTTP_TOKEN`: set it to a long random value (for example
`openssl rand -hex 32`) and send `Authorization: Bearer <value>` on every
request except `/health`. Without it the ports answer 401 to everything. Web
pages are refused, except pages served from this machine that have the token.

### Clients and models

AutoDOM sees which client is asking (`clientInfo.name` in the MCP handshake),
not which model is behind it, so there are two kinds of adaptation.

**What is listed.** By default every client is shown the lean list: 22 tools,
about 24 KB (6.6k tokens) instead of about 118 KB (33k). It is enough to drive a
page (`navigate`, `take_snapshot`, `click`, `type_text`, `fill_form`,
`press_key`, `scroll`, `hover`, `select_option`, the two waits, `take_screenshot`,
`extract_text`, tabs, `handle_dialog`, `confirm_action`, `cancel_action`,
`finish_session`), and three tools in it reach everything else:

- `use_tool` lists the other tools one line each (`{query}` narrows it),
  returns one tool's parameters (`{name}`) and calls it (`{name, args}`). The
  tool runs exactly as if called by name: same lenient arguments, approvals,
  audit and output shaping. For a model that calls tools one at a time.
- `code_api` and `run_code` do the same from a script.

Nothing is removed: every tool stays callable by name. `AUTODOM_TOOLS=full`
lists them all, in the same order (the ones an agent needs most first). With
the whole list, three clients can only take part of it and are shown a cut:

| Client | Limit | Shown |
|---|---|---|
| Cursor | 40 tools across all servers (reported by users; not in its docs) | 30 |
| GitHub Copilot in VS Code | 128 tools per request (documented) | 80 |
| Windsurf | 100 tools across servers | 60 |
| Everything else | none known | all 138 |

VS Code is recognised by the name it sends (`Visual Studio Code`); Copilot in
JetBrains, Visual Studio or the CLI is not cut by VS Code's limit. The client is
read from each request, so on the 2026-07-28 protocol, where every request names
its client, two clients sharing one server each get their own list, and
`autodom_diagnostics` reports the client that calls it.

`AUTODOM_LISTING_BUDGET=<n>` sets the length by hand (22 or more, or `full`) and
wins over everything; `AUTODOM_CODE_MODE=only` lists just the Code Mode tools.
`AUTODOM_CLIENT=cursor` tells AutoDOM which client it is when the client does
not say, and `AUTODOM_CLIENT_PROFILE=off` turns every automatic cut off.

A failed call is marked `isError` in the MCP result as well as carrying
`{"error": ...}` in its text, usually with a `hint` saying what to call next.

**What it remembers about a site.** When a call fails on a site and the next
attempt works, AutoDOM keeps the pair ("selector `#buy` was not found, text
`Buy now` worked"). The next time that call fails there, the result carries it
as one `site_notes` line. An agent can also write a lesson down
(`site_notes {action:"write", text}`, reached through `use_tool`); it comes back
on the first `navigate` to that site in a later session. Local files only, no
typed text or page content, off with `AUTODOM_SITE_MEMORY=off` (SECURITY.md).

**A guide for the model.** `code_api {guide:"start"}` (also `targeting`,
`waits`, `errors`, `sessions`, `tools`, `code-mode`) returns a short how-to, each topic
under 1,500 characters. The same text is exposed as MCP resources
(`autodom://guide/<topic>`), as the `autodom_task` prompt, and as a skill file
(`skills/autodom/SKILL.md`, see INSTALL.md). It is generated from
`server/guide.js`; change it there and run `node scripts/build-skill.mjs`.

**How a call may be made.** Models fill arguments in different ways, and a
rejected call costs the agent a turn. Before a call is validated, AutoDOM
accepts what the schema makes unambiguous: `null` or `""` for a parameter that
is left out, `"80"` or `"80px"` for 80, `"true"` for true, a list as JSON text or
as one item, `"Down"` for `"down"`, `source_selector` for `sourceSelector`, and
the names other tools use (`from`/`to`, `source`/`target`, `startX`/`endY`,
`dx`/`dy`, `{direction: "up", distance: 80}` for a drag, `element` for `selector`).
A parameter nothing recognises is dropped, as before, but the result now ends
with a line saying so, with a "did you mean". A call that is missing something
required still fails, and says what.

`autodom_diagnostics` shows `mcpClient`: which client it took yours for, how
many tools it was shown, and warnings (a list past the client's limit, a list
too large for a small model). The same is written to the server log the first
time a client lists tools. The schemas themselves are checked in CI against what
a narrow function-calling schema rejects (no `$ref`, `propertyNames`,
`exclusiveMinimum`, untyped properties, ...).

## Tools

157 tools are registered. Clients see 22 by default and 138 with
`AUTODOM_TOOLS=full`. The 19
Playwright-compatible aliases (`browser_click`, `browser_snapshot`, ...) stay
callable by name but are only listed with `AUTODOM_PLAYWRIGHT_COMPAT=1`. The
six Code Mode tools (`run_code`, `code_api`, `script_*`, below) are listed by
default; `AUTODOM_CODE_MODE=0` hides them (132 tools in the full list, they stay callable by
name) and `AUTODOM_CODE_MODE=only` lists just them.

| Area | Tools |
|---|---|
| Observe | `take_snapshot`, `get_dom_state`, `query_elements`, `deep_query`, `extract_text`, `extract_data`, `get_html`, `get_page_info`, `take_screenshot`, `get_bounding_box`, `get_dom_details`, `get_computed_style`, `check_element_state`, `step_trail` |
| Act | `click`, `type_text`, `fill_form`, `select_option`, `hover`, `press_key`, `scroll`, `drag_and_drop`, `double_click`, `right_click`, `middle_click`, `force_click`, `click_at_coordinates`, `key_down`, `key_up`, `click_by_index`, `type_by_index`, `upload_file` |
| Video and images | `media_list`, `media_get_captions`, `media_sample_frames`, `media_capture_frame`, `media_verify_playback`, `media_read_chunk`, `media_control`, `image_list`, `image_get_data` |
| Navigate and wait | `navigate`, `wait_for_text`, `wait_for_element`, `wait_for_navigation`, `wait_for_network_idle`, `handle_dialog` |
| Tabs and frames | `list_tabs`, `open_new_tab`, `switch_tab`, `close_tab`, `pin_tab`, `unpin_tab`, `get_pinned_tab`, `finish_session`, popups (`list_popups`, `switch_to_popup`, `close_popup`, `wait_for_popup`), `list_iframes`, `iframe_interact`, `list_shadow_roots`, `shadow_interact` |
| Scripting | `execute_code`, `evaluate_script`, `execute_async_script` (deprecated), `batch_actions` |
| Debugging | `get_console_logs`, `get_network_requests`, `har_start`, `har_status`, `har_entries`, `wait_for_request`, `har_stop`, `performance_start_trace`, `performance_stop_trace`, `network_rules`, `emulate`, `emulate_media`, `set_viewport`, `set_geolocation`, `print_to_pdf` |
| Storage | `get_cookies` (values hidden unless you approve `values:true`), `set_cookie`, `delete_cookie`, `clear_cookies`, `get_storage`, `set_storage`, `set_attribute` |
| Workflows | `workflow_record_start`, `workflow_record_stop`, `workflow_save`, `workflow_list`, `workflow_get`, `workflow_run`, `workflow_run_many`, `workflow_export`, `run_list`, `run_get`, `run_cancel`, `run_undo`, `schedule_create`, `schedule_list`, `schedule_update`, `schedule_delete` |
| Control and audit | `approval_rules`, `audit_query`, `get_tool_tiers`, `confirm_action`, `cancel_action`, `autodom_diagnostics`, `get_session_summary` |
| Output | `recall`, `token_stats` |
| Page-provided | `webmcp_list_tools`, `webmcp_call_tool` (tools a page registers through WebMCP) |

In Firefox some tools and options are not possible, and others work differently: see
[Limits in Firefox](INSTALL.md#limits-in-firefox).

To analyse a video, go cheapest first and stop when you have the answer:
`media_list` finds every video (frames, shadow roots, YouTube/Vimeo iframes)
and marks the primary one; `media_get_captions` returns what it says (on
YouTube, the transcript); `media_sample_frames` returns keyframes as images,
seeking without playing, downscaled to 768 px, with blank and near-duplicate
frames dropped (`mode: "scene"` keeps the biggest visual changes). These seek-based samples are returned immediately. Cross-origin video without CORS falls back to a screenshot of
the player; DRM-protected video reports that its frames are unreadable.

To check **actual playback**, call `media_verify_playback` while the player is
running. Smart mode fingerprints observable frames and keeps selected thumbnails.
Use `mode: "detailed"` when a brief visual change matters. Inspect the returned
coverage and gaps, then pass `verificationId` and `elapsedSec` or `chunkIndex`
to `media_read_chunk`. Follow `nextOffset` for more evidence. Timestamps
distinguish elapsed observation time from the player's media time across seeks.
The default observation lasts five seconds. Evidence expires after two minutes.
Each chunk highlights a few retained images with their frame offsets. Pass an
offset and `limit: 1` to inspect a highlight in one call. WebCodecs captures
report whether the pixel timestamp matches the presented frame. On readable
video, AutoDOM also checks the live surface between callbacks. `missedCallbacks`
counts browser notifications skipped, `recoveredFrames` counts intermediate
pixel timestamps captured, and `edgeFrames` counts additional surfaces at the
observation boundaries. Frames recovered this way have
`observationSource: "live-surface"` and no callback sequence number. Browsers
using the canvas fallback mark the alignment as approximate.

When a target lives in an iframe or open shadow root, inspect
`contextHighlights` and reuse the returned target fields in the next action.
If several frames match, select the intended document before clicking.

### Dragging and hovering

`drag_and_drop` sends a real pointer over the DevTools protocol: it moves,
presses, holds, moves in steps with the button down, and releases, the way a
hand does. That is what popup title bars, sliders, resize handles and sortable
lists listen for. Each end is a selector, an `@eN` ref or `x`/`y` (viewport
pixels, or screenshot pixels with `from: "screenshot"`), or drag by an offset:

```js
drag_and_drop { sourceSelector: ".popup .title", deltaY: -80 }   // 80px up
drag_and_drop { sourceRef: "@e12", targetRef: "@e40" }          // onto a target
drag_and_drop { sourceX: 300, sourceY: 220, via: [{x: 500, y: 220}], targetX: 500, targetY: 400 }
```

- A selector resolves to the visible element that actually receives the
  pointer, topmost popup first, so `.title` finds the open popup's title and
  not the first match behind it. When several equally good elements match, the
  last in the page wins (a popup is added after the page behind it) and the
  result warns how many matched. A source that another element covers fails
  with `SOURCE_OCCLUDED` before any input is sent.
- Inside an iframe, pass its `frameId`: the pointer is aimed using the frame's
  position in the page. If that position cannot be read (a cross-origin
  frame), `auto` sends events made by script in the frame and `mode: "mouse"` fails with
  `FRAME_OFFSET_UNKNOWN`.
- A popup that is still sliding in is measured again until it settles.
- Text selection is blocked for the length of the drag, so a gesture that
  misses cannot select the page behind it.
- The result reports the `path` used, how far the source moved
  (`moved: {dx, dy}`), the events the page saw, and `effect`. `effect: false`
  means the gesture was delivered but AutoDOM saw nothing come of it; add
  `requireEffect: true` to make that an error. It looks at the source (did it
  move or leave, is a native slider at another value), at the target of a drop
  (did its elements or its text change, numbers aside) and at scrolling, not at
  the rest of the page: a map, a canvas or a drop that only sends a request can
  have worked all the same. The hint says so; check the page before you repeat
  such a drag.
- Without a real pointer (Firefox, a debugger that cannot attach because
  DevTools is open on the tab, a cross-origin frame), `auto` sends events made by
  script: drag events for a source the browser can drag natively, pointer and
  mouse events for any other, and for a link or picture whose own drag the page
  refuses. A page that needs real input does not follow them;
  the hint then says why, and what to do.
- `mode: "html5"` sends only the browser's drag events, made by script, on the
  elements wherever they are (they need not be visible or on screen).
- A source the browser can drag natively (`draggable="true"`, links, images),
  the list around one, and a container whose class says it is sortable
  (`sortable`, `draggable`, `dnd`, `kanban`, ...) have their native drag
  intercepted. For anything else interception only gets in the way, so it stays
  off: a pointer-capture slider receives every move, and a hidden window does
  not hold the press back (hidden, only the source itself counts). A page that
  makes items draggable only when they are pressed (SortableJS) shows no sign
  before the press; if such a drag changes nothing the hint says to retry with
  `interceptDrags: true`, and `interceptDrags: false` forces it off. A page that does not
  have focus (another app in front, even with the window visible) is told it
  does for the length of the gesture, because a native drag does not start
  without it. Any action cursor still up from the previous action is taken
  down first, so its removal cannot interrupt the drag.
- **A hidden page.** Chrome holds drag interception back until the page is
  visible again, which stalls a real drag in a window that is minimised or
  behind other windows, or in a background tab (the tabs AutoDOM opens are
  background tabs), the usual state for an agent working while you do something
  else. `auto` reads the page's real visibility
  (`warnings: ["page_hidden"]`, `tabVisible: false`) and adapts: a source the
  page makes draggable gets synthetic HTML5 events, which work hidden; any
  other source (popup handles, sliders, resize handles) still gets the real,
  trusted pointer, just without interception. Checked live in a hidden window:
  both worked, the handle drags in about 0.3 s. If even that stalls, the drag is
  redone with synthetic mouse events (`path: "synthetic-mouse"`,
  `warnings: ["real_input_stalled"]`) and the tab is remembered so only the
  first drag there waits. A page that checks `isTrusted` on a draggable source,
  or that moves things from `requestAnimationFrame` (which does not run while
  hidden), needs the window visible; the result's hint says so when nothing
  changed. `mode: "mouse"` never falls back and fails with `DRAG_STUCK` and the
  same hint.
- Tunables: `steps`, `holdMs`, `stepDelayMs`, `dropDelayMs`, `modifiers`,
  `waitStable`.

`hover` uses a real pointer too when the tab already has a debugger session
(`trusted: true` forces it, `false` forces synthetic events): real `:hover`,
`mouseenter`/`mouseleave`, hover-intent menus. A covered target is an error
instead of a hover on the overlay, and the result says whether the element is
now `:hover`. A hover aims again after its approach move, because leaving the
element hovered before can move the target (a menu closes and what sat below it
moves up), and if the page says the element is still not `:hover` it moves the
pointer once more (`attempts: 2`). On a visible window the user's own mouse can
send a real move a few milliseconds after ours; if that wins both tries the
result says `hovered: false` and `pointerOn` (where the page's pointer is)
rather than claiming success, so keep the mouse off the page. An element
covered at the point is not tried twice: the result names what covers it
(`coveredBy`).
`get_bounding_box` takes a selector or `@eN` ref, waits for an
animating element to settle, and reports `center`, `pageRect`, `visible`,
`inViewport` and whether something covers it. Both keep the first visible match
when several elements match (an open popup's own match wins), and say how many
matched.

### DOM details and links

`get_dom_details` is for when a screenshot or snapshot cannot say what a page
did, for example whether a dropdown refreshed after a permission change. It
returns structured evidence about a region (a selector or `@eN` ref; the whole
page if omitted) in one read-only call:

- `nodes`: a pruned tree of its notable elements (interactive ones, landmarks,
  anything with a role, `aria-*`, `data-*` or an id) with accessible name, state
  (`expanded`, `selected`, `disabled`, `checked`, ...) and the options of a
  select. A closed menu shows as a hidden node, not its insides.
- `links`: every link in the region, resolved to an absolute `href`, with `rel`,
  `target`, `sameOrigin`, and the menu or landmark it sits in. A whole-page call
  also lists the page's `canonical`, `alternate` and `help` links.
- `related`: the popup the region controls through `aria-controls`,
  `aria-owns`, `popovertarget` or `list`, with its items and their state. A
  dropdown's options often render elsewhere in the page, so this is where to
  compare them before and after a change.

It never returns what was typed: a field reports only that it holds a value, an
editable element reports no content. Secret-looking URL parameters (`token`,
`session`, `key`, ...) and `data-*` attributes are redacted, `javascript:` links
report no code, and AutoDOM's own overlay is left out. `depth`, `maxNodes`,
`maxLinks`, `links`, `related` and `includeHidden` bound and shape the answer.
The walk stops at `maxNodes` (`truncated.nodes: true`) and counts the links left
out (`truncated.links`). Redaction covers query parameters, URL fragments (an
OAuth `#access_token=...` callback) and opaque path segments (a `/reset/<token>`
link); UUIDs in a path are kept, as ids.

### Action cursor

When AutoDOM acts on a tab you are looking at, an arrow cursor glides to the
target with a label saying what it is doing: `Click · Save`, `Double-click`,
`Right-click`, `Hover`, `Drag`, `Type · Email`, `Select`, `Check`,
`Press Enter`, and for tools with nothing to point at a chip at the top of the
page (`Scroll`, `Navigate`, `Switch tab`, `Open tab`). A click leaves a ring,
a hover a soft steady one, and a drag carries the arrow from source to target.

The target name comes from the element's own label or text, for every action:
`Hover · Hover for menu`, `Drag · Popup handle`, and `Drag · Alpha → Charlie`
when a drag lands on something named. A text field or editable element is
named by its label, placeholder or name, never by what was typed in it, and a
single typed character in a key press is shown as `Press key`. Names stay on
the page: they are not part of any tool result. The overlay ignores
pointer input, stays out of screenshots and snapshots, and is skipped on tabs
the browser is hiding. Turn the labels off with *Action cursor labels* in the
popup's Features tab to get the original small circle.

### Step snapshots

After every action of an MCP client's session AutoDOM keeps a small screenshot
(480px, JPEG quality 40, roughly 12 to 25 KB) in a temporary folder, and the
action's result carries `step: n`. Nothing is added to the result but that
number, so the cost to the model is paid only when it looks:

```js
step_trail {}                           // list: tool, target, ok, url, per step
step_trail { action: "get" }            // the latest frame, as an image
step_trail { action: "get", n: 12 }     // one step
step_trail { action: "get", last: 4 }   // the newest few (at most 6 per call)
step_trail { action: "clear" }          // delete this session's frames
```

Frames are deleted when the session ends (`finish_session`, the client gone for
2 minutes, the server exiting, or an idle timeout), and any time with the
**Clear** button of *Step snapshots* in the popup's Storage & cache. Set
*Step snapshots* to Off in the popup's Features tab to turn capture off, or to
All tabs to capture tabs AutoDOM did not open. Capture keeps the tab's
debugger attached, so Chrome shows its "started debugging" bar there; cancel
the bar and capture stops on that tab. Chrome may not paint a tab it is
hiding: if capture keeps failing on a tab it is skipped for a minute (those
actions carry no `step`), so a slow capture can never hold actions up for
long. The chat panel's own requests and scheduled scripts are not captured. See [SECURITY.md](SECURITY.md) for what
is and is not recorded.

Every tool has a safety tier, returned by `get_tool_tiers`:

| Tier | Meaning | Examples |
|---|---|---|
| read | no side effects | `take_snapshot`, `get_html`, `get_console_logs`, `list_tabs` |
| write | changes the page, and can be undone | `click`, `type_text`, `scroll`, `select_option`, `set_attribute` |
| destructive | leaves the page, stores or sends something, reaches files, or runs code | `navigate`, `open_new_tab`, `fill_form`, `upload_file`, `set_cookie`, `execute_code`, `batch_actions`, `workflow_run` |

With `AUTODOM_CONFIRM_MODE=true`, destructive calls are held until you approve them.
Clients that support MCP elicitation ask you inline. For the others, AutoDOM's icon in the
browser toolbar shows how many actions wait: click it and answer in the side panel. The
agent's `confirm_action` only waits for your answer; it cannot approve. Per-site rules
(`approval_rules`) and domain allow/deny lists apply on top. Every write and
destructive call is recorded in the audit log (`audit_query`).

Workflows (record a task once, replay it without a model, self-heal when the
page changes, export to Playwright or Markdown, schedule it) are described in
[docs/WORKFLOWS.md](docs/WORKFLOWS.md).

### Code Mode (experimental)

Instead of one MCP call per browser step, the model writes one script against
a typed `autodom.*` API and `run_code` runs it in a QuickJS (wasm) sandbox.
Intermediate results stay in the sandbox; only the script's return value and
`console.log` output come back.

```js
await autodom.navigate({ url: "https://example.com" });
const links = await page.eval(() => [...document.links].map((a) => a.href));
return links.filter((h) => h.includes("/docs/")).slice(0, 10);
```

- `code_api` returns the API: no arguments gives one line per tool grouped
  by area (observe, act, navigate, tabs, script, debug, storage, workflow,
  audit; about 12 KB against about 63 KB for `tools/list`); `{tools: [...]}`,
  `{area}` or `{query}` gives exact TypeScript declarations. The most used
  tools (`get_dom_state`, `navigate`, `click`, `list_tabs`, `query_elements`,
  ...) declare their result type; the index marks the rest `(returns any)`.
- By default `run_code`, `code_api` and the `script_*` tools are listed next
  to every tool, and the server instructions suggest one `run_code` script for
  multi-step work. `AUTODOM_CODE_MODE=0` (or `off`) hides them again.
  `AUTODOM_CODE_MODE=only` lists just the Code Mode tools plus
  `confirm_action`, `cancel_action`, `recall`, `finish_session` and the
  `schedule_*` tools (about 8 KB of `tools/list`, against 63 KB); every other tool stays
  callable by name. Both add a line to the server instructions pointing the
  model at `run_code`.
- `page.eval` (and `autodom.execute_code`) runs JavaScript in the page with
  the page's full network and cookie access, which the script sandbox itself
  never has. It is gated separately from the tier ceiling (`allow`): set
  `pageEval: "deny"` on a run or saved script to refuse it (the script gets
  `PageEvalDenied`), or `"ask"` to hold each call for your approval. In confirm mode every
  call is held, like `execute_code`.
  `AUTODOM_CODE_PAGE_EVAL=allow|ask|deny` sets it for the whole server; a run
  or script can only make it stricter, and an unknown value denies.
- `AUTODOM_SCRIPT_SAVE=ask` holds every `script_save` for your approval
  (the hold carries the script's code, and says when it replaces a saved
  script); `deny` refuses saves. A saved script reruns without a model and
  can be scheduled, so a person may want to review what a model persists.
  Scripts already in `~/.autodom/scripts` keep running. An unknown value
  denies.
- Saved scripts: `script_save {name, code}` stores a script that worked in
  `~/.autodom/scripts/<id>.json` (syntax-checked, not run). Rerun it with
  `run_code {script: id, input}`; the script reads `input`. `script_list`,
  `script_get` and `script_delete` manage them, and each script records its
  last finished run.
- Scheduled scripts: `schedule_create {scriptId, every | daily | weekly,
  variables}`. The extension's scheduler fires it and asks the connected
  bridge to run it; `variables` become `input`. Each run gets its own tab
  isolation client and closes its tabs afterwards (unless `keepTab`). Runs
  are unattended: a call that needs approval stops the run (status `held`,
  notified) instead of waiting. A scheduled script runs only while a bridge
  is connected, that is while an MCP client has AutoDOM running; otherwise
  the run is `skipped` and notified.
- Measured cost: [docs/CODE_MODE.md](docs/CODE_MODE.md). On three recorded
  tasks, `AUTODOM_CODE_MODE=only` read 86-92% less input than the standard
  tools. Most of that is the smaller tool list; leaving the tool list out, it
  read 53-79% less than the standard tools used the usual way, and about the
  same as an agent that already uses `execute_code` well.
- Globals: `autodom.<tool>(params)` for browser tools, `page.eval(fn, ...args)`
  (runs `fn` in the active tab through `execute_code`), `emitImage(ref)`,
  `sleep(ms)`, `console`. No `fetch`, `require`, timers or filesystem.
- A script runs in the session of its `run_code` call: pass `session` there, not
  inside the script. A `TAB_` error, such as `TAB_CLOSED`, ends the script, also
  inside `try`/`catch` (see [Tab isolation](#tab-isolation)).
- Every inner call is the same tool an MCP client would call: zod-validated,
  then run through domain guardrails, confirm mode, approval rules and the
  audit log. A call held for approval pauses the script and `run_code`
  returns the hold. Once you approve it (inline prompt or AutoDOM's side panel), the call
  runs and the script resumes, and the client gets the script's result or its next
  hold. Declining (`cancel_action`) makes the call throw `ApprovalDenied`
  inside the script. Time spent waiting does not count toward `timeoutMs`. A
  paused script is discarded after 5 minutes, together with its hold; at most
  8 scripts can be paused at once. Meta tools (`batch_actions`,
  `confirm_action`, `approval_rules`, ...) are not reachable from a script.
- `allow: "read" | "write" | "destructive"` caps the tiers a script may use.
  Limits per run: 60 s by default (`timeoutMs` up to 300 s), 32 MB heap, 200
  tool calls.

## Output compaction (ATK)

Tool results are the largest part of an agent's token spend. ATK rewrites them
before they leave the server. It is on by default; each cut is stored so the
original is always recoverable.

| Tool | Default output |
|---|---|
| `get_console_logs` | Repeats grouped with counts (`ERR [x37] ...`), errors first, stacks capped at 4 frames, one-line summary when empty |
| `get_network_requests` | Grouped by method, endpoint pattern and status; failures first; static assets and known trackers hidden unless `urlPattern` is set |
| `get_html` | Scripts, styles, svg bodies, comments and noise attributes removed; about 8 KB budget |
| `extract_text` | Duplicate lines and whitespace collapsed; about 6 KB budget |
| `evaluate_script`, `execute_code` | Large JSON shrunk level by level to a size budget |
| `take_snapshot` | Interactive mode by default: one line per actionable element, `@e12 button "Save"` |
| everything else | 24 KB cap |

Measured on one Wikipedia article: `get_html` 489 KB to 8.1 KB, an
`execute_code` link dump 101 KB to 4.7 KB, `extract_text` 20.7 KB to 6.1 KB.
Results vary by page.

Recovering what was cut:

```
[full output: 1833 lines · recall {id:"2eb8de"} · grep/from/lines to page]
```

`recall {id, from, lines}` pages through the original; `recall {id, grep}`
returns matching lines with line numbers. Entries live in bridge memory for 30
minutes (64 entries, 32 MB).

Other controls:

- `verbose: true` on a call, or `AUTODOM_OUTPUT=full` on the server, returns
  the raw result.
- `take_snapshot {mode: "diff"}` returns only the elements added, changed or
  removed since the last snapshot of the page. `click`, `type_text`,
  `select_option`, `press_key` and `navigate` accept `snapshot: "diff"` or
  `"full"` to append a snapshot to the action result.
- `token_stats` reports raw versus returned tokens per tool (estimated at 4
  bytes per token). `autodom_diagnostics` includes the same summary.
- Output rules in `~/.autodom/filters.json` strip or cap lines per tool and
  URL:

  ```json
  { "rules": [ {
      "tool": "get_console_logs",
      "match_url": "localhost:3000",
      "strip_lines_matching": "\\[HMR\\]|Download the React DevTools",
      "max_lines": 60,
      "on_empty": "console: clean"
  } ] }
  ```

  A `.autodom/filters.json` in the working directory is ignored unless
  `AUTODOM_TRUST_PROJECT_FILTERS=1`, because a project file can hide errors
  from the agent.

Source: [`server/atk/`](server/atk), tests in `tests/atk.test.mjs`.

HAR recording retains at most 8 sessions, including closed tabs. Stop an existing
recording before starting a ninth; closed-tab recordings remain available to
`har_stop`. Each recording admits at most 5,000 requests (completed and in flight
combined), 5,000 pages, steps and segments each, and 128 unmatched early header
events. Late wire headers still update retained requests.

Response bodies default to 256 KiB each, with `maxBodyBytes` capped at 1 MiB.
Stored body payloads are limited to 20 MiB per session and 64 MiB across sessions;
pending fetches reserve budget before dispatch. At most 8 body fetches run at
once across all sessions; excess bodies are skipped with a comment. UTF-8 text
is truncated at character boundaries, base64 at complete encoding groups.
`har_status` includes `memory`, `bodiesSkipped` and `metadataDropped` counters;
`har_stop` reports skipped bodies and dropped metadata in its summary. These are
payload limits, not a total heap ceiling: headers, request bodies and temporary
CDP responses also consume memory.

**What a HAR masks.** Unless you approve `includeSensitive`, these values are
replaced with `REDACTED`:

- `Authorization`, cookie and similar headers, and all cookie values;
- secret parameters (`token`, `code`, `api_key`, ...) in the query or the hash of an
  address: of the request, the page, a step, in headers such as `Referer` and
  `Location`, and of an address inside such an address;
- the values of secret keys (`password`, `token`, `otp`, `code`, ... and your
  `redact.bodyKeys`) in JSON, form and multipart bodies. What the body looks like
  decides, not its type. JSON inside a JSON string or a form field is masked too. A
  list or an object is masked whole too, but under `code`, `session`, `key`, `auth`,
  `signature`, `pin` and `pass` it is kept and only the secret keys in it are masked.

A body that is broken JSON and names a secret is not saved, and a comment says so;
that can also be a script that begins with `{`.

A name is judged by its words: `authToken`, `csrf_token`, `clientSecret`, `cardNumber`,
`cvv` and `user[pin]` are masked; `passengers`, `rootPath` and `nextPageToken` are not.
`code`, `session`, `key`, `auth` and `signature` count only by themselves. Add other names
of your site to `redact.bodyKeys` and `redact.headers`.

**What it does not mask:**

- a secret in the text of a GraphQL query, in XML, HTML, a script (also JSONP), an
  event stream or an uploaded file;
- JSON that follows other text, as in a line of a log;
- an address or a form inside a string of JSON;
- in an address: a secret in the path (`/reset/<token>`) or after a `;`, and your own keys as parameters;
- a secret that its key does not name (`{"name": "password", "value": "..."}`), and a
  header or key with a name of your own until you add it to `redact`;
- what you type by hand while it records (`_userActions`), except in fields that look
  like a password, a code or a card number. `actions: false` leaves it out.

Look through a HAR before you share it. Recordings made with earlier versions may hold
such values too.

## Tab isolation

On by default. Every conversation gets its own **session**: its own background
tabs, in a tab group named after the work, for example "Docs dashboard". Several
agents can use one browser at the same time without touching each other's tabs or
yours. In a browser without tab groups it works the same, only without the group.

**How an agent uses it.** Every tool except `code_api` and `recall` takes two
optional parameters, `session` and `task`:

```text
Your first browser call: pass task:"2-4 words naming the work" (it names the tab group).
The reply gives you a session id; pass session:"<id>" on every later call, including
run_code and finish_session. Never use an id you were not given.
```

```js
navigate { url: "https://example.com/docs", task: "Docs dashboard" }
// ... session: ses_0123456789abcdef (pass session:"ses_0123456789abcdef" on every later call)
click { ref: "@e12", session: "ses_0123456789abcdef" }
finish_session { session: "ses_0123456789abcdef" }
```

`task` always starts a new session, so it is sent once. Without a `task` the group is
named after the first site. A client that cannot pass an id, or that only ever has one
conversation, can set `AUTODOM_SESSIONS=single`: one shared session per server process.
An AI app that was running when AutoDOM was updated from a version without sessions stays in
that mode until it is started again: its conversations keep the tool list they were given.

**Whose tab it is.**

- A tab belongs to one session at a time. Tabs and popups opened from a session's tab
  join that session.
- Your own tabs are left alone. Only `pin_tab` takes one, and it goes back to where it
  was when the session ends. `switch_tab` moves between the session's own tabs.
- An agent never closes or leaves a page you opened. When you open one in a tab the
  agent created, that tab is yours from then on: it leaves the group, stays open when
  the session ends, and the agent goes on in a new tab. Only pressing Reload changes
  nothing about whose tab it is.
- While you have taken a tab over ("Take over" until "Hand back"), or show a workflow that
  is being recorded, you act for the agent: what you open there is the session's. If the
  session ends meanwhile, the tab stays open and is yours.
- A tab you lent with `pin_tab` can be navigated by the agent, but not closed, also not
  with `force:true`: it goes back to you.
- `list_tabs` shows the session's tabs. With `all:true` it also shows yours, and only
  counts those of other sessions (`inUseByOtherSessions`).
- Held actions, diagnostics, recordings, drafts, runs, downloads and step snapshots are
  kept per session. Only the session that holds a tab hears of its dialogs and can answer
  them.

**Errors.** An error never names another session.

| Code | Meaning | What the agent does |
|---|---|---|
| `SESSION_REQUIRED` | No id was passed and there are live sessions | Pass `session`, or `task` to start a new one |
| `SESSION_UNKNOWN` | The session ended or never existed; the text says why | Start a new one with `task` |
| `TAB_IN_USE` | The tab is another session's, or yours | Use its own tab; `pin_tab` for one of yours, if you asked for it |
| `TAB_CLOSED` | The session's tab was closed | `navigate {url}` opens a new one |
| `TAB_MOVED` | You took the tab out of the group; it is yours now | Go on in a new tab |
| `TAB_NAVIGATED` | You opened a page in the tab; a tab the agent created is yours now | Go on in a new tab. In a tab you lent: look at the page, then call again |

A `TAB_` error stops a script, batch or workflow at once and says what changed.

**When a session ends.**

| Event | What happens |
|---|---|
| `finish_session` | The tabs the session created are closed and yours are given back. A tab with a page you opened stays open. A tab whose page asks "Leave this page?" is left to you and named in the reply |
| No call for 30 minutes | The same, except that a tab you are looking at stays open |
| The client is gone for 2 minutes | The same as for 30 idle minutes |
| The extension or the server restarts | Sessions are restored. One that cannot be answers `SESSION_UNKNOWN` |
| The browser restarts | Every session has ended: `SESSION_UNKNOWN` |

**Limits.**

- Sessions share the browser profile: cookies, logins, site storage, the clipboard and
  the downloads folder. Two sessions on one site use the same login.
- What you do in a session's tab within about 3 seconds of the agent's own action cannot
  always be told apart from the result of that action.
- In a tab you are looking at, AutoDOM tells your own click or key press from what the page
  does by itself. If a page moves on within 10 seconds of your input, or AutoDOM cannot
  tell, it counts as opened by you and the tab is yours.
- Without a session (`AUTODOM_SESSIONS=single`) and in scheduled runs the same holds, but
  nobody is told: the next `navigate` opens a new tab, a scheduled run stops.
- JavaScript that already runs in a page cannot be called back. A script stops at its
  next call.
- `AUTODOM_ISOLATION=0` turns all of this off: calls follow the active tab.

**Your tab keeps its size.** AutoDOM works at the tab's real size and never
resizes or un-maximises a browser window. The size of the page changes only
when a call asks for it (`set_viewport`, `emulate {viewport}`), only in that
session's own tab, and the real size returns with `emulate {reset:true}` or when
the session ends. In Firefox the tab sits in a small window of its own meanwhile. A full-page screenshot enlarges the page for a moment and puts
it back.

One thing AutoDOM cannot prevent (Firefox has no such bar): while its debugger is attached to a tab,
Chrome shows a "started debugging this browser" bar in the window, which takes
about 56 px of height from every tab in it. It goes away a few seconds after the
session ends. Starting Chrome with `--silent-debugger-extension-api` hides it.

With tab isolation off, `close_popup` and `close_tab` leave a popup open that you
opened by a click or key while AutoDOM worked on the same page. A page that keeps
such events to itself can hide yours: a popup from its links or from a script AutoDOM
runs there, or in the second after an action, may then count as AutoDOM's.

## Configuration reference

The server port is a flag, not an environment variable: `--port N`.

Bridge and runtime:

| Variable | Default | Purpose |
|---|---|---|
| `AUTODOM_TOKEN` | random | A token of your own instead of the generated one. It does not expire and `autodom revoke` cannot change it |
| `AUTODOM_ALLOWED_EXTENSION_IDS`, `AUTODOM_ALLOWED_EXTENSION_ORIGINS` | canonical AutoDOM ID | Extra extension IDs or origins, comma separated, for fork or dev builds |
| `AUTODOM_TOOL_TIMEOUT` | `30000` | Per tool call, ms |
| `AUTODOM_RECONNECT_GRACE` | `8000` | How long a call waits for the extension to reconnect before failing, ms |
| `AUTODOM_BOOTSTRAP_WAIT` | `12000` | How long a call waits for the primary/proxy election, ms |
| `AUTODOM_HEARTBEAT_MS` | `3000` | Launcher liveness check, ms |
| `AUTODOM_INACTIVITY_TIMEOUT` | `600000` | Idle shutdown, ms; `0` disables |
| `AUTODOM_AUTO_RESTART` | `1` | `0`: do not restart onto a newer `server/` found on disk |
| `AUTODOM_SERVER_SELF_UPDATE` | `1` | `0`: do not download and install server updates |
| `AUTODOM_ISOLATION` | `1` | `0`: no sessions and no tab groups; calls follow the active tab |
| `AUTODOM_SESSIONS` | one per conversation | `single`: one shared session per server process; no call needs an id |
| `AUTODOM_ISOLATION_IDLE_MS` | `1800000` | Idle time before an unfinished session ends and its tabs are closed (30 min); `0` disables |
| `AUTODOM_HOME` | `~/.autodom` | Workflow mirrors, exports, audit log, tool error log |
| `AUTODOM_SITE_MEMORY` | on | `off`: keep nothing about sites and add no `site_notes` hints. Files live in `<AUTODOM_HOME>/sites/`; see SECURITY.md. |
| `AUTODOM_PROVIDER_EFFORT` | default | Chat providers the bridge calls itself: `low` (temperature 0.2, 2,048 reply tokens, Ollama context 4,096) or `high`. Claude models get `output_config.effort` and never a temperature; OpenAI reasoning models get `reasoning_effort`. |
| `AUTODOM_PROVIDER_TEMPERATURE` | model default | 0-2, for OpenAI-compatible and Ollama models. |
| `AUTODOM_PROVIDER_MAX_TOKENS` | 4096 / 2048 | Max reply tokens (OpenAI-compatible / Anthropic defaults shown). |
| `AUTODOM_OLLAMA_NUM_CTX` | Ollama's own | Ollama context window. |
| `AUTODOM_STEPS_DIR` | system temp folder | Parent of the step snapshots folder (`autodom-steps-<uid>/`); frames are deleted when a session ends |
| `AUTODOM_TOOLS` | `lean` | `full`: list every tool instead of the 22-tool lean list (`use_tool`, `code_api` and `run_code` reach the rest either way). |
| `AUTODOM_LISTING_BUDGET` | unset | How many tools `tools/list` shows: a number (22 or more) or `full`. Wins over `AUTODOM_TOOLS` and the per-client cut. |
| `AUTODOM_CLIENT_PROFILE` | on | `off`: do not cut the list for clients with a tool limit (the order stays). |
| `AUTODOM_CLIENT` | from the handshake | Treat the client as `cursor`, `copilot`, `windsurf`, `codex`, `gemini`, ... when it does not identify itself. |
| `AUTODOM_AUDIT` | on | `0` disables the audit log; `all` also records read-only calls. Typed text, form and cookie values are never written |
| `AUTODOM_AUDIT_RETENTION_DAYS` | `90` | daily audit files older than this are deleted; `0` keeps them forever |
| `AUTODOM_DEBUG` | `0` | `1`: verbose stderr logging |
| `AUTODOM_WIRE_LOG` | `0` | `1`: write every message, typed text included, to `~/.autodom/logs/wire.log` (readable by you only) |

Output and tool listing:

| Variable | Default | Purpose |
|---|---|---|
| `AUTODOM_OUTPUT` | compact | `full`: disable ATK compaction |
| `AUTODOM_TRUST_PROJECT_FILTERS` | `0` | `1`: honour a project-local `.autodom/filters.json` |
| `AUTODOM_PLAYWRIGHT_COMPAT` | `0` | `1`: list the Playwright-compatible aliases |
| `AUTODOM_CODE_MODE` | list them | `0`/`off`: hide `run_code`, `code_api` and `script_*` from `tools/list` (still callable); `only`: list just the Code Mode set. Any other value lists them. |
| `AUTODOM_CODE_PAGE_EVAL` | `allow` | `ask`: each `page.eval` in a `run_code` script needs your approval; `deny`: refuse it |
| `AUTODOM_SCRIPT_SAVE` | `allow` | `ask`: each `script_save` needs your approval; `deny`: refuse saves |

Tool gating:

| Variable | Purpose |
|---|---|
| `AUTODOM_ALLOWED_DOMAINS` | Comma-separated allowlist: only these sites, and their subdomains, may be changed |
| `AUTODOM_BLOCKED_DOMAINS` | Comma-separated denylist; wins over the allowlist |
| `AUTODOM_FILE_DIRS` | More folders AutoDOM may upload from, import workflows from and export to, separated like `PATH` |
| `AUTODOM_CONFIRM_MODE` | `true`: hold destructive tools until you approve them (default off) |
| `AUTODOM_HTTP_TOKEN` | Bearer token for `--http-port` and `--mcp-http-port`; without it both refuse every call |

The domain lists cover every tool that is not read-only: opening a page, and
clicking, typing or running a script on the page the tab shows, including each
batch and workflow step. Reading stays possible everywhere, and an agent can
always leave a blocked page. They belong to the client they are set for, so set
them in each client's `env`. They do not cover frames embedded in an allowed
page, or workflows the browser runs on a schedule by itself.

In-browser chat panel providers (not used by IDE agents):

| Variable | Default |
|---|---|
| `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `AUTODOM_OPENAI_MODEL` | unset, `https://api.openai.com/v1`, `gpt-4.1-mini` |
| `ANTHROPIC_API_KEY`, `AUTODOM_ANTHROPIC_MODEL` | unset, `claude-3-5-sonnet-latest` |
| `OLLAMA_BASE_URL`, `AUTODOM_OLLAMA_MODEL` | `http://localhost:11434`, `llama3.2` |

Keys entered in the popup are held in `chrome.storage.session` (memory only).

Keyboard shortcuts: Cmd/Ctrl+Shift+K toggles the side panel with the chat,
Cmd/Ctrl+Shift+L opens it with the cursor in the prompt. In Firefox they are Alt+Shift+K and
Alt+Shift+L, and you click the prompt before you type. The chat is never part of a web page.

## Security model

- Loopback only. The bridge binds `127.0.0.1`.
- The browser and the server prove themselves to each other before anything passes between them, through
  the native helper; AutoDOM's own programs use a 256-bit token that only you can read. The token
  changes every 12 hours, and `autodom revoke` cuts off everything that is linked at once.
- Frame size is limited during receipt; messages are type- and id-checked
  before routing.
- The chat lives in the side panel, never in a web page. No website can frame AutoDOM's pages, and a
  script in a page can send the extension only a few harmless messages.
- What password fields hold is hidden in every tool result.
- Page content sent to direct AI providers is wrapped as untrusted data.
- Tools that run arbitrary code are in the destructive tier.
- Recall entries hold page content and live only in bridge memory. Nothing is
  sent off the machine except by the chat providers you configure.

Details and extension permissions: [SECURITY.md](SECURITY.md).

## Troubleshooting

| Symptom | Fix |
|---|---|
| IDE reports "Transport closed" | Kill stale processes on the bridge port, restart the IDE |
| Popup shows Problem or Set up AutoDOM | Read the line under the word; run Bridge check, then Fix; reload the extension; check the port (Config, Advanced) matches the server's `--port` |
| Popup shows Standby | Another browser is the active one; press **Use this browser** |
| Forked or dev extension cannot connect | Add its ID to `AUTODOM_ALLOWED_EXTENSION_IDS` |
| IDE lists no tools | Use an absolute path in the MCP config; run `node -v` (needs 20.19+); restart the IDE |
| Calls fail with `SESSION_REQUIRED` | The agent did not pass its session id; see [Tab isolation](#tab-isolation), or set `AUTODOM_SESSIONS=single` for a client that cannot |
| Tool calls fail on `chrome://` or Web Store pages, or in Firefox on `about:` pages or Mozilla's add-on site | Extensions cannot inject there |
| Firefox: "AutoDOM has no access to websites" | Open the sidebar and press **Allow access to websites** |
| "... is not possible in Firefox" | The error says why; [INSTALL.md](INSTALL.md#limits-in-firefox) says what to do instead |
| Console or network tools prompt for permission | They ask once per site, by design |
| Output looks truncated | Follow the `recall {id:"..."}` hint, or pass `verbose: true` |
| "Secondary server could not reach primary" or "owns neither the WebSocket port" after an update | That AI tool still runs a server from before 9.0.0. Restart the tool; do not run `--stop`, which would stop the new server |
| Port in use | `node server/index.js --stop`, or run a second instance with `--port 9877` |
| Chat panel: `Ollama 403` | Start Ollama with `OLLAMA_ORIGINS="chrome-extension://*,moz-extension://*,http://localhost,http://127.0.0.1"` |
| Chat panel: model not found | Pick an installed model in the provider settings |
| Update status looks stale | Popup, Updates, Clear extension cache |

More in [INSTALL.md](INSTALL.md#troubleshooting).

## Repository layout

```
extension/
  background/    service worker, tool handlers, workflow engine, action gate,
                 tab isolation, tool lanes, debug capture, HAR recorder, scheduler,
                 pointer gestures (pointer-input.js), step snapshots (step-trail.js)
  content/       session border and run indicator on pages; the chat panel the side panel loads
  popup/         connection and settings UI
  sidepanel/     side panel
  common/        shared helpers
  firefox/       what only the Firefox add-on loads
  offscreen.js   keeps the MV3 service worker alive
  manifest.json
server/
  index.js       MCP server, WebSocket bridge, tool registry
  atk/           output compaction, recall store, snapshot diff, stats, rules
  self-restart.js, update-utils.js, bridge-reaper.js, native-host.js
  automation-store.js, har-export.js, viewer-app.js, step-trail.js, dialog-notes.js
  test/          bridge integration tests (reconnect, proxy, self-update, ...)
launcher/        the npm `autodom` command (autodom.mjs, bootstrap.mjs)
enterprise/      managed-policy templates (macOS plist, Windows registry, Linux JSON)
scripts/         build, pack, build-npm-package, version bump, update manifests, mcp-selftest
tests/           unit tests (node:test); e2e/ runs the tools in a real Chrome or Firefox
docs/            workflow guide, Code Mode benchmark, release signing runbook, npm publishing guide
map/             map of the code for agents and editors (start at map/AGENTS.md)
setup.sh, setup.ps1, update.sh
```

Server tools are registered in `server/index.js` through `server.addTool`;
extension handlers live in the `TOOL_HANDLERS` map in
`extension/background/service-worker.js`.

## Development

```bash
cd server && npm ci

# unit tests (from the repo root)
node --test tests/*.test.mjs server/test/test-update-utils.mjs

# bridge integration tests (from server/), each on its own port
node test/test-reconnect.cjs
node test/test-concurrency.cjs
node test/e2e.cjs
# the full list is in .github/workflows/build.yml

# before a release or any dependency change
cd server && npm audit --audit-level=high
```

One command builds both packages, `dist/chrome` and `dist/firefox`, each also as a zip:

```bash
node scripts/build-extensions.mjs      # needs bash, rsync and zip
```

The Firefox `manifest.json` is made from `extension/manifest.json` by
`scripts/firefox-manifest.mjs`; there is no second one to edit. The end-to-end suite takes either
browser and uses a throwaway profile: `node tests/e2e/run.mjs --browser firefox` (or `chrome`).

Run the playback benchmark from the repo root with `node scripts/playback-bench.mjs`.
It needs FFmpeg with libx264, Playwright, and an extension-capable Chromium
build. Set `CHROME_BIN` to the browser executable and `PLAYWRIGHT_PATH` if
Playwright is installed outside Node's module search path. The benchmark
uses a temporary profile and checks a one-frame marker in 30 and 60 fps clips.
After each timed observation it reads every chunk, checks the fixture’s full
timestamp sequence against pixel signatures, and checks every detailed
thumbnail is present. It reports playback pace, decoder drops and probe cost.

`node scripts/action-bench.mjs` times action tools (click, type, a click that
opens a dialog, a late-rendering target) against a local page with the same
`CHROME_BIN` / `PLAYWRIGHT_PATH` setup. Pass `--extension <dir>` to measure
another build and `--write` to record the run in `docs/action-bench.json`.

Adding a tool: define it in `server/index.js`, add its tier to `TOOL_TIERS`,
add the extension handler, and update the inventory count in
`tests/tool-contract.test.mjs`.

Releases: pushing a `vX.Y.Z` tag runs `.github/workflows/release.yml`, which
builds the CRX, the Chrome zip and the share bundle and attaches them to a
GitHub release. `scripts/bump-version.sh` updates every committed version
string; the Prepare Release workflow can do the bump, commit and tag for you.
Signing is described in [docs/RELEASE-SIGNING.md](docs/RELEASE-SIGNING.md).
The Firefox add-on is signed by Mozilla only when the workflow is started by hand
with `sign_firefox` turned on.

`node scripts/dev-firefox.mjs` builds the Firefox add-on and starts Firefox with it
in a throwaway profile, for that session only. It needs `bash`, `rsync` and `zip`.

## Documentation

| Document | Contents |
|---|---|
| [INSTALL.md](INSTALL.md) | npm install, manual install, Firefox and its limits, per-IDE setup, ports, uninstall |
| [docs/NPM-PUBLISH.md](docs/NPM-PUBLISH.md) | Publishing the `autodom` npm package (owner) |
| [CHANGELOG.md](CHANGELOG.md) | Release history |
| [docs/WORKFLOWS.md](docs/WORKFLOWS.md) | Record, replay, self-heal, export, schedule; approvals, take-over, audit log |
| [AUTOMATION.md](AUTOMATION.md) | Running automation without an AI model |
| [UPDATES.md](UPDATES.md) | Update channel, popup controls, enterprise rollout |
| [SECURITY.md](SECURITY.md) | Authentication, secret storage, permissions |
| [enterprise/README.md](enterprise/README.md) | Force-install policy for managed fleets |
| [docs/FIREFOX-REVIEW-NOTES.md](docs/FIREFOX-REVIEW-NOTES.md) | What Mozilla's reviewers are told about the Firefox add-on |

## License

MIT, as declared in `server/package.json`.
