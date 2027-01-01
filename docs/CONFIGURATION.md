# Configuration

- [HTTP instead of stdio](#http-instead-of-stdio)
- [Which tools a client sees](#which-tools-a-client-sees)
- [Which arguments are accepted](#which-arguments-are-accepted)
- [What AutoDOM remembers about a site](#what-autodom-remembers-about-a-site)
- [The guide for the model](#the-guide-for-the-model)
- [Which client AutoDOM sees](#which-client-autodom-sees)
- [Variables](#variables)
- [Processes](#processes)
- [Keyboard shortcuts](#keyboard-shortcuts)

## HTTP instead of stdio

Two more ways to reach the server, both off by default:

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

## Which tools a client sees

By default every client is shown the lean list: 22 tools in about 24 KB instead
of 138 in about 119 KB. It is enough to drive a page (`navigate`,
`take_snapshot`, `click`, `type_text`, `fill_form`, `press_key`, `scroll`,
`hover`, `select_option`, the two waits, `take_screenshot`, `extract_text`,
tabs, `handle_dialog`, `confirm_action`, `cancel_action`, `finish_session`),
and three tools in it reach everything else:

- `use_tool` lists the other tools one line each (`{query}` narrows it),
  returns one tool's parameters (`{name}`) and calls it (`{name, args}`). The
  tool runs exactly as if called by name: same lenient arguments, approvals,
  audit and output shaping. For a model that calls tools one at a time.
- `code_api` and `run_code` do the same from a script.

Every tool stays callable by name. `AUTODOM_TOOLS=full`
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
wins over everything; `AUTODOM_CODE_MODE` hides the Code Mode tools or lists only them
([CODE_MODE.md](CODE_MODE.md#which-tools-are-listed)).
`AUTODOM_CLIENT=cursor` tells AutoDOM which client it is when the client does
not say, and `AUTODOM_CLIENT_PROFILE=off` turns every automatic cut off.

A failed call is marked `isError` in the MCP result as well as carrying
`{"error": ...}` in its text, usually with a `hint` saying what to call next.

## What AutoDOM remembers about a site

When a call fails on a site and the next
attempt works, AutoDOM keeps the pair ("selector `#buy` was not found, text
`Buy now` worked"). The next time that call fails there, the result carries it
as one `site_notes` line. An agent can also write a lesson down
(`site_notes {action:"write", text}`, reached through `use_tool`); it comes back
on the first `navigate` to that site in a later session. Local files only, no
typed text or page content, off with `AUTODOM_SITE_MEMORY=off`
([SECURITY.md](../SECURITY.md#site-memory)).

## The guide for the model

`code_api {guide:"start"}` (also `targeting`,
`waits`, `errors`, `sessions`, `tools`, `code-mode`) returns a short how-to, each topic
under 1,500 characters. The same text is exposed as MCP resources
(`autodom://guide/<topic>`), as the `autodom_task` prompt, and as a skill file
(`skills/autodom/SKILL.md`, see [INSTALL.md](../INSTALL.md#the-agent-guide-as-a-skill)). It is generated from
`server/guide.js`; change it there and run `node scripts/build-skill.mjs`.

## Which arguments are accepted

Models fill arguments in different ways. Before a call is validated, AutoDOM
accepts what the schema makes unambiguous: `null` or `""` for a parameter that
is left out, `"80"` or `"80px"` for 80, `"true"` for true, a list as JSON text or
as one item, `"Down"` for `"down"`, `source_selector` for `sourceSelector`, and
the names other tools use (`from`/`to`, `source`/`target`, `startX`/`endY`,
`dx`/`dy`, `{direction: "up", distance: 80}` for a drag, `element` for `selector`).
A parameter that nothing recognises is dropped, and the result ends
with a line saying so, with a "did you mean". A call that is missing something
required still fails, and says what.

## Which client AutoDOM sees

AutoDOM sees which client is asking (`clientInfo.name` in the MCP handshake), not which model is
behind it. `autodom_diagnostics` shows `mcpClient`: which client it took yours for, how
many tools it was shown, and warnings (a list past the client's limit, a list
too large for a small model). The same is written to the server log the first
time a client lists tools. The schemas themselves are checked in CI against what
a narrow function-calling schema rejects (no `$ref`, `propertyNames`,
`exclusiveMinimum`, untyped properties, ...).

## Variables

The port is a flag, not a variable: `--port N` (default 9876). Set the variables in the `env` block of the
MCP entry.

### Server

| Variable | Default | Purpose |
|---|---|---|
| `AUTODOM_APP_DIR` | `~/AutoDOM` | Folder of the npm install. A full path, set in your login environment, see [INSTALL.md](../INSTALL.md#where-it-lives) |
| `AUTODOM_BROKER` | `1` | `0`: no separate broker process, see [Processes](#processes) |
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
| `AUTODOM_HOME` | `~/.autodom` | Workflow mirrors, exports, audit log, tool error log, and `setup.json`: what `autodom setup` wrote |
| `AUTODOM_SITE_MEMORY` | on | `off`: keep nothing about sites and add no `site_notes` hints. Files live in `<AUTODOM_HOME>/sites/`; see [SECURITY.md](../SECURITY.md#site-memory). |
| `AUTODOM_PROVIDER_EFFORT` | default | Chat providers the bridge calls itself: `low` (temperature 0.2, 2,048 reply tokens, Ollama context 4,096) or `high`. Claude models get `output_config.effort` and never a temperature; OpenAI reasoning models get `reasoning_effort`. |
| `AUTODOM_PROVIDER_TEMPERATURE` | model default | 0-2, for OpenAI-compatible and Ollama models. |
| `AUTODOM_PROVIDER_MAX_TOKENS` | 4096 / 2048 | Max reply tokens (OpenAI-compatible / Anthropic defaults shown). |
| `AUTODOM_OLLAMA_NUM_CTX` | Ollama's own | Ollama context window. |
| `AUTODOM_STEPS_DIR` | system temp folder | Parent of the step snapshots folder (`autodom-steps-<uid>/`); frames are deleted when a session ends, or after 15 minutes without a new one |
| `AUTODOM_TOOLS` | `lean` | `full`: list every tool instead of the 22-tool lean list (`use_tool`, `code_api` and `run_code` reach the rest either way). |
| `AUTODOM_LISTING_BUDGET` | unset | How many tools `tools/list` shows: a number (22 or more) or `full`. Wins over `AUTODOM_TOOLS` and the per-client cut. |
| `AUTODOM_CLIENT_PROFILE` | on | `off`: do not cut the list for clients with a tool limit (the order stays). |
| `AUTODOM_CLIENT` | from the handshake | Treat the client as `cursor`, `copilot`, `windsurf`, `codex`, `gemini`, ... when it does not identify itself. |
| `AUTODOM_AUDIT` | on | `0` disables the audit log; `all` also records read-only calls. Typed text, form and cookie values are never written |
| `AUTODOM_AUDIT_RETENTION_DAYS` | `90` | daily audit files older than this are deleted; `0` keeps them forever |
| `AUTODOM_DEBUG` | `0` | `1`: verbose stderr logging |
| `AUTODOM_WIRE_LOG` | `0` | `1`: write every message, typed text included, to `~/.autodom/logs/wire.log` (readable by you only), until an incognito window is used |

### Output and tool list

| Variable | Default | Purpose |
|---|---|---|
| `AUTODOM_OUTPUT` | compact | `full`: disable ATK compaction |
| `AUTODOM_TRUST_PROJECT_FILTERS` | `0` | `1`: honour a project-local `.autodom/filters.json` |
| `AUTODOM_PLAYWRIGHT_COMPAT` | `0` | `1`: list the Playwright-compatible aliases |
| `AUTODOM_CODE_MODE` | list them | `0`/`off`: hide `run_code`, `code_api` and `script_*` from `tools/list` (still callable); `only`: list just the Code Mode set. Any other value lists them. |
| `AUTODOM_CODE_PAGE_EVAL` | `allow` | `ask`: each `page.eval` in a `run_code` script needs your approval; `deny`: refuse it |
| `AUTODOM_SCRIPT_SAVE` | `allow` | `ask`: each `script_save` needs your approval; `deny`: refuse saves |

### What an agent may do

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

### AI providers of the chat

Not used by IDE agents.

| Variable | Default |
|---|---|
| `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `AUTODOM_OPENAI_MODEL` | unset, `https://api.openai.com/v1`, `gpt-4.1-mini` |
| `ANTHROPIC_API_KEY`, `AUTODOM_ANTHROPIC_MODEL` | unset, `claude-3-5-sonnet-latest` |
| `OLLAMA_BASE_URL`, `AUTODOM_OLLAMA_MODEL` | `http://localhost:11434`, `llama3.2` |

Keys entered in the popup are held in `chrome.storage.session` (memory only).

## Processes

By default the port is owned by a separate broker process (`index.js --bridge-only`) that belongs to no
client. The server process of each client attaches to it as a worker, so one client that quits does not take
the tools of the others down. The owner writes a lock file (process id, port, token; readable only by you) in
the system's temporary folder.

With `AUTODOM_BROKER=0` the first server process owns the port and later ones go through it.

A server that finds a newer `server/` on disk restarts itself in place (`AUTODOM_AUTO_RESTART=0` turns that
off), see [UPDATES.md](../UPDATES.md#the-server-updates-itself-too).

## Keyboard shortcuts

| Browser | Side panel with the chat, on and off | Side panel at the prompt |
|---|---|---|
| Chromium | Cmd/Ctrl+Shift+K | Cmd/Ctrl+Shift+L |
| Firefox | Alt+Shift+K | Alt+Shift+L (click the prompt before you type) |
