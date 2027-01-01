# Security

- [Who may link to the server](#who-may-link-to-the-server)
- [Optional HTTP ports](#optional-http-ports)
- [Approvals](#approvals)
- [What a website can reach](#what-a-website-can-reach)
- [Password fields](#password-fields)
- [Cookies and other sites](#cookies-and-other-sites)
- [Files](#files)
- [Domain limits](#domain-limits)
- [What the logs hold](#what-the-logs-hold)
- [API key storage](#api-key-storage)
- [Browser-extension permissions](#browser-extension-permissions)
- [Tools that execute arbitrary JavaScript](#tools-that-execute-arbitrary-javascript)
- [Plans in the chat](#plans-in-the-chat)
- [What a page says is data](#what-a-page-says-is-data)
- [Which addresses tools open](#which-addresses-tools-open)
- [What an AI provider receives](#what-an-ai-provider-receives)
- [Site memory](#site-memory)
- [Step snapshots](#step-snapshots)
- [The npm install and the AutoDOM folder](#the-npm-install-and-the-autodom-folder)
- [Updates](#updates)
- [Reporting a vulnerability](#reporting-a-vulnerability)

## Who may link to the server

The server (`server/index.js`) listens on `ws://127.0.0.1:<port>` (default `9876`), for
this machine only. Its secret is a random 256-bit token. Two files hold it, both readable
only by you: `~/.autodom/run/bridge-<port>.json` and the lock file in the temporary
folder. Files that are links, belong to someone else or can be written by others are
not used.

**A browser and the server prove themselves to each other** before anything else passes
between them:

1. The browser connects with the extension's Origin. That alone counts for nothing, since
   any program can send it. A web page or another Chromium extension gets HTTP 401. (Firefox gives
   every install an Origin of its own, so there any add-on may start, and fails at the next step.)
2. The server sends a one-time challenge. The extension passes it to its native helper,
   which the browser starts for AutoDOM's extension only. The helper reads the token and
   makes the answer.
3. The server checks the answer, then answers a challenge from the extension in the same
   way. The extension sends no prompt, runs no tool and shows no approval before that.

The answers are HMACs over the role, the port, the origin and the challenge, so none of
them can be used twice or elsewhere. The token itself is not sent, and the extension never
sees it. This keeps two people who use AutoDOM on one machine apart, and a program that
only sits on the port gets nothing.

**Programs** (AutoDOM's own processes, the helper, `autodom setup`) send the token in the
`Authorization` header, compared in constant time. A token in the URL is refused, and so
is a `Host` that is not a loopback name.

**When there is no proof, there is no link:**

- *The helper is missing:* the side panel says "Set up AutoDOM" and shows the command.
- *The server is older:* it may only be asked for its version and told to update.
- Nothing such a server or browser says about an agent's session is acted on: it can end no session and
  close no tab.
- *The extension is older:* it is told once to reload, which loads new files if they are there.
- *The browser and the server run on different systems,* such as a server in WSL or a container and a
  browser on Windows: the helper cannot read the token there, so they do not link. Run both on
  the same system.

**The token ends.** It changes every 12 hours; open links stay. `autodom revoke` (or
`autodom setup --revoke`) changes it at once for every running server and closes all links.
Your browsers and AI tools link again by themselves. A token you set with `AUTODOM_TOKEN`
does not change until you change it.

**What this cannot stop:** a program that already runs as you. It can read what
AutoDOM can read, so it can also link, as a program or as a browser.

For a build with another extension ID, add the ID with `AUTODOM_ALLOWED_EXTENSION_IDS` or
`AUTODOM_ALLOWED_EXTENSION_ORIGINS`, and register the helper for it
(`autodom setup --browsers <browser> --extension-id <id>`, or from a clone
`./setup.sh` with the same options). Later setups and updates keep it.

### Firefox

The Firefox add-on links with the same challenge and proof. Three things differ:

1. Firefox gives every installed add-on a random `moz-extension://<uuid>` origin, which
   does not say which add-on it is. So the server sends a challenge to any origin of
   that form, and links none without the proof. The optional HTTP ports refuse such an
   origin, unless you allowed it yourself.
2. Firefox starts the helper only for the add-on ID in its host manifest, the one that
   AutoDOM's add-on has signed and unsigned, and tells it which add-on calls, but not the origin.
   The add-on names its own, and the helper signs for a `moz-extension://` origin only.
   For a Chromium browser the helper never reads an origin from the request.
3. A server from before Firefox support refuses the add-on with HTTP 401. The side panel
   then names that server and says to run `autodom setup`.

At most 8 connections of known origins and 4 of other Firefox add-ons wait for a proof at a
time, for 10 seconds and 1024 bytes each. A missing or wrong proof closes the connection with code 1008 and is
logged; challenge and proof go into no log.

WebSocket messages are capped at 32 MiB by the transport on primary and
proxy connections, before the complete payload is buffered or parsed.
Unknown message types, malformed IDs and oversized payloads are
ignored or rejected before they reach a tool.

## Optional HTTP ports

`--http-port` (REST) and `--mcp-http-port` (MCP over HTTP) are off by default
and listen on `127.0.0.1`. When one is on, every request passes three checks,
in this order:

1. **Host** must be a loopback name, so a domain name pointed at this machine
   gets nothing.
2. **Origin** must be absent (a script, an SDK), AutoDOM's extension, or a page
   served from this machine. Any other page gets 403 and no CORS header.
3. **Token.** `Authorization: Bearer <AUTODOM_HTTP_TOKEN>`, compared in
   constant time. A port started without that variable answers 401 to every
   call. A token in the URL is not accepted.

Only `/health` works without the token. The REST API runs only listed tools,
checks their arguments, and refuses bodies over 4 MiB.

## Approvals

Some calls run only after you approve them:

| Call | When |
|---|---|
| Every destructive tool | with `AUTODOM_CONFIRM_MODE=true` |
| What one of your approval rules answers with "ask" | always |
| `upload_file` | always, each time |
| `get_cookies {values:true}`, `har_start {includeSensitive:true}` | once per site and session |
| Cookies, or a raw fetch with your login, of another site than the current page's | once per site and session |
| `page.eval` in scripts, `script_save` | with `AUTODOM_CODE_PAGE_EVAL=ask`, `AUTODOM_SCRIPT_SAVE=ask` |

- **You answer, not the agent.** An MCP client that supports elicitation asks you
  inline. For the others the number on AutoDOM's toolbar icon says how many calls
  wait: click it and answer in the side panel. `confirm_action` waits for that
  answer; it cannot give it.
- **Only the side panel counts.** An answer from a web page, a content script, or
  AutoDOM's own page opened in a tab is refused, since an agent can click there. No tool may open or act on AutoDOM's own pages.
- **What runs is what you saw.** The held call runs once with the held parameters.
  It expires after 5 minutes. No answer, no browser and a rejection all mean it
  does not run.
- **A standing yes.** An approval rule with `allow` that names the tool answers for
  you on the sites it matches: `/rules add allow github.com any upload_file` in the
  side panel's chat. A rule that names no tool does not.
- **The chat** follows this table when an AI program (Claude, Copilot) answers it. When it uses an AI provider directly
  it has rules of its own: it asks before each change, unless "Prompt before mutating actions" is off. Then it asks
  for nothing, cookie values and uploads included.
- A client that answers its own elicitation prompts approves in your place: that is
  up to the client.

The risk of each tool is one table, used by the server and the extension alike
(`server/tool-tiers.js`).

## What a website can reach

- **The chat is not part of any page.** It runs in the browser's side panel, so a page
  cannot read a conversation, type into it or press its buttons. While a chat run is
  active, the page you look at shows an "Automation running" label with a Stop button, in
  a closed shadow root. Stop answers only a real click and ends only that run.
- **No website can open or frame AutoDOM's pages.** The extension offers web pages no
  files (`web_accessible_resources` is empty), and its content security policy allows
  only its own scripts and only its own pages as frames.
- **Each message is accepted only from the part that needs it.** The side panel, and
  the settings page inside it, may use the chat, the settings and the tools. A script in
  a web page may take over its own tab, report steps while you record a workflow, and stop
  the run its label shows. Everything else is refused, and so is a message type nobody
  listed (`extension/background/senders.js`).

## Password fields

What a password field holds is replaced by `[hidden, N characters]` in every tool result,
whichever tool read it, before the result reaches an AI model or an MCP client.

- **Which fields:** type `password`; autocomplete `current-password`, `new-password`,
  `one-time-code`, `cc-number` or `cc-csc`; and names such as `password`, `pin`, `otp`, `cvv`
  or `card-number`. Frames and open shadow roots are included, and so is a field whose
  password the site shows as plain text.
- **What changes:** a value that is equal to what the field holds, and `value="..."` in
  returned HTML and snapshots. The page's other text stays as it is, also when the
  password is a common word.
- **If the page does not answer within a second,** every field value in the result is hidden.
- **Not covered:** a secret the page shows as ordinary text, a screenshot of one, and a
  value that JavaScript an agent runs has changed before returning it.

## Cookies and other sites

`get_cookies` lists names, flags and expiry with the values hidden. Raw fetches
(`fetch_page_source`, `browser_fetch_raw`, `verify_artifact_counts`) run freely on
the current page's site and its subdomains, and on any site with
`credentials: "omit"`, which sends no login. The administrator's blocklist, your
approval rules and the domain limits judge the URL a call names. A fetch that is
redirected to a blocked site returns nothing.

JavaScript run in a page can still read what that page can: its storage, and
cookies without the HttpOnly flag.

## Files

Uploads, workflow imports, and exports, HARs and traces with a path of their own use
only these folders: Desktop, Documents, Downloads, Pictures, Movies, Music, the
system's temporary folder, `~/.autodom/exports` and `~/.autodom/workflows`, the folder
the MCP server was started in (the project, in an IDE; never your home folder or `/`),
and those in `AUTODOM_FILE_DIRS`.

- A path is judged by where it leads, with links resolved.
- Hidden files and folders, keys, password stores and files named after credentials
  are never used.
- A written file is readable only by you, and an existing one is replaced only with
  `overwrite: true`.

## Domain limits

`AUTODOM_ALLOWED_DOMAINS` and `AUTODOM_BLOCKED_DOMAINS` decide which sites an
agent may change. The server refuses a call that names a blocked target. For
everything else the extension checks the page the tab shows right before the
call runs, batch and workflow steps included, because only the browser knows
where a redirect or a click has led.

- Read-only tools are not limited: the lists protect a site from being changed,
  not from being read. The exceptions are cookies and raw fetches, which can reach a
  site no tab shows.
- Each client is held to the lists set for it, whichever AutoDOM process owns
  the port. Approving a call does not lift them.
- A browser whose extension is too old to check pages is refused, and an
  allowlist in which no entry is a domain allows nothing.
- Not covered: frames embedded in an allowed page, workflows the browser runs
  on a schedule without a server, and requests sent by JavaScript an agent runs
  in an allowed page.

## What the logs hold

| File | Holds |
|---|---|
| `~/.autodom/audit/YYYY-MM-DD.jsonl` | Tool, site, target, decision. Kept 90 days (`AUTODOM_AUDIT_RETENTION_DAYS`) |
| `~/.autodom/logs/tool-errors.log` | Failed calls. Rotated at 1 MiB, one old file kept |
| `~/.autodom/runs/` | The newest 50 `run_code` runs, including the script as written, what it printed and the beginning of its result |
| `~/.autodom/runs/*.replay.json` | While a script waits for your approval: the script, its input and the full results of its calls, **not redacted**. Deleted when the script goes on or ends. If you do not answer and it is not taken up again, the file stays until 50 newer runs have pushed it out |
| The add-on's storage | The last 500 actions of chats that use an AI provider directly: time, site, tool, decision |
| `<temp>/autodom-bridge-only-<port>.log` | What the background server prints. A chat's question and answer appear with their size, never their text, and an error with its kind only, since messages can quote what was read. Up to 10.0.0 it held the beginning of both: see the [changelog](CHANGELOG.md#1001) |
| `~/.autodom/logs/wire.log` | Only with `AUTODOM_WIRE_LOG=1`: every message as it is, typed text included, until an [incognito window](#incognito-windows) is used |
| `~/.autodom/logs/wire-<pid>.log` | Only when an MCP entry starts `server/wrapper.js`: the same |

What was cut from a long result can hold page content. It is kept for 30 minutes in the server's memory
(`recall`) and never written to a file.

Typed text, form values, cookie and storage values, request bodies and headers,
workflow variables, dialog answers and secret URL parameters are replaced by
`[REDACTED]` before a call is logged, and removed from the error text of that
call. The files are readable only by you. A script an agent writes is kept as
written, so a password written into the script itself is kept with it.

Logs written by 8.6.2 and older are not rewritten and can hold typed values.
To remove them, press **Clear** in the popup's Logs tab and delete the older
files in `~/.autodom/audit/`.

## Incognito windows

The browser keeps AutoDOM out of incognito (Firefox: private) windows until you allow it
([INSTALL.md](INSTALL.md#incognito-and-private-windows)). **From then on agents can see title and address of all
your private tabs in lists of tabs and windows,** marked `incognito: true`, and that goes to your AI tool and its
provider. They cannot act on such a tab unless they take it with `pin_tab`, as with your other tabs. If you do not
want that, leave the permission off.

AutoDOM itself writes nothing about them, neither to a file nor to the extension's storage. It writes only what it
knows to be about normal windows. Where that is not known (a call without an answer or without its session id, a
server that has just started), the audit log gets the time, the tool, its tier and the decision, and the log of
failed calls the time and the tool. A call without its session id is only in the latter, with the error's code:

- **Sessions that work in incognito:** the extension's storage holds the session's id and the word "incognito".
  The audit log and the log of failed calls hold the time, the tool and that word. There are no step snapshots,
  run records, site notes, workflows, schedules, shortcuts or saved scripts, and the task's name is not stored. A
  question for your approval is kept in memory only, and the system's notification does not name the site; the
  side panel does, so that you see what you approve. A HAR, trace, PDF or export is written only to a file that
  was named in the call.
- **Normal sessions that were shown your private tabs:** a call that names one by its whole address, title, file
  name or tab number is logged as "incognito" only, and is not kept anywhere else. Of a `run_code` script that read such a
  list nothing is kept, whatever it made of it. **Not recognised:** a part of an address, a title of fewer than four
  characters, or a description in other words, if the agent uses that in a later call. After a restart of
  AutoDOM it is not known any more what such a session was shown: then nothing of it is kept.
- **Scripts:** the record of a `run_code` script that says `incognito: true` is written only after its end, and only
  if it stayed in normal windows. **Not recognised:** a script that puts this together itself, or takes the value
  from its `input`. Then its record, with the script's text, is in a file until the browser's first answer, and
  stays there if the server stops before that.
- **Scheduled runs** that worked in an incognito tab store and show only whether they passed. The saved script or
  prompt itself is kept as it was written, also if it names a page for an incognito window.
- **The logs of whole messages** (`wire.log`) end with the first call or reply that has to do with an incognito
  window. What was sent before that is in them.
- **AutoDOM's chat** keeps no conversation that you have in an incognito window or in which such a tab was listed.
- Your AI tool keeps its own history. AutoDOM has no say in that.

All incognito windows share one set of cookies, so incognito sessions share logins with each other. AutoDOM never
copies cookies between normal and incognito windows, and its raw fetches send none for an incognito tab.

The manifest says `"incognito": "spanning"`: one copy of the extension serves both kinds of window, over one link
to the server. With "split" a second copy would run and take the link away from the first. Firefox has only
"spanning".

## API key storage

When the user configures a direct AI provider (OpenAI / Anthropic /
Ollama) in the extension popup, the API key is stored in
`chrome.storage.session`, which is in memory only: the key is
never written to disk and is gone when the browser closes.

A key that an old version left in `chrome.storage.local` is moved to
`chrome.storage.session` when the extension starts.

The non-secret provider settings (provider type, model name, base URL)
stay in `chrome.storage.local`; after a
browser restart only the key has to be entered again.

## Browser-extension permissions

The Chromium manifest asks for these permissions:

| Permission        | Why it's needed |
|-------------------|-----------------|
| `activeTab`       | The tab in front, after you clicked AutoDOM's icon or used its shortcut. Chromium wants that before a tab is recorded. |
| `alarms`          | Scheduled workflows, update checks and the reconnect to the server. |
| `scripting`       | `chrome.scripting.executeScript` is used by tools (`evaluate_script`, `query_elements`, …) and to show the "Automation running" label during a chat run. |
| `tabs`            | Tab management tools (`list_tabs`, `switch_tab`, `close_tab`, etc.). |
| `tabGroups`       | Keeps the tabs AutoDOM opens in a group of their own. |
| `storage`         | Your settings; saved workflows with the text that their steps type (fields recognised as secret are left empty when AutoDOM records a workflow and in the normal way of saving one, but not with `workflow_save {parameterize: false}`); the history of runs; schedules and shortcuts; your approval rules; and the running agent sessions: their ids, task names and tab ids, and of each page only the site. |
| `debugger`        | Real mouse input, dialogs, network and console capture, emulation, PDF, traces, and pictures of tabs in the background. |
| `cookies`         | `get_cookies` / `set_cookie` tools. |
| `clipboardWrite`  | The copy buttons in the side panel. |
| `webNavigation`   | Finds the frames of a page, notices navigations, and tells which page opened a new tab. |
| `webRequest`      | Sees when the requests that an action started are done, so a tool can wait for them. It changes none. |
| `notifications`   | Says that an action waits for your approval, and how a scheduled run ended. |
| `sidePanel`       | The side panel with the chat, approvals and settings. |
| `downloads`       | Lists and waits for downloads (`list_downloads`, `wait_for_download`), and saves recordings and exports. |
| `offscreen`       | A hidden page that keeps the service worker alive during sessions and records a tab as video. |
| `nativeMessaging` | Required. Starts and repairs the local bridge through the `com.autodom.bridge` helper. |
| `tabCapture` (optional) | Records a tab as video. Chrome asks you when it is first used. |
| `host_permissions: ["<all_urls>"]` | Tools must operate on any page the user opens. |

### In Firefox

The Firefox add-on asks for the same permissions, except `debugger`, `sidePanel`, `offscreen` and
`tabCapture`, which Firefox does not have. Its `webRequest` also feeds the network tools and HAR
recordings. It has two permissions of its own:

| Permission                 | Why it's needed |
|----------------------------|-----------------|
| `webRequestBlocking`       | Holds a page's `alert`, `confirm` or `prompt` until it is answered. Stops, delays or changes requests of one tab for `network_rules` and `emulate` (user agent, offline, latency). |
| `webRequestFilterResponse` | Copies response bodies for a HAR recording. Holds back the text of a new page for a moment in a tab that is captured, mocked or emulated, until AutoDOM's script is in it. Slows down downloads for an emulated speed. The page gets every byte unchanged. |

- **You can take the access to websites away** at any time, in `about:addons`. AutoDOM asks Firefox
  before each tool that needs a page, so this counts from the next call on
  ([INSTALL.md](INSTALL.md#access-to-websites)).
- **Tab recording needs no permission of its own.** The add-on takes pictures of the tab with its access
  to websites, and records no sound. The toolbar icon and the page show **REC** meanwhile.
- **What AutoDOM puts into pages.** While it is linked, each page starts with a small script that can
  hold its dialogs. In a tab that is not AutoDOM's, the page gets the browser's own functions back a moment
  later. Scripts that see the console, answer mocks or give emulated values are only in the tab that a
  tool asked for, until that ends. During a drag, the page can also capture AutoDOM's pointer. No page's security policy is changed.
- **Declared data.** When you install the add-on, Firefox shows which data it handles: website content,
  website activity, browsing activity and authentication information (cookies). That is what the
  tools send to the bridge on your computer and to the AI provider you choose. Nothing goes to AutoDOM's
  authors.
- **Uploads.** An add-on cannot open a file by its path, so the bridge reads the files of an
  `upload_file` call, after you approved it, and sends their contents to the add-on: at most 20 MB per
  call, once.

## Tools that execute arbitrary JavaScript

Some tools run JavaScript that the agent writes:

- `execute_code`
- `evaluate_script`
- `execute_async_script`
- `browser_evaluate`
- `page.eval` in a `run_code` script

The code runs in the page, with everything the page may do. These tools are
in the **destructive** level on both sides, so an approval for changes on a site does not
cover them. To switch them off entirely, remove them from
`TOOL_HANDLERS` in `extension/background/service-worker.js`.

## Plans in the chat

When the chat agent presents a plan, it goes on only if you approve it. If the
panel cannot be reached, the plan cannot be shown, or nobody answers within two
minutes, the run stops. Scheduled prompts are not offered plans.

## What a page says is data

A web page can write orders to the agent that reads it. No wording makes a model immune to that, so
the limits above and your approvals are the boundary. On top of them:

- **MCP clients** are told in the server's instructions that text, titles, HTML, console and network output
  of a page are data. A result that carries page text says so again, in one more field or a last line.
- **The chat** wraps page text in `UNTRUSTED_PAGE_DATA` blocks with a random mark, and its system prompt
  says that they are observations.
- **An AI command-line tool that answers the chat** gets AutoDOM's browser tools or none. Copilot, Claude
  and Codex run without their own shell, file and web tools (Codex can still look at image files); Gemini
  asks before it changes or runs anything, and nobody answers there, but it can read files. What you put
  into "extra arguments" yourself wins.
- **Notes about a site** from earlier sessions are shown as hints, not as orders.

## Which addresses tools open

`navigate`, new tabs, raw fetches, recordings and workflow steps take `http://` and `https://`
addresses and `about:blank`. Scripts, pages made up in the address and pages of the browser are refused.
A local file opens only when you switched on "Allow access to file URLs" for AutoDOM on
`chrome://extensions`, and never a hidden file or one that looks like a key or a login. In Firefox no
local file opens: add-ons cannot do that.

## What an AI provider receives

The chat sends your question, the conversation and the page it works on to the provider that you set
up. After a navigation it sends title and address of the current tab, without query string, and nothing
about your other tabs unless the model asks for the list.

Your key and that text travel over `https://`. Plain `http://` is accepted for this machine, and for
Ollama, which takes no key, also for a private network. Account-like identifiers (`IC...`, `CB...`) are
taken out before a prompt is sent.

A command-line tool gets the question on stdin. It is not on the command line, which every user of the
machine can read.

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
- **How long.** Frames are deleted when the session ends (`finish_session`, or the
  client gone for 2 minutes), when the bridge exits, after 15 minutes without a new frame, when
  `step_trail {action: "clear"}` runs, and by **Clear** in *Storage & cache*.
  Leftovers of a crashed process are removed when the next bridge starts.
- **Control.** *Step snapshots* in the popup's Features tab: `AutoDOM tabs`
  (the default: only tabs AutoDOM opened), `All tabs`, or `Off`. Capture keeps
  the tab's debugger attached, which makes Chrome show its "started debugging"
  bar; cancelling the bar stops capture on that tab. Firefox has no debugger for add-ons and no such
  bar; there *Off* is the way to stop it.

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
  prepares `~/AutoDOM` and renews the native helper (`com.autodom.bridge`, below) in the browsers
  that have it already. It registers it in no other browser. AutoDOM's step makes no network request, prints nothing, and always exits 0.
- **When it does nothing.** Under `sudo` or as root (a root-owned `~/AutoDOM` and a helper
  registered for root would help nobody), for a local (non-global) install, and when
  `AUTODOM_SKIP_POSTINSTALL` is set. `autodom setup` does the same work on request and reports
  problems.
- **What `autodom setup` writes.** Only what you tick, after it has shown every file and registry key and you have said
  yes (or with `--yes`):
  - the helper's manifest in each chosen browser's folder (Windows: a registry key of yours), and the file that starts the
    helper;
  - one entry in the settings file of each chosen AI tool. Everything else in the file stays; a backup with the same
    access rights is kept beside it as `<file>.autodom-backup-<time>`. It can hold the same secrets as the file:
    delete it when you no longer need it;
  - the skill file in the chosen folders;
  - `setup.json` in AutoDOM's data folder (`~/.autodom`): which files and entries it wrote, whether each
    was there before, where the backup is, and a hash of each entry, but no contents. Only you can read it. `autodom
    uninstall` takes out only what setup added itself and what is still unchanged; an entry that you had before stays.

  It never prints the contents of a settings file: one that it cannot read is named with the line only, somebody
  else's entry without its command, and the arguments of an old AutoDOM entry by the names of the options, without values. An entry in a form that it does
  not know, such as a shell command, is never shown. Its only requests to another server are for the signed Firefox add-on, on GitHub, when you choose
  Firefox. It needs no administrator rights; only `setup.sh --company-policy` (`setup.ps1 -CompanyPolicy`) does, for the
  browser policy.
- **What setup does for Firefox.**
  - It reads `application.ini` of each Firefox program, which says the edition and version.
  - **Signed** (not tested with a real signed file yet): it downloads the file to a temporary folder and uses it only when
    the checksum, AutoDOM's ID and the version fit and the files of a signature are inside. Setup does not say whether that
    signature is good: Firefox checks it, and also asks you. The
    file is deleted afterwards. The checksum comes from the same place as the file, so it shows only that it arrived whole;
    what protects you here is Mozilla's signature.
  - **dev-persistent:** it makes `~/.autodom/firefox-dev` (only you can read it) with a Firefox profile in which unsigned add-ons are
    allowed. It never does that in Firefox Release, Beta or an edition it does not know, and never in another profile. It
    writes to no other profile and not to Firefox's list of them, and not through a link.
  - **status** reads, when an installed add-on is linked, Firefox's `profiles.ini`, of which it uses only where the profiles are
    (`Path`, `IsRelative`), and `extensions.json` in each of them, also outside the usual folder. Of that it uses only the
    entry of AutoDOM's own add-on: whether it is installed and on, its version, and `signedState`. Nothing about your other
    add-ons or profiles is shown, logged or kept. It says "signed" only when exactly one of these profiles has the version that is linked.
- **Who owns the native helper.** The helper is registered per user (no admin) and its manifest
  allows only AutoDOM's extension ID, in Firefox that of its add-on. `autodom setup` and
  `setup.sh` register it for the server folder they run from, in the browsers you choose, and `npm install` renews it where it
  is registered, even if another checkout had it.
  An ordinary start (`autodom` run by your IDE) never takes it from a checkout that still
  exists; it repairs the registration only when the registered `native-host.js` is gone. In a
  helper's manifest for Firefox that names an earlier add-on ID, the server of the same folder puts the current one.
- **What the updater touches.** It keeps `~/AutoDOM` current from the share bundle described in
  [UPDATES.md](UPDATES.md). An extension loaded from any other folder is never replaced by it.

## Updates

AutoDOM's own updater, which keeps `~/AutoDOM`, unpacked copies and clones current, takes an update only
when the maintainer signed it. The key is not on GitHub: it lies,
encrypted, on the maintainer's computer. The signature covers the version, the checksums of the archives
and the exact commit, and is checked against the public keys in the install's own `server/update-keys.json`
before anything is downloaded. Before signing, the maintainer's tool compares the published archives file
by file with the source.

So neither a changed download nor somebody who controls the repository can send code to an install through
this updater. Three other ways do not use this key:

- **npm** delivers the first install and `npm update -g`. The release workflow publishes that package, with
  npm's trusted publishing instead of a stored token.
- **A managed Chrome install** is updated by Chrome, which checks the CRX signature. That key is in GitHub's
  secrets, in a job that installs nothing and runs only the repository's own packer.
- **The Firefox add-on** is updated by Firefox, from `firefox-updates.json` on GitHub Pages. Firefox takes only what Mozilla
  signed for AutoDOM's ID. Whoever holds the Mozilla account's keys can have a version signed. If the keys are in GitHub's
  secrets, they are in a job that starts only by hand, can only read, and runs the repository's own script and
  Mozilla's `web-ext` with the packages it needs, each pinned by checksum. Before a signed file is published, its signature is
  verified up to Mozilla's root certificate, and every file compared with the build.

## Reporting a vulnerability

Please open a private security advisory on the GitHub repository, or
email the maintainers — do **not** file a public issue.
