# Tools

What an agent can call, and how the less obvious tools behave. The exact parameters of a tool come from
AutoDOM itself: `use_tool {name}` or `code_api {tools: [...]}`.

- [All tools](#all-tools)
- [Risk levels](#risk-levels)
- [Videos and images](#videos-and-images)
- [Frames and shadow roots](#frames-and-shadow-roots)
- [Dragging and hovering](#dragging-and-hovering)
- [DOM details and links](#dom-details-and-links)
- [Action cursor](#action-cursor)
- [Step snapshots](#step-snapshots)
- [Output compaction (ATK)](#output-compaction-atk)
- [HAR recordings](#har-recordings)

In Firefox some tools and options are not possible, and others work differently: see
[Limits in Firefox](../INSTALL.md#limits-in-firefox). For limits in every browser, see
[INSTALL.md](../INSTALL.md#limits-in-every-browser).

## All tools

157 tools are registered. A client is shown 22 by default and 138 with `AUTODOM_TOOLS=full`
([which tools a client sees](CONFIGURATION.md#which-tools-a-client-sees)); every tool can be called by name
either way. The other 19 are aliases with the names of Playwright MCP (`browser_click`,
`browser_snapshot`, ...), listed only with `AUTODOM_PLAYWRIGHT_COMPAT=1`.

| Area | Tools |
|---|---|
| Observe | `take_snapshot`, `get_dom_state`, `query_elements`, `deep_query`, `extract_text`, `extract_data`, `get_html`, `get_page_info`, `take_screenshot`, `get_bounding_box`, `get_dom_details`, `get_computed_style`, `check_element_state`, `browser_fetch_raw`, `verify_artifact_counts`, `step_trail` |
| Act | `click`, `type_text`, `fill_form`, `select_option`, `hover`, `press_key`, `scroll`, `drag_and_drop`, `double_click`, `right_click`, `middle_click`, `force_click`, `click_at_coordinates`, `key_down`, `key_up`, `click_by_index`, `type_by_index`, `upload_file`, `list_downloads`, `wait_for_download` |
| Video and images | `media_list`, `media_get_captions`, `media_sample_frames`, `media_capture_frame`, `media_verify_playback`, `media_read_chunk`, `media_control`, `image_list`, `image_get_data` |
| Navigate and wait | `navigate`, `wait_for_text`, `wait_for_element`, `wait_for_navigation`, `wait_for_network_idle`, `handle_dialog` |
| Tabs and frames | `list_tabs`, `open_new_tab`, `switch_tab`, `wait_for_new_tab`, `close_tab`, `pin_tab`, `unpin_tab`, `get_pinned_tab`, `finish_session`, popups (`list_popups`, `switch_to_popup`, `close_popup`, `wait_for_popup`), `list_iframes`, `iframe_interact`, `list_shadow_roots`, `shadow_interact` |
| Scripting | `execute_code`, `evaluate_script`, `execute_async_script` (deprecated), `batch_actions`; [Code Mode](CODE_MODE.md): `run_code`, `code_api`, `script_save`, `script_list`, `script_get`, `script_delete` |
| Debugging | `get_console_logs`, `get_network_requests`, `har_start`, `har_status`, `har_entries`, `wait_for_request`, `har_stop`, `performance_start_trace`, `performance_stop_trace`, `network_rules`, `emulate`, `emulate_media`, `set_viewport`, `set_geolocation`, `print_to_pdf` |
| Storage | `get_cookies` (values hidden unless you approve `values:true`), `set_cookie`, `delete_cookie`, `clear_cookies`, `get_storage`, `set_storage`, `set_attribute` |
| Workflows | `workflow_record_start`, `workflow_record_stop`, `workflow_save`, `workflow_from_recording`, `workflow_list`, `workflow_get`, `workflow_view`, `workflow_delete`, `workflow_run`, `workflow_run_many`, `workflow_export`, `run_list`, `run_get`, `run_report_view`, `run_cancel`, `run_undo`, `schedule_create`, `schedule_list`, `schedule_update`, `schedule_delete` |
| Control and audit | `approval_rules`, `audit_query`, `get_tool_tiers`, `confirm_action`, `cancel_action`, `autodom_diagnostics`, `start_recording`, `stop_recording`, `get_recording`, `get_session_summary` |
| Other tools, output | `use_tool`, `recall`, `token_stats`, `site_notes` |
| Chat | `get_pending_chat_requests`, `respond_to_chat` (an IDE agent answers AutoDOM's chat) |
| Page-provided | `webmcp_list_tools`, `webmcp_call_tool` (tools a page registers through WebMCP) |

Every tool except `code_api` and `recall` also takes `session` and `task`, see [SESSIONS.md](SESSIONS.md).
`navigate`, `open_new_tab`, `browser_navigate` and `browser_tabs` take `incognito` and `incognitoReason`:
use them when you were asked for incognito or the task needs a logged-out state, and leave them out otherwise
([rules](SESSIONS.md#incognito-and-private-windows)). `list_tabs` says of every tab whether it is `incognito`;
other lists mark those that are.
Workflows and schedules are described in [WORKFLOWS.md](WORKFLOWS.md).

## Risk levels

`get_tool_tiers` returns the level of every tool.

| Tier | Meaning | Examples |
|---|---|---|
| read | no side effects | `take_snapshot`, `get_html`, `get_console_logs`, `list_tabs` |
| write | changes the page, and can be undone | `click`, `type_text`, `scroll`, `select_option`, `set_attribute` |
| destructive | leaves the page, stores or sends something, reaches files, or runs code | `navigate`, `open_new_tab`, `fill_form`, `upload_file`, `set_cookie`, `execute_code`, `batch_actions`, `workflow_run` |

With `AUTODOM_CONFIRM_MODE=true` every destructive call waits for your approval, and some calls, such as
`upload_file`, always do: see [Approvals](../SECURITY.md#approvals). Rules for single sites
(`approval_rules`) are described in [WORKFLOWS.md](WORKFLOWS.md#approval-rules). Every write and destructive
call is recorded in the audit log (`audit_query`).

## Videos and images

To analyse a video, go cheapest first and stop when you have the answer:
`media_list` finds every video (frames, shadow roots, YouTube/Vimeo iframes)
and marks the primary one; `media_get_captions` returns what it says (on
YouTube, the transcript); `media_sample_frames` returns keyframes as images,
seeking without playing, downscaled to 768 px, with blank and near-duplicate
frames dropped (`mode: "scene"` keeps the biggest visual changes). Cross-origin video
without CORS falls back to a screenshot of the player; DRM-protected video reports that
its frames are unreadable.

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

## Frames and shadow roots

When a target lives in an iframe or open shadow root, inspect
`contextHighlights` and reuse the returned target fields in the next action.
If several frames match, select the intended document before clicking.

## Dragging and hovering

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
  trusted pointer, just without interception. If even that stalls, the drag is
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

## DOM details and links

`get_dom_details` is for what a screenshot or snapshot cannot show, for example
whether a dropdown refreshed after a permission change. It
describes a region (a selector or `@eN` ref; the whole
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

## Action cursor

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

## Step snapshots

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

Frames are deleted when the session ends (`finish_session`, or the client gone for
2 minutes), when the server exits, after 15 minutes without a new frame, and any time with the
**Clear** button of *Step snapshots* in the popup's Storage & cache. Set
*Step snapshots* to Off in the popup's Features tab to turn capture off, or to
All tabs to capture tabs AutoDOM did not open. Capture keeps the tab's
debugger attached, so Chrome shows its "started debugging" bar there; cancel
the bar and capture stops on that tab. Chrome may not paint a tab it is
hiding: if capture keeps failing on a tab it is skipped for a minute (those
actions carry no `step`), so a slow capture does not hold actions up for
long. The chat's own requests and scheduled scripts are not captured. See
[SECURITY.md](../SECURITY.md#step-snapshots) for what is and is not recorded.

## Output compaction (ATK)

ATK ("AutoDOM Token Killer") shortens large tool results before they leave the server. It is on
by default. The full text is kept for 30 minutes, see [below](#getting-back-what-was-cut).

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

### Getting back what was cut

```
[full output: 1833 lines · recall {id:"2eb8de"} · grep/from/lines to page]
```

`recall {id, from, lines}` pages through the original; `recall {id, grep}`
returns matching lines with line numbers. Entries live in bridge memory for 30
minutes (64 entries, 32 MB).

### Other controls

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

Source: [`server/atk/`](../server/atk), tests in `tests/atk.test.mjs`.

## HAR recordings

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

### What a HAR masks

Unless you approve `includeSensitive`, these values are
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

### What a HAR does not mask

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
