# Changelog

All notable changes to AutoDOM are documented in this file.

---

## 10.2.0

For Firefox: setup now knows which Firefox you have and offers what works there. For Chromium browsers nothing changes.

- **Three ways into Firefox,** chosen in `autodom setup` or with `--firefox-mode`:
  - `signed`: the add-on with Mozilla's signature, for good, in every Firefox. **There is no signed file yet.** Setup looks
    for one each time, and installs it without any keys once it is there.
  - `dev-persistent`, from a clone: the unsigned add-on for good, in a Firefox profile of its own. Only for Firefox ESR,
    Developer Edition and Nightly; Release and Beta refuse unsigned add-ons, so setup does not offer it there. Your own
    profiles are not touched.
  - `dev`, from a clone: a temporary add-on, which is gone when Firefox restarts.
- **New: `autodom firefox`** opens the Firefox that `dev-persistent` made.
- **`autodom status` says which way is in use:** temporary, unsigned in the dev profile, or signed, or that it is not
  known. It says "signed" only when exactly one profile that Firefox lists has the linked version.
- **`autodom uninstall`** also deletes the profile that `dev-persistent` made, and says so first.
- **Setup no longer asks Mozilla's page for the add-on.** It looks at AutoDOM's own list on GitHub, which Firefox reads for
  updates too.
- **For the maintainer:** `scripts/sign-firefox.mjs` has Mozilla sign a released version for our own distribution, with
  `web-ext`, and `scripts/check-signed-firefox.mjs` verifies the signature up to Mozilla's root certificate. It replaces the
  submission to the page at Mozilla.

**Not tested:** the signed way, until a real file was signed and installed; Firefox Developer Edition, Nightly and Beta; and
Firefox on Windows and Linux.

---

## 10.1.1

- **`autodom status` no longer warns about skill files that are not missing.** In a project folder it said "this project: no
  skill file" when the file was set up for all projects.

---

## 10.1.0

One setup for everything: `autodom setup` now asks which browsers, AI tools and skill files to set up, and does only that.
**If AutoDOM works for you, nothing has to be done.**

- **`autodom setup` asks with boxes to tick.** What is on your computer is ticked already. It shows every file that will
  change, asks once more, guides you through adding the extension in each browser, and checks every part at the end.
  Run it again to add a browser or a tool.
- **It sets up nine AI tools:** Claude Code, Claude Desktop, Codex, Cursor, VS Code, JetBrains AI Assistant, Copilot in
  JetBrains, Gemini CLI and Windsurf. Other servers and settings in their files stay as they are, a backup is kept, and a
  file that cannot be read is left alone and named. An entry that starts AutoDOM through a shell is
  named, not changed. It follows `CODEX_HOME`, `CLAUDE_CONFIG_DIR` and `GEMINI_CLI_HOME`.
- **New: `autodom status`** (or `autodom doctor`) shows what is set up and what is broken, with the fix. A browser that is closed, or
  one that is not on the computer, is no fault while another one is linked.
- **New: `autodom uninstall`** takes out what setup added, and only that. An entry that you had before stays.
- **For scripts:** `autodom setup --browsers chrome,firefox --clients cursor --yes`, and `--dry-run` to only look.
- **Firefox:** setup takes it together with other browsers, and Firefox need not have been started before. With the new
  add-on, status says whether it is installed for good or only until a restart, and whether it may use websites.

**What changes for you if you use one of these:**

- **`npm install -g` no longer registers the native helper in every browser it finds.** Setup does that for the browsers
  you tick. Browsers that have it keep it, and updates renew it there.
- **Without a terminal, `autodom setup` needs `--yes` and a list,** or it ends with exit code 3. `--browser <id>` works as
  before. Unknown options and values are errors now; before they were ignored.
- **A word that is no command,** such as `autodom stauts`, prints the help. Before, it started the server and waited.
- **`setup.sh` and `setup.ps1`** (clones and share bundles) ask the same questions. They no longer write into every AI
  tool they find, and they ask for the administrator's password only with `--company-policy` (`-CompanyPolicy`), which
  installs the extension by browser policy. `--no-auto-update` and `--enable-auto-update` do nothing now. They no longer
  stop old servers; the popup's Bridge check does.
- **VS Code:** the scripts wrote its entry into a file that VS Code does not read in most cases. Setup uses the one of the
  user profile.
- **JetBrains:** other settings in the two files that the scripts replaced are kept now.

**Not tested:** setup on Windows and Linux, `setup.ps1`, browsers other than Chrome and Firefox, and whether each AI tool
accepts its file.

---

## 10.0.1

The Firefox add-on becomes an update of [AutoDOM's page at Mozilla](https://addons.mozilla.org/firefox/addon/autodom/).
For Chromium browsers nothing changes in the extension, and no step is needed.

- **Parts of chats were in logs on your computer, against what SECURITY.md said.** This is about chats that go through the
  AutoDOM server: those with an AI program, such as Claude or Copilot, or with an IDE's agent. Chats that use a provider
  directly never pass there.
  - The server's log had the first 100 characters of answers, and of questions that waited for an IDE's agent, also for
    private windows. Now it has their length. Errors, websites that tried the port, and the address of an Ollama server
    are no longer quoted there either.
  - The log of calls had up to eight words of a question about a page. They are masked now.
  - What is there already stays until you delete it: `autodom-bridge-only-<port>.log` (usually port 9876) in your temporary
    folder (`$TMPDIR` on macOS, `/tmp` on Linux, `%TEMP%` on Windows), and the files in `.autodom/audit` in your home
    folder, which AutoDOM removes after 90 days. Close your AI tools and your browser first. An AI tool that started the
    server itself can have lines of the first kind in its own log.
- **Firefox: install AutoDOM from Mozilla's page,** once it shows version 10.0.1 or newer. Mozilla checks and signs it first, and
  may review it by hand. The 2.1.0 that was there does not work with AutoDOM 9.0.0 and newer.
- **The add-on has the ID of the listing,** and Firefox updates it from there. The server corrects a helper that 10.0.0
  registered when it starts; `autodom setup` is not needed for that.
- **If you have 2.1.0 in Firefox:** Firefox asks you to accept new permissions. Your settings stay; the key of an AI
  provider has to be entered again. Run `autodom setup --browser firefox` once, for the helper.
- **`autodom setup` for Firefox** looks which version is on the page. It names the link only when that version works, and
  otherwise says which one is there.
- The texts of the page, with a privacy policy, are in [docs/FIREFOX-LISTING.md](docs/FIREFOX-LISTING.md).
- For the maintainer: a run of the release workflow with `sign_firefox` submits a released version to the page and ends
  there ([docs/RELEASE-SIGNING.md](docs/RELEASE-SIGNING.md#5-the-firefox-add-on)).

---

## 10.0.0

Every conversation now works in tabs of its own, AutoDOM runs in Firefox, and it can work in incognito and private
windows. On the way many faults were fixed that Chromium users had too. The update itself needs no step in most
setups, but three things change for agents, one for incognito windows that were allowed before, and one for scripts that
read AutoDOM's logs.

**What breaks:**

- **Agents have to pass a session id.** The first browser call starts a session and its reply gives an id; a
  later call without the id is refused with `SESSION_REQUIRED`. Agents that read the server's instructions do
  this by themselves. **Your own scripts and clients** that call tools over MCP or the REST port have to pass
  `session`, or set `AUTODOM_SESSIONS=single`, which brings back one shared session per server process.
- **Agents no longer get at your tabs and popups as before.** Only `pin_tab` takes a tab you have open;
  `switch_tab` does not. `close_popup` refuses popups you opened, and `close_tab {force:true}` no longer closes
  a tab you lent.
- **Some calls that said "success" are errors now,** because nothing had happened: checkboxes, radios and
  options that `fill_form` could not set, selectors that are not valid, a batch with a failed step, and a
  workflow whose "check" step did not hold.
- **If you had already allowed AutoDOM in incognito:** nothing from there is saved any more, so saving workflows,
  schedules, shortcuts and scripts, and recordings without a file name are refused there; a session there ends
  when the extension restarts; raw fetches go without your login; and work that starts while you are in an
  incognito window goes on in it.
- **The logs and the records of `run_code` runs have less in a few cases.** If the first call of a session is
  refused or gets no answer, the audit log has its time, tool, tier and decision only, and the log of failed calls
  its time and tool. A call without its session id is only in the second one, with its tool and the error's code.
  A script that never calls the browser leaves no record if its session does not either.
  What was done in incognito is not in them.

**How to update:**

1. Update as usual. If "Update" fails with `spawn npm ENOENT`, your version is older than 9.0.1: follow the
   steps under [9.0.1](#901).
2. Restart your AI tools. From a version before 9.0.0 this is required; from 9.0.0 on it gives each
   conversation that was open its own tabs.
3. If a client of yours cannot pass a session id, set `AUTODOM_SESSIONS=single` in the `env` block of its MCP
   entry.

### Firefox

- **AutoDOM runs in Firefox 153 and newer,** with the same tools, names and answers. **No signed add-on is
  published yet,** so for now it can only be loaded for one session from a clone
  ([INSTALL.md](INSTALL.md#firefox)).
- **What Firefox does not allow says so:** `<tool or option> is not possible in Firefox: <reason>`. All limits
  are in [INSTALL.md](INSTALL.md#limits-in-firefox).
- **The chat and your approvals are in Firefox's sidebar:** AutoDOM's icon in the toolbar or Alt+Shift+K;
  Alt+Shift+L goes to the prompt.
- **You can take away the access to websites.** AutoDOM then says what is missing, and the sidebar has a button
  to allow it again.
- **`autodom setup` knows Firefox** and registers the native helper for it.
- Tested with Firefox 153 ESR (153.9) and 162 on macOS. Not tested: Windows, Linux, and an update from one
  signed version to the next. In Firefox 153 itself a `no-cors` request for text or JSON to another website over
  plain `http://` never ends.

### Dialogs

- **`handle_dialog` works again.** In Chromium 159 it hung on every `alert`, `confirm` and `prompt`.
- **It answers only a dialog that the agent was told about.** If another one has opened in its place, nothing is
  answered and the error names the new one.
- **A dialog that opens while a page loads can be answered.** AutoDOM watches its own tab from `navigate` on, so
  Chrome's "started debugging" bar can show up a moment earlier than before.
- **`navigate` answers at once when a page asks before it is left,** instead of waiting for its full time.
- **No dialog goes unmentioned:** a reply, a script or a batch that leaves one out gets a note.
- Accepting a `prompt` without a text gives the page's default text, as the OK button does.
- When two frames ask at the same time, every tool says at once that only you can answer. Before, they hung.
- `har_stop` gives you the recording while a dialog is open. Before, it was lost.

### Tabs, windows and popups

- **`close_popup` closes AutoDOM's own popups only.** Until now it closed any popup window, also one
  you had opened. Yours are refused now, and the error says how to let AutoDOM work in one. One you
  lent, or may have opened yourself, is given back to you and stays open. With tab isolation off,
  `close_tab`, `browser_tabs` and `browser_close` follow the same rule for the tab of a popup. There
  AutoDOM's own means: a popup that its action opened, or one it was told to work in (`pin_tab`,
  `switch_tab`). Being in front is not enough, and one you open with a click or key while AutoDOM works
  on the same page is yours.
- **Back and forward work,** also to pages that no person has clicked in, and say when there is nothing to go
  back to or when it is not known whether it worked.
- **A window that the browser blocked is reported,** with its address and what to do. Before, the click counted
  as a plain success.
- **Popups stay popups.** `list_popups`, `wait_for_popup` and `switch_to_popup` work with the ones that AutoDOM's
  page opens. Another page's popup is no answer to `wait_for_popup`; a `hint` names it.
- **A tab that AutoDOM's page opens in the background is recognised,** and `wait_for_new_tab` finds it. One that opens while you look at the page
  is never moved or closed, and is yours at once when you clicked for it; `finish_session` names the others in `leftOpen`.
- A new tab group stays in the window of its tab, and tabs opened at the same moment share one group.
- A session no longer loses its first tab when another tab closes at that moment.
- `get_pinned_tab` gives the address that the tab has now.
- A hidden tab has its real size back as soon as it is reset. A size you asked the chat for stays until you
  reset it, also when the server is gone.

### Incognito and private windows

- **Agents can work in incognito and private windows,** in Chromium browsers and Firefox, once you allow it for
  AutoDOM ([how](INSTALL.md#incognito-and-private-windows)). Say "in incognito", or let the agent choose it for a
  task that needs a logged-out state; the reply gives the reason. AutoDOM's own chat can do it too: "open
  example.com in incognito".
- **New parameters** `incognito` and `incognitoReason` on `navigate`, `open_new_tab`, `browser_navigate` and
  `browser_tabs`.
- **If nobody says which window, it is the kind you used last when the work starts.** If that was an incognito one
  and AutoDOM is allowed there, the work goes on in incognito, and the reply says so. Scheduled runs never do that.
- **Tools on an incognito tab use its own cookies and never your normal login.**
- **Nothing about incognito tabs is saved,** neither in files nor in the extension's storage
  ([details](SECURITY.md#incognito-windows)).
- **With access allowed, agents see title and address of your private tabs** when they list tabs. Each entry says
  whether it is `incognito`. AutoDOM does not write them down.

### Clicking, typing and forms

- **`fill_form` ticks checkboxes and chooses radios,** in the page, in frames and in shadow roots. Before, it said
  success and changed nothing. A box that the page puts back, a list without that option, a disabled field and a
  date or number that the browser would change are errors now.
- **`fill_form` and `iframe_interact` fill editable content** in frames and shadow roots, and never type "null".
- **`drag_and_drop` says `effect: true` only when AutoDOM saw something happen.** That a page allows a drop is no
  longer enough, and `requireEffect` asks for more too; the hint then says to check the page. When the debugger could not attach, or in a
  frame of another site, it sent the wrong events for title bars and sliders and still reported an effect. It
  now sends mouse events there, which also move sliders that capture the pointer, and the hint says why a page
  did not follow. A native slider that moved counts. A call that is cancelled in the middle sends no drop.
- **`click_at_coordinates` and `hover` no longer wait for seconds** in a background tab or a minimised window.
- A selector that is not valid is an error at once, instead of an empty answer or a wait until the time is up.
- `canvas_interact`, `set_storage {clear: true}` and `set_attribute` work with their optional arguments left out.

### Network, captures and PDF

- **`wait_for_network_idle` waits for requests that are still running.** It can take longer than before. When the
  time is up it names what is running, and it does not wait for streams and long polling.
- **Large PDFs are written to a file,** by default in `Downloads/autodom-pdf`, and `print_to_pdf` takes a
  `filePath`. Before, the reply was cut and the PDF was useless.
- Stopping a console, network or HAR capture leaves emulation, network rules and a trace of that tab alone.
- A capture on a page that a dialog blocks ends in a clear error instead of hanging.
- When adding a network rule fails, no rule is left behind. `network_rules list` masks secrets in the last
  address.

### Workflows, batches and recordings

- **`run_cancel` stops a routine in the middle of a step,** and nothing happens later.
- **A step never acts on a tab you have just taken over,** nor on an element that is gone, and is not done twice.
- **A "check" step fails when the page puts the box back.** Such a run passed before.
- A batch with a failed step no longer counts as a success.
- The first tab recording in a browser that has just started works.

### Conversations and tabs

- **After updating from a version before 9.0.0, restart all your AI tools.** A server that was
  already running keeps its old code, and no longer gets to the browser. Its error may tell the agent
  to run `node server/index.js --stop`: do not. That stops the new server, which works; restart the
  tool that shows the error instead. A new server that finds an old one on its port now asks it
  to leave and takes over as soon as no other AI tool uses it.
- **Every conversation has its own tabs.** Several conversations, also those of one app that
  starts a single AutoDOM server for all of them, can use the browser at the same time without
  seeing or touching each other's tabs. The first browser call starts a session, its reply gives
  an id, and later calls pass it. New optional parameters on every tool except `code_api` and
  `recall`: `session`, and `task`, which starts a session and names its tab group.
- **Changed: a later call without the id is refused** (`SESSION_REQUIRED`), for every client.
  `AUTODOM_SESSIONS=single` brings back one shared session per server process.
- **Conversations that are open while the update lands go on as before**, with one shared session for
  each AI app. Restart the app to give each of its conversations tabs of its own.
- **Changed: only `pin_tab` takes a tab you have open.** `switch_tab` no longer does.
- **A script stops when its tab is no longer what it was:** closed (`TAB_CLOSED`), taken by you
  (`TAB_MOVED`) or on a page something else opened (`TAB_NAVIGATED`). Batches and workflows too.
  A tab another session holds, or one of yours, answers `TAB_IN_USE`.
- **After a crash of the server, `run_code {resume}` never does an approved action a second time.** It says that
  the last call may or may not have been done. Before, it asked once more, and in a few cases did not even ask.
  The same holds for a call that another part of the script made at that moment. If a script's record cannot be
  written, for example on a full disk, an approved action is not done either.
- **When the extension restarts while a call runs,** the call is answered as soon as its session is known to be
  over, with the reason. Before, it ran into its time limit.
- **A page you opened is never closed or left by an agent.** Open one in a tab the agent created
  and the tab is yours: it leaves the group and stays open. **Changed:** `close_tab {force:true}` no
  longer closes a tab you lent with `pin_tab`; it goes back to you.
- **A tab belongs to the session whose page opened it**, also when another tab was in front. Chrome
  names the tab in front as the opener; what your own pages open is no longer taken for AutoDOM's.
- **Sessions last longer and survive restarts.** An idle session ends after 30 minutes (was 5), one
  whose client is gone after 2 minutes (was at once). An extension or server restart restores them.
  A tab you are looking at stays open when a session times out, and so does a page that asks
  "Leave this page?" when the session finishes.
- **Kept per session:** held actions, diagnostics, recordings, drafts, runs, downloads, step
  snapshots and dialogs.
- Isolation also works in a browser without tab groups.
- **`handle_dialog` answers after a pause.** When the extension had restarted while a dialog was open,
  it waited for that dialog instead. A dialog that opens just then is now named, no longer called one
  that only you can answer.
- **Approvals belong to one conversation.** The question names the page of the conversation that
  asks, not the one you look at, and shows what the agent calls its task as the agent's own words.
  No conversation can see, answer or cancel another's, and at most 10 of one wait at a time.

### Setup and panel

- **Fixed: AutoDOM stopped working in open apps after a Node update.** Homebrew deletes the old Node when it
  installs a new one. An AutoDOM server that was running on it could no longer move to a new AutoDOM version, so
  its tools failed until you restarted the app. It now takes the Node that is installed.
- **`autodom setup --extension-id <id>` and `--browser-dir <folder>`** are for builds with an ID of their own and
  for browsers that setup does not know. Both stay in force for later runs.
- When setup finds Firefox next to a Chromium browser, it asks which one you mean.
- An older extension no longer reloads again and again once a hundred of them were told to reload.
- The send arrow and the logo in the chat are visible in light mode.

### Documentation

- The README is shorter. The tools, sessions, all variables, and development have pages of their own in
  [docs](docs/TOOLS.md).

## 9.0.1

A maintenance release: the updater works again, network recordings (HAR files) mask more secrets, and newer
dependencies. Most setups update without any step. If you read HAR files by script, expect `REDACTED` in more
places.

**If "Update" fails with `spawn npm ENOENT`,** your version cannot install this release by itself. Do it once by
hand; your settings stay:

1. For the npm install, run this in a terminal:

   ```bash
   npm install -g @aswincodes/autodom@latest && mv ~/AutoDOM ~/AutoDOM-old && autodom --stop
   ```

   On Windows, close the browser and the apps that use AutoDOM, then do the three steps one at a time and rename
   the `AutoDOM` folder in your user folder by hand. For a clone or a share bundle, run `bash update.sh` in its
   folder instead.
2. Press Reload on AutoDOM on the browser's extensions page. Delete `AutoDOM-old` when everything works.

- **HAR recordings mask more.** Values with a secret name (`password`, `token`, `otp`, ...) in JSON,
  form and multipart bodies are now masked whatever type the page or the server gave the body, also
  when the JSON is cut off, sits in a string or a form field, or holds a list or an object under a name
  that is clearly a secret. JSON that is broken and names a secret is not saved, and a comment says so.
  Secret parameters are masked in the title of a page, in headers that hold an address (`Referer`,
  `Location`, ...), in the addresses of steps and user actions, in an address inside another one, and in
  a hash route; the last two also in the addresses in `get_network_requests` and in the source addresses
  in `get_console_logs` (the text of a console message is not masked). A step no longer
  holds the text that was typed. Not masked: secrets in GraphQL text, XML, HTML and scripts, and
  names that do not say so. The README lists both. Recordings made with earlier versions may hold
  such values: look through them before you share them.
- **More names count as secret, a few harmless ones no longer do.** In HAR recordings and in addresses a
  name is now judged by its words: `authToken`, `csrf_token`, `clientSecret`, `cardNumber`, `cvv` and others
  are masked too, `passengers` or `compass` no longer are.
- **Fixed: "Update" failed with `spawn npm ENOENT`.** A bridge that the browser started could not find npm, so
  an update that changes the server's packages, as 9.0.0 does, stopped before anything was replaced. The
  updater now looks where your terminal does. The message no longer names `update.sh` when your install has none.
- **Dependencies:** `ws` 8.23.1 to 8.23.4, which fixes four denial-of-service flaws. The MCP SDK
  (`@modelcontextprotocol/client` and `/server` 2.3.1 to 2.6.0, `/node` 2.1.1 to 2.1.3) and
  `@hono/node-server` 1.19.20 to 2.1.13, whose affected part AutoDOM never used. `npm audit` reports nothing.
  The tool list and the tools' answers are the same. A malformed request such as `resources/read` without a
  `uri` is now answered with error code `-32602` instead of `-32603`.

## 9.0.0

A security release. Most setups update without any step. **Check these before you update:**

- **The native helper is required now.** If the side panel says "Set up AutoDOM", run `autodom setup`.
- **WSL and containers:** a server there can no longer drive a browser outside of it.
- **Your own scripts:** the token goes in an `Authorization: Bearer <token>` header, no longer in the URL, and
  the optional HTTP ports refuse every call until `AUTODOM_HTTP_TOKEN` is set.
- **Windows:** the new link between browser and server has not been tried there yet. If yours does not
  link after `autodom setup`, please open an issue.

- **The tab no longer shrinks.** After an action the page could stay painted at about a sixth of
  its size in the top left corner. The small picture AutoDOM takes after every action asked Chrome
  for a scaled capture, which repaints the live tab, and two captures that overlapped left it that
  way. Pictures are now taken at the tab's real size, one at a time, and shrunk afterwards. Since
  8.1.0.
- **A size you ask for ends with the session.** `set_viewport` and `emulate {viewport}` on a tab
  you already had open are undone by `finish_session`, `unpin_tab` and every other way a session
  ends. `set_viewport` never resizes the browser window any more, also with tab isolation off, and
  `emulate {viewport}` keeps the screen's own pixel density unless it is given one.
- **Right at any zoom.** Screenshots of a background tab, and full-page ones, were cut off when the
  browser zoom was not 100%, and clicks taken from them missed.
- **Quick actions on one spot are faster.** The next action no longer waits half a second for a
  cursor that did not move.
- When a session ends, AutoDOM's debugger leaves your tab too, so Chrome's "started debugging" bar
  goes away.
- **No server is left behind when your AI tool dies.** If the IDE or CLI that started an AutoDOM
  server crashed or was killed, the server stayed behind and used most of a CPU core: it tried to
  log to the closed error output of the dead program, then logged that failure, without end. It now
  exits within seconds and its tabs are released. The shared bridge still outlives the tool that
  started it.
- **A tool call after a pause no longer gets lost.** After five minutes without a call, the server
  lets go of the shared bridge. A call that arrived in that very moment got no answer and hung
  until it timed out. It now goes out on a new connection.

### Security
- **The optional HTTP ports need a token.** `--http-port` and `--mcp-http-port` refuse every call
  until `AUTODOM_HTTP_TOKEN` is set, and refuse web pages. **If you use either port**, set the
  variable to a long random value and send `Authorization: Bearer <value>`. `?token=` in the URL
  no longer works. The REST API now checks arguments and runs only listed tools.
- **Logs no longer hold what was typed.** Typed text, form, cookie and storage values, request
  bodies and secret URL parameters are masked in the audit log, the tool error log and `run_code`
  call records. The tool error log moved from `/tmp/autodom-tool-errors.log` to
  `~/.autodom/logs/tool-errors.log`, and log files are readable only by you. Older log lines are
  not rewritten; SECURITY.md says how to remove them.
- **Domain limits apply to every change.** `AUTODOM_ALLOWED_DOMAINS` and `AUTODOM_BLOCKED_DOMAINS`
  had no effect on `navigate` in the default setup, and none on clicks, typing or scripts. They now
  cover every tool that is not read-only, checked against the page the tab shows.
- **A plan runs only when you approve it.** The chat agent's plan used to count as approved when
  nobody answered or the panel could not be reached. Now the run stops.
- **Only you can approve a held action.** `confirm_action` used to run it as soon as the agent
  asked. Now it waits for you: MCP clients that can prompt ask inline, for the others AutoDOM's
  toolbar icon shows how many actions wait and its side panel has Approve and Reject.
- **An approval counts for the page it named.** If the tab shows another site by the time the action
  would run, or it would run in another tab, nothing happens and you are asked again.
- **Uploads always ask**, and name the file and the site. To allow them on a site for good, type
  `/rules add allow <site> any upload_file` in the side panel's chat; rules can name tools now.
- **Cookie values are hidden.** `get_cookies {values:true}` and `har_start {includeSensitive:true}`
  ask first. So do cookies and logged-in raw fetches of another site than the current page's, once
  per site and session; `credentials:"omit"` never asks. Block lists now cover those reads.
- **Files stay in your folders.** Uploads, workflow imports and exports use Desktop, Documents,
  Downloads and the like, the project folder, and what you add in `AUTODOM_FILE_DIRS`; never hidden
  files or keys. `workflow_export {path}` no longer replaces a file unless you pass `overwrite:true`.
- **Confirm mode holds more.** The server and the extension rated 47 tools differently; the stricter
  rating now applies on both sides. Newly held: opening, closing and switching tabs, cookie and
  storage changes, dialogs, uploads, emulation, viewport and recordings.
- **The chat is only in the side panel.** AutoDOM no longer puts a chat panel or prompt bar into web
  pages, where the page could read the conversation. **Ctrl/Cmd+Shift+L** now opens the side panel
  with the cursor in the prompt. Pages show only an "Automation running" label with Stop during a
  chat run. Chat history that older versions left in a page's session storage is removed.
- **Websites cannot frame or load AutoDOM's pages.** The extension offers no files to web pages any
  more, and its content security policy is stricter.
- **Messages are checked for who sent them.** Settings, tools and the chat can be used only from the
  side panel. AutoDOM's settings page opened as a tab of its own no longer works; open it from the
  side panel.
- **Passwords stay out of results.** What a password, card number or one-time code field holds is
  shown as `[hidden, N characters]` in every tool result. A script that read a password back from a
  page gets the hidden text too.
- **The browser and the server prove themselves to each other.** Any program could pose as the
  browser or as the server, and with two users on one machine a browser could link to the other
  user's server. Now the browser's native helper answers a one-time challenge, the server answers one
  too, and without that nothing passes between them. **The helper is therefore required:** if the
  side panel says "Set up AutoDOM", run `autodom setup`. A server inside WSL or a container can no longer
  drive a browser outside of it: run both on the same system.
- **Updates heal themselves.** An older extension reloads once to load the new files, and an older
  server is told to update. If yours does neither, reload the extension or run `autodom setup`.
- **The server's token expires** after 12 hours, and `autodom revoke` ends it at once and cuts off
  everything that is linked. Your browsers and AI tools link again by themselves.
- **No token in URLs.** A script of yours that connects to `ws://127.0.0.1:9876/?token=...` must send
  `Authorization: Bearer <token>` instead.
- **Updates are signed.** AutoDOM's updater takes an update only when the maintainer signed it with a key that
  is not on GitHub. A new release can therefore show up a little before your install takes it.
- **A chat answered by Copilot, Claude or Codex** gets AutoDOM's browser tools or none, no longer the tool's own
  shell, files and web access. To open those up again, use "extra arguments" in the provider settings.
- **Agents are told that what a page says is data,** in the server's instructions and after each result that
  carries page text.
- **Tools open websites only.** `navigate` and the like take `http://`, `https://` and `about:blank`. For
  local files, switch on "Allow access to file URLs" for AutoDOM on `chrome://extensions`.
- **The AI provider no longer hears of your other tabs,** and is reached over `https://`. Plain `http://` works for
  this machine, and for Ollama in your own network.
- **Prompts are not on the command line or in logs any more,** and every log file is readable by you only. The
  wire log (`AUTODOM_WIRE_LOG=1`) moved to `~/.autodom/logs/wire.log`.
- **A page cannot add entries to a session recording.**

## 8.6.2

- **Ulaa is named Ulaa.** The popup's list of linked browsers, and the `Linked:` line of
  `autodom setup`, now show Ulaa instead of "Chromium". Ulaa lists only "Chromium" in its brand
  list and has no brand in its user-agent, so when the brands say nothing the extension asks the
  native helper, which the browser launches, and the helper reads the name of the browser's
  application from its parent processes (macOS and Linux; Windows keeps "Chromium"). The
  answer is remembered. A browser that names itself, such as Brave or Edge, never asks.

## 8.6.1

- **Releases publish to npm by themselves.** Pushing a `vX.Y.Z` tag now also builds
  `@aswincodes/autodom` from a clean checkout of the tag and publishes it with npm trusted
  publishing (no token, no two-factor prompt). A version that is already on npm is skipped.
  8.6.1 is the first release published this way; `docs/NPM-PUBLISH.md` has the one-time setting
  on npmjs.com and the manual steps as a fallback. The extension and the server are unchanged
  from 8.6.0.

## 8.6.0

Moving clone users to the npm install. In short:

- **A Config tab for every tool.** Copyable snippets for Claude Code, Claude Desktop, Codex,
  Cursor, VS Code, JetBrains, Gemini CLI and Windsurf, plus the install line and the installed version.
- **A migration banner** for anyone still on a clone or share bundle, and notices for a copy
  updated by hand, an outdated launcher, and mismatched versions.
- **`autodom setup` does the move:** it offers to switch each old IDE entry to `autodom`
  (with a backup), asks the old bridge to step down once idle, and tells you to remove the
  old extension.

### Added
- **Moving from a clone to the npm install.** The popup shows a banner, **AutoDOM now
  installs with npm and updates itself.**, while the browser uses AutoDOM from a downloaded
  folder, and the **Config** tab has a **Move to the npm install** section and copyable
  snippets for Claude Code, Claude Desktop, Codex, Cursor, VS Code, JetBrains (Copilot and
  AI Assistant), Gemini CLI and Windsurf. In a terminal, `autodom setup` asks `[Y/n]` for
  each old IDE entry it finds and rewrites it to the command `autodom`, first keeping a
  backup named `<file>.autodom-backup-<YYYYMMDD-HHMMSS>`; an interrupted prompt (Ctrl-C or
  Ctrl-D) stops setup (exit 130) and changes nothing more, and without a terminal setup
  changes nothing and lists the entries. A file it cannot read or rewrite gets the same
  snippet the popup shows. An old bridge is asked to stop once nothing is using it (also on
  another port an old entry used; not when every old entry was declined); if it cannot be
  asked, setup says to restart your AI tools, then prints the command that stops it, and
  does not call the setup done while the browser links through it. Step 2 now says to remove
  the AutoDOM loaded from the old folder, then drag the highlighted `extension` folder onto
  the page; an AutoDOM installed by your company stays as it is. The old `setup.sh` ends
  with a notice pointing at `npm install -g @aswincodes/autodom && autodom setup`; `setup.ps1` prints the
  two commands on separate lines, since Windows PowerShell 5.1 does not accept `&&`. On
  Windows the popup's move banner, the Config tab's install block and `autodom --help` show
  the same two lines too, and their Copy buttons copy both lines. The
  Claude Code snippet is `claude mcp add --scope user autodom -- autodom` (every project).
- **`autodom setup` names the browser you picked.** It now says `✓ Brave extensions page opened`
  (not always "Chrome"), and a browser that reports only a generic brand, as Ulaa does, is shown as
  `Linked: Ulaa` instead of `Linked: Browser`. The docs say npm 11's "install scripts not yet covered
  by allowScripts" warning is harmless.
- **Windows install lines.** On Windows the popup's **Set up AutoDOM** line reads
  `Run npm install -g @aswincodes/autodom, then autodom setup`, since Windows PowerShell 5.1
  rejects `&&`.

## 8.5.1

- **The npm package is `@aswincodes/autodom`.** npm refused the plain name `autodom` as
  too similar to an existing package, so 8.5.0 was never published to npm. Install with
  `npm install -g @aswincodes/autodom && autodom setup`; the command is still `autodom`,
  and so is every IDE entry. The popup's setup hint, the launcher's messages, `autodom setup`
  and all docs now name the scoped package. Where 8.5.0's notes below say
  `npm install -g autodom`, read `npm install -g @aswincodes/autodom`.
- **Publishing:** `docs/NPM-PUBLISH.md` now publishes with `npm publish ./dist/npm --access public`.
  Without the `./`, npm reads `dist/npm` as a GitHub repository.

## 8.5.0

Zero-setup release. In short:

- **Steady link.** The extension links to the bridge by itself and keeps the link;
  there is no Connect button any more, and the bridge stays up while a browser is linked.
- **One active browser.** Several browsers share one bridge port; one is active and
  the others wait on standby. **Use this browser** in the popup switches it.
- **Install with npm.** `npm install -g autodom && autodom setup` replaces cloning the
  repository (cloning and `setup.sh` / `setup.ps1` still work).
- **The `~/AutoDOM` folder.** The server and the extension run from a folder AutoDOM
  owns (`AUTODOM_APP_DIR` moves it).
- **`autodom setup`** registers the native helper, shows the extension folder, opens the
  browser's extensions page and waits until the extension links.
- **Both halves update themselves.** The updater keeps the server and the extension in
  `~/AutoDOM` current, so npm is needed only for the first install.

### Added
- **Install with npm: `npm install -g autodom && autodom setup`.** The new `autodom`
  command copies the server and the extension into a folder AutoDOM owns,
  `~/AutoDOM` (`AUTODOM_APP_DIR` moves it), and runs them from there. `autodom setup`
  registers the native helper, shows the `extension` folder (selected) and copies
  its path, opens the browser's extensions page, and waits until the extension
  links. The MCP server entry is the command `autodom` with no arguments. The
  existing updater keeps both halves of `~/AutoDOM` current, so npm is only for the
  first install; `npm update -g autodom` is needed only when a release raises
  `autodom.minLauncher` in `server/package.json`. An extension loaded from any other
  folder keeps working but is never replaced by the updater. The popup's
  **Set up AutoDOM** line now reads `Run: npm install -g autodom && autodom setup`
  (for a clone or a share bundle it names `./setup.sh`, remembered across worker
  restarts). Installing from a clone with `setup.sh` / `setup.ps1` works as before. The
  package is built with `scripts/build-npm-package.mjs` and published by hand
  ([docs/NPM-PUBLISH.md](docs/NPM-PUBLISH.md)); pnpm global installs are not
  supported yet.
- **The npm install on Windows:** the bridge no longer works inside `server/` (Windows
  refused to swap a folder in use, so every update failed), folder and file renames are
  retried while a scanner holds them, the helper's `.bat` handles a non-ASCII user name,
  and `autodom setup` reveals a folder whose path has a space.
- **The npm package pins its dependencies** with an `npm-shrinkwrap.json` made from
  `server/package-lock.json`, so an install gets the tree the release was tested with;
  the builder refuses a tree with uncommitted changes unless given `--allow-dirty`.

### Changed
- **The popup shows one status word and a browser switch instead of a Connect
  button.** The status word is `Ready`, `In use`, `Standby`, `Set up AutoDOM` or
  `Problem`, with a line under it that says what to do. The Connect / Stop MCP
  button and the Auto-connect switch are gone: the extension links to the
  bridge by itself. With two or more browsers linked the popup lists them, and
  **Use this browser** (or the disabled **Active**) makes this one the
  browser that tool calls go to; the other browser's popup follows by itself.
  The port field moved to **Advanced** at the bottom of the Config tab;
  changing it stores the port and reconnects.
- **Several browsers share one bridge port, with one active.** A second
  browser links on standby instead of being refused; the bridge no longer
  sends `PORT_BUSY_OTHER_BROWSER`. Each agent client stays on the browser it
  started in until its session is released or idle for 5 minutes
  (`AUTODOM_BINDING_IDLE_MS`). When that browser closes, the client's next
  call returns a `browser_closed` result once, then moves to the active
  browser. After a bridge restart the remembered browser is waited for
  briefly before another one becomes active.
- **The bridge stays up while a browser is linked.** A broker with no agent
  clients no longer times out while a browser holds a link to it.

### Known limits
- A chat request handed to the IDE's own agent acts in the browser that IDE
  session is using, not necessarily the browser where the chat was typed.
- An older extension linked as a second browser shows "Connected" while on
  standby.

---

## 8.4.0

### Changed
- **The default tool list is lean: 22 tools, about 20 KB instead of about
  100 KB (roughly 5.7k tokens instead of 27k).** Every client now starts with
  the tools that drive a page plus three that reach the rest: the new
  `use_tool` (lists the other tools, returns one tool's parameters, calls it
  with the same arguments, approvals and output shaping as a direct call),
  `code_api` and `run_code`. Every tool is still callable by name.
  **To get the previous list back set `AUTODOM_TOOLS=full`.**
  `AUTODOM_LISTING_BUDGET` still sets a length by hand (minimum now 22).
- **A failed tool call sets `isError`** in the MCP result, as well as
  `{"error": ...}` in its text. A call held for confirmation is not an error.
  Timeouts carry a `hint`; a sensitive-action hold names `confirm_action`.
- Listed schemas no longer carry the safe-integer `maximum` zod adds to
  integers.
- **Actions wait briefly for their target.** `click`, `type_text`, `press_key`,
  `select_option`, `fill_form` and synthetic `hover` retry a selector or text target that
  is not on the page yet for about 1 s, so
  content that renders a moment after the previous action no longer needs a
  `wait_for_element` call first. A miss now carries a `hint` and `waited_ms`.
- **`snapshot` on an action is one extension round trip.** The interactive
  snapshot is taken inside the action's own call. Diff baselines are kept per
  tab, so two tabs on the same URL no longer diff against each other.
- **Fewer page injections per action.** The `page_changes` observer is armed in
  the action's own injection and the settle probe collects in the same call
  (a quiet click: two injections, was five). The action cursor is drawn in the
  background. Measured wall-clock time is unchanged: the 50 ms quiet window is
  the floor (`docs/action-bench.json`).
- A page loaded in AutoDOM's own tab group gets the page library straight away.

### Fixed
- **`hover` on a tab that is not the visible one no longer stalls until the
  30 s deadline.** Each pointer command is bounded at 2 s, the page is told it
  has focus for the move, and a move Chrome holds back falls back to synthetic
  events (`warnings: ["trusted_input_stalled"]`); `trusted:true` gets a
  `HOVER_STUCK` error that says why.

### Added
- **Effort and sampling controls for the built-in chat model.** The popup's
  provider settings gain Effort (Default / Low / High) and, under Advanced,
  temperature, max reply tokens and the Ollama context window. Low is a preset
  for small or local models: temperature 0.2, 2,048 reply tokens, a 4,096-token
  Ollama context and half the chat history. Default sends exactly what was
  sent before. Per provider: OpenAI-compatible models get `temperature`;
  OpenAI reasoning models (o-series, gpt-5) get `reasoning_effort` and
  `max_completion_tokens` instead, which also fixes them rejecting
  `max_tokens`; Claude models get `output_config.effort` and are never sent a
  temperature (current ones reject it); Ollama gets `options.temperature`,
  `num_ctx` and `num_predict`. A model that rejects one of these by name is
  retried once without it. For providers the bridge calls itself:
  `AUTODOM_PROVIDER_EFFORT`, `AUTODOM_PROVIDER_TEMPERATURE`,
  `AUTODOM_PROVIDER_MAX_TOKENS`, `AUTODOM_OLLAMA_NUM_CTX`.
- **Site memory.** AutoDOM learns from its own calls, per site and on this
  machine only: a target that was not found and the one that worked right
  after become a fix, and the next failure of that call on that site carries
  it as one `site_notes` line (at most 200 characters). The new `site_notes`
  tool reads what is kept, writes a note for next time (shown on the first
  `navigate` to the site in a later session) or forgets the site. Kept under
  `~/.autodom/sites/`: origin, selectors and labels; never typed text, values,
  page content or anything from a private window. No model is called.
  `AUTODOM_SITE_MEMORY=off` turns it off. See SECURITY.md.
- **A guide for the calling agent**, short and read on demand: the working
  loop, choosing elements, waiting, what to do when a call fails, the tools
  beyond the lean list, and scripts. Served as MCP resources
  (`autodom://guide`, `autodom://guide/<topic>`), as the `autodom_task` prompt,
  and through `code_api {guide:"<topic>"}` for clients that read neither. The
  server instructions point at it. `skills/autodom/SKILL.md` ships the same
  text as a skill, generated from `server/guide.js`
  (`node scripts/build-skill.mjs`). INSTALL.md gains Codex CLI and Claude Code
  setup.
- `scripts/action-bench.mjs`: wall-clock cost of action tools in a real
  browser. `autodom_diagnostics` now counts time spent settling and waiting on
  the step barrier.

---

## 8.3.4

### Fixed
- **`get_dom_details` no longer reports AutoDOM's own `data-autodom-*`
  markers.** After a `take_snapshot`, elements carry `data-autodom-ref`, which
  showed up in `attrs`, used one of the five `data-*` attributes kept (so a
  real `data-testid` could be pushed out of an element with many), and made a
  plain wrapper look notable. Every `data-autodom-*` attribute is now skipped.

---

## 8.3.3

### Fixed
- **A hover whose target is covered only once the pointer moves reports the
  miss.** Its second aim refused a covered target, which made the page drop
  the element it was checking, so the result claimed success with no
  `hovered` and no hint. The second aim now keeps a covered target, and the
  result says `hovered: false` with `coveredBy`, as 8.3.2 meant. A target
  covered from the start is still an error.

---

## 8.3.2

### Fixed
- **A hover that misses says why, and a covered target is not tried twice.**
  When the page did not see the element as `:hover`, `hover` always moved the
  pointer again and blamed the user's mouse. It now checks what is at the
  point: something covering the element ends the call with `coveredBy` and a
  hint to clear it; a pointer the page sees elsewhere (usually the real mouse
  over a visible window) is retried and named in `pointerOn`.
- **A drag in an iframe takes down the cursor left in the page.** The previous
  action's cursor was cleared before a drag only in the drag's own frame, so a
  click in the page followed by a drag in an iframe left the page's cursor to
  be removed by its timer mid-gesture. It is now cleared in whatever frame it
  is in, and the press waits for the browser to settle as before.
- **`autodom_diagnostics` reports the client that calls it.** It showed
  whichever client last listed tools in the process, so with two clients on
  one server (the chat endpoint, the HTTP transport, or the 2026-07-28 protocol
  on stdio) one saw the other's name and list. The client is now read from each
  request. On the 2026-07-28 protocol over stdio this also gives Cursor, VS
  Code and Windsurf their cut list, which they did not get before.
- **Only VS Code is cut to VS Code's 128-tool limit.** Any client with
  "copilot" in its name got the 80-tool list, including Copilot in JetBrains,
  Visual Studio and the CLI. A name that also says JetBrains or IntelliJ now
  gets the JetBrains profile, and other Copilot hosts the full list.

---

## 8.3.1

### Fixed
- **Drag interception is back on for items in a draggable list or a
  sortable-looking container, and `interceptDrags` overrides it.** 8.2.3 turned
  interception on only for a source that is `draggable` when the call resolves
  it, which would have broken libraries such as SortableJS that set `draggable`
  only on mousedown. A draggable item's siblings, a handle inside an item, and
  a container whose class says `sortable`, `draggable`, `dnd` or `kanban` now
  count; a slider thumb and a plain drag handle still do not. A drag that
  changes nothing with interception off now says to retry with
  `interceptDrags: true`.
- **`get_dom_details` redacts tokens in a URL fragment and in a path.** Only
  query parameters were redacted, and a fragment was cut to 40 characters, so
  an OAuth `#access_token=...` callback leaked its first part into `url` and
  link hrefs. Fragment parameters are redacted like query parameters, an
  opaque fragment or path segment (a JWT, a 40+ character token) becomes
  `[redacted]`, and UUIDs in a path are kept as ids.
- **`get_dom_details` stops at its caps.** It kept walking the whole page after
  `maxNodes` or `depth`, and style-checked every plain wrapper. It now stops at
  `maxNodes` (`truncated.nodes` is `true` instead of a count), does not descend
  past `depth`, and looks at a plain wrapper only for its own `hidden` or
  `display:none`. About 100 ms for 40,000 plain elements, about 50 ms to stop
  at 60 of 20,000 buttons.
- **A hover no longer chases a target that is still sliding.** The re-aim after
  the approach move waits for it to settle the way the first resolve does, and
  keeps the settled position if it is still moving.
- **A trusted `hover` aims again after its approach move, and tries once more
  when the page says the element is not hovered.** Found by repeating hovers on
  a visible tab with every mouse event the page received logged. Two causes:
  (1) leaving the element hovered before can move the target (a menu closes and
  what sat below it moves up), so the point resolved before the move was empty
  space; the target is now re-resolved after the approach move. (2) About one
  hover in eight on a visible window lost `:hover` because the user's own mouse
  sent a real move a few milliseconds after ours (a steady stream of trusted
  moves near the user's pointer showed in the page's log). Hover now checks
  `:hover` and, if it is false, moves the pointer once more (`attempts: 2`);
  if that also fails the result says `hovered: false` with a hint instead of
  looking like success.

---

## 8.3.0

### Added
- **`get_dom_details`**: structured evidence about a page region in one
  read-only call, for when a screenshot or snapshot cannot say what a page did
  (a dropdown that did not refresh after a permission change, for example).
  It returns a pruned tree of the notable elements with accessible name and
  ARIA state (and a select's options), the links in the region resolved to
  absolute hrefs with `rel`, `target`, `sameOrigin` and the menu holding each,
  and the popup the region controls through `aria-controls`, `aria-owns`,
  `popovertarget` or `list`, with its items. A whole-page call also lists the
  canonical, alternate and help links. It never returns what was typed, redacts
  secret-looking URL parameters and `data-*` attributes, and leaves out
  AutoDOM's own overlay. 155 tools are registered, 136 listed by default.

---

## 8.2.4

### Changed
- The `drag_and_drop` warning `window_hidden` (8.2.2, 8.2.3) is now
  `page_hidden`. It is added whenever the page is hidden, which includes a
  background tab in a visible window (the tabs AutoDOM opens), not only a
  minimised or covered window. Anything that matched the old name needs the
  new one.

---

## 8.2.3

### Fixed
- **`drag_and_drop` no longer fails on a visible tab whose page is not
  focused, and moves pointer-capture sliders.** Found by testing 8.2.2 on a
  visible Ulaa window with another app in front: every sortable-list drag
  delivered its press and moves but the browser never started the drag
  (`dragstart: 0`), because a page without focus does not start a native drag,
  and the slider thumb got one `pointermove` and then nothing, because drag
  interception was on for a source that cannot be dragged natively. The page
  is now told it has focus for the length of the gesture when it does not
  (the resolver reports `pageFocused`), and drag interception is on only for a
  source the browser can drag natively (`draggable="true"`, links, images,
  and anything inside them), also for a raw x/y.
- **A drag no longer fails about half the time when it starts a second or so
  after the previous action.** The action cursor from that action is removed by
  a timer; removed in the middle of a drag, the browser sends a hover move with
  no button down, which dropped a slider thumb's pointer capture (`pointerdown`,
  a capture that never took, moves going to the track). Arming a drag now takes
  down any cursor overlay still up and gives the browser 150 ms to settle before
  the press. Seen as 5 of 8 slider drags failing a second after a click, and 0
  of 6 failing when left alone.

---

## 8.2.2

### Added
- **Calls are accepted the way different agents make them.** Before a call is
  validated, `null` or `""` for a left-out parameter, `"80"` or `"80px"` for a
  number, `"true"` for a flag, a list as JSON text or as one item, `"Down"` for
  `"down"`, near-miss names (`source_selector`) and the names other tools use
  (`from`/`to`, `source`/`target`, `startX`/`endY`, `dx`/`dy`, a direction and
  a distance for a drag, `element` for `selector`) are turned into what the
  schema documents. A parameter nothing recognises is dropped as before, but
  the result now ends with a line that says so, with a "did you mean". The
  schemas in `tools/list` are unchanged. (`server/tool-args.js`)
- **Clients with a tool limit are shown a list that fits.** AutoDOM reads the
  client's name from the handshake: Cursor (40 tools across all servers) is
  shown 30, VS Code's GitHub Copilot (128 per request) 80, Windsurf (100) 60,
  with `run_code` and `code_api` in the cut, which reach the rest. Everyone
  else, including clients that do not identify themselves, still gets all 135.
  `AUTODOM_LISTING_BUDGET` (a number, or `full`), `AUTODOM_CLIENT_PROFILE=off`
  and `AUTODOM_CLIENT` change this; a small model can ask for a short list the
  same way. `autodom_diagnostics` shows `mcpClient`: which client it took yours
  for, what it was shown, and warnings. (`server/client-profile.js`)

### Changed
- `tools/list` is ordered with the tools an agent needs first (`navigate`,
  `take_snapshot`, `click`, `type_text`, `hover`, `drag_and_drop`, ...) for
  every client. It used to be registration order, which put `drag_and_drop`
  72nd, `scroll` 60th and `finish_session` 53rd, behind `browser_fetch_raw` and
  `list_downloads`, so a client that keeps only the first part of a list never
  offered them.
- The `propertyNames: {type: "string"}` zod writes for the keys of an object
  is no longer sent: JSON keys are always strings, and some clients reject the
  keyword. The `drag_and_drop` description and schema are 17% shorter.

### Fixed
- **`drag_and_drop` works while the browser window is hidden or covered.**
  Chrome holds drag interception back until the page is visible again, so a
  real drag in a minimised window or one behind other windows stalled with
  `DRAG_STUCK` after two seconds, the usual state for an agent working while
  you do something else. `auto` now reads the page's real visibility (the
  resolver reports `pageVisible`; `tabVisible` was only whether the tab was
  active in its window) and drags a draggable source with synthetic HTML5
  events, which work hidden, and any other source (popup handles, sliders) with
  the real pointer without interception, which also works hidden (checked live:
  about 0.3 s a drag). If a real press still stalls it redoes the drag with
  synthetic pointer and mouse events (`path: "synthetic-mouse"`) and remembers
  the tab so the next drag there skips the wait. A press that did get through
  is never followed by a second. `mode: "mouse"` still fails, now with a hint.
  A source inside a draggable element now counts as draggable too.
- `autodom_diagnostics` names the client from the handshake, not only once it
  has listed tools.
- Step snapshots no longer catch the action cursor partway along its glide.
  The arrow takes up to 0.4 s to reach its target (a drag, or any action after
  the cursor last moved), and the frame was taken right after the action, so
  the arrow sat somewhere between the two. The frame now waits for it to land.
  The action's own result is not delayed, only the background frame; the next
  action on the same tab waits for that frame as before, so a scripted burst
  of moving actions runs up to about 0.4 s per action slower with snapshots on.

---

## 8.2.1

### Changed
- The action cursor's `Hover` and `Drag` labels now name their target, like
  the other actions did: `Hover · Hover for menu`, `Drag · Popup handle`, and
  `Drag · Alpha → Charlie` when a drag lands on something named. A text field
  or editable element is named by its label, placeholder or name attribute,
  never by its value or content. The names are only drawn on the page; they
  are not in any tool result.

---

## 8.2.0

### Added
- **The on-page cursor says what it is doing.** The small circle that marked
  an action is now an arrow that glides from where the cursor last was to the
  target, with a label: `Click · Save`, `Double-click`, `Right-click`,
  `Middle-click`, `Hover`, `Drag`, `Type · Email`, `Select`, `Check`,
  `Press Enter`. A click leaves a ring, a hover a soft steady one, a drag
  carries the arrow from its source.
  - Fill, select, check and key presses now show a cursor too; they showed
    none before. `scroll`, `navigate`, `switch_tab` and `open_new_tab` show a
    label-only chip at the top of the page.
  - Labels never carry typed text: a field or editable element is named by
    its label, and a single typed character in a key press is shown as
    `Press key`.
  - Skipped on tabs the browser is hiding; ignores pointer input; stays out of
    screenshots and snapshots. Respects reduced motion.
  - **Action cursor labels** in the popup's Features tab turns it off, which
    restores the original small circle.

---

## 8.1.0

### Added
- **`drag_and_drop` now drags with a real pointer.** It could not move a popup:
  it fired one burst of synthetic HTML5 drag events, which a title bar, a
  slider or a resize handle never reacts to, and it still reported success.
  It now presses, holds, moves in steps with the button down and releases over
  the DevTools protocol, and continues a native HTML5 drag the browser starts.
  - Each end can be a selector, an `@eN` ref or `x`/`y` (viewport or
    screenshot pixels), or drag by `deltaX`/`deltaY`; `via` waypoints, `steps`,
    `holdMs`, `stepDelayMs`, `dropDelayMs`, `modifiers`, `waitStable`,
    `requireEffect` and `snapshot` are new.
  - A selector resolves to the visible element that receives the pointer,
    topmost popup first, instead of the first DOM match (usually something
    behind the popup). A source that another element covers fails with
    `SOURCE_OCCLUDED` before any input is sent.
  - A popup still sliding in is measured again until it settles.
  - Works inside iframes (`frameId`): the pointer is aimed with the frame's
    position in the page. A cross-origin frame, whose position cannot be read,
    falls back to in-frame events (`auto`) or fails with
    `FRAME_OFFSET_UNKNOWN` (`mode: "mouse"`).
  - Text selection is blocked for exactly the drag, so a gesture that misses
    can no longer select the page behind it.
  - The result reports the `path` used, `moved: {dx, dy}`, the events the page
    saw and `effect`. No visible change is a success with a hint, or an error
    with `requireEffect`.
- **Step snapshots and the `step_trail` tool.** After every action of an MCP
  client's session AutoDOM keeps a small screenshot (480px, JPEG 40) in a
  temporary folder, and the action's result carries `step: n`. `step_trail`
  lists the steps and returns frames as images on demand (one, a range, or the
  newest few), so the model pays for a frame only when it looks.
  - Deleted when the session ends (`finish_session`, the client disconnecting,
    the server exiting, an idle timeout), at the next start if a process
    crashed, and with `step_trail {action: "clear"}`.
  - Frames never include typed text or values, and URLs lose their query and
    fragment. The folder is `0700`, files `0600`; see SECURITY.md.
  - Settings in the popup's Features tab: AutoDOM tabs (default), All tabs or
    Off, size, quality and frames kept. `AUTODOM_STEPS_DIR` moves the folder.
  - Capture keeps the tab's debugger attached, so Chrome shows its "started
    debugging" bar there; cancelling the bar stops capture on that tab.
  - Chrome may not paint a tab it is hiding. If capture keeps failing on a tab
    it is skipped for a minute, so a slow capture cannot hold actions up. The
    chat panel's own requests and scheduled scripts are not captured.
  - A `data:` or `javascript:` URL is recorded as its scheme only; the
    folder is also capped across all sessions, not just per session.
- **Clear temp.** *Step snapshots* in the popup's Storage & cache deletes the
  frames now; it is part of Clear all. "Flush server" leaves them alone, so it
  cannot delete the frames of a session that is still running.
- `hover` takes `x`/`y`, `trusted`, `holdMs`, `waitStable` and `snapshot`;
  `click_at_coordinates` takes `snapshot`. `get_bounding_box` takes `ref`,
  frame targets, `waitStable`, `hitTest` and `scrollIntoView`.
- `get_bounding_box` also reports `center`, `pageRect`, `scroll`, `dpr`,
  `visible`, `inViewport`, `frameOffset` and whether another element covers it.

### Changed
- `hover` moves a real pointer when the tab already has a debugger session
  (real `:hover`, `mouseenter`/`mouseleave`, hover-intent menus), resolving to
  the visible element on top; a covered target is an error instead of a hover
  on the overlay, and the result says whether the element is now `:hover`.
  `trusted: false` keeps the old synthetic events, and so does a target only
  the frame/shadow-root search can find.
- Synthetic hover events are now real-looking: `pointerType: "mouse"`, a
  pointer id, correct `buttons`, and the previous element gets
  `pointerout`/`mouseleave`. Actions only scroll when the element's centre is
  outside the viewport, instead of on every call, which moved the page behind
  a fixed popup.
- `drag_and_drop` uses real input by default. `mode: "html5"` restores the old
  synthetic events, with the old leniency (the elements need not be visible or
  on screen); `auto` falls back to them when the debugger cannot attach.
- When several elements match, `drag_and_drop` takes the last in the page (the
  popup is added after the page behind it) and warns; `hover` and
  `get_bounding_box` keep the first visible match, as before, and report how
  many matched. An open popup's own match wins in all three.
- 154 tools are registered and 135 are listed by default (was 153 and 134):
  `step_trail` is new. With `AUTODOM_CODE_MODE=0` the list is 129.
- `get_bounding_box` and `get_computed_style` are read-only; the in-panel
  agent no longer asks for approval to run them.

### Fixed
- Dragging inside a popup no longer drags the page behind it.
- The chat panel's quick commands `C`, `RC`, `H` and `D` with coordinates sent
  `x`/`y` to tools that only read selectors and always failed; they now click,
  right-click, hover and drag at those coordinates.
- `get_bounding_box` returned a stale rectangle for a popup that was still
  animating in.
- Dependencies: `cross-spawn` 7.0.6 to 7.1.2 (a critical advisory, command
  injection when spawning batch files on Windows) and `hono` 4.13.13 to
  4.13.23 (five moderate advisories), lockfile only; no version range
  changed. `npm audit --audit-level=high` is clean again, which the release
  workflow requires. One moderate advisory remains, in `@hono/node-server`
  (fixed only in its 2.x line, which the MCP SDK has to adopt).

---

## 8.0.1

### Fixed
- The Code Mode token benchmark (`scripts/codemode-bench/bench.mjs`) no
  longer crashes at the end of a run. Each test server is now stopped
  before its temporary folder is removed, so the results print. No
  change to the extension or the server.

## 8.0.0

### Changed
- **Code Mode is listed by default.** `run_code`, `code_api` and the
  `script_*` tools now appear in `tools/list` next to every other tool
  (134 tools, was 128; about 4.7 KB more), and the server instructions
  suggest one `run_code` script for multi-step work. Before, they were only
  listed with `AUTODOM_CODE_MODE=1`.
  - `AUTODOM_CODE_MODE=0` (or `off`, `false`, `no`) restores the old list;
    the tools stay callable by name either way. `only` is unchanged. Any
    other value lists them, so a typo cannot hide tools.
  - Nothing runs differently unless a model chooses `run_code`. Every inner
    call still goes through the same guardrails and approvals, and the new
    `AUTODOM_CODE_PAGE_EVAL` and `AUTODOM_SCRIPT_SAVE` policies apply.
  - The benchmark in `docs/CODE_MODE.md` pins its classic baseline to
    `AUTODOM_CODE_MODE=0`.

### Added
- `run_code` runs now leave a run record in `~/.autodom/runs/`: the script,
  its status, one entry per tool call (params redacted, outcome, time),
  console logs and a preview of the result. The newest 50 are kept, and
  running or paused runs are never pruned. Every `run_code` answer carries
  its `runId`.
  - `run_list` lists them under `codeRuns`. Use `kind` to show only workflow
    runs or only script runs, and `scriptId` for one saved script's runs.
  - `run_get` and `run_report_view` take a `code_…` runId.
  - `run_cancel` stops a script that is running or paused.
  - A record left running when the bridge exited shows as `interrupted`.
  - `AUTODOM_CODE_RUNS=0` turns the records off.
  - The script source is stored as written, the same way `script_save`
    keeps it.
- A `run_code` script that is paused for an approval can be resumed after
  the approval expired or the bridge restarted: `run_code {resume: runId}`.
  - The script runs again from the top. Calls that already finished return
    their recorded result or error without running again.
  - The held call runs for real, so it asks for approval again through the
    normal path. A resume never approves anything by itself.
  - If a call no longer matches the recorded tool and arguments at its
    position, the resume stops as diverged.
  - New `step(name, fn)` global: `fn` runs once and its result is replayed,
    for `Date.now()` and `Math.random()`.
  - An expired hold now leaves the run `paused` and resumable instead of
    discarding it. `run_list` marks resumable runs.
  - While paused, the code, unredacted input and call results are kept in
    `~/.autodom/runs/<runId>.replay.json` (mode 0600). The file is deleted
    as soon as the run ends.
  - Limits: a run with a call still in flight at the pause can't be resumed,
    and neither can one whose call outcomes exceed 1 MB each or 8 MB in
    total. Screenshots taken before the pause can't be attached after a
    resume.
- `AUTODOM_SCRIPT_SAVE=allow|ask|deny` sets a policy for `script_save`. A
  saved script reruns without a model and can be scheduled, so a person may
  want to review what a model persists.
  - `ask` holds the save for `confirm_action`. The hold carries the whole
    script (`params.code`) and its limits, and says when it would replace a
    saved script (old and new size). Approving saves exactly what the hold
    showed; `cancel_action` saves nothing.
  - `deny` refuses saves and writes a `blocked` entry to the audit log.
  - A bad id or a script that does not parse is reported before anything is
    held. An unknown value denies.
  - Scripts already in `~/.autodom/scripts` still run and can still be
    scheduled; `script_delete` and `schedule_create` are not covered.
  - Default is unchanged (`allow`).
- `page.eval` in `run_code` scripts can be gated on its own. It (and
  `autodom.execute_code`) runs JavaScript in the page with the page's full
  network and cookie access, which the script sandbox never has, but it
  shared the `allow` tier with `navigate`, so a script could not be allowed
  to navigate and refused page JavaScript.
  - `pageEval: "allow" | "ask" | "deny"` on `run_code` and `script_save`.
    `deny` throws `PageEvalDenied` in the script; `ask` holds each call for
    `confirm_action` (cancel makes it throw `ApprovalDenied`). An
    unattended run stops at the first held call.
  - `AUTODOM_CODE_PAGE_EVAL` sets it for the whole server. A run or saved
    script can only make it stricter, never looser, and an unknown value
    denies.
  - The policy is kept in the run record and through a replay resume.
    Refusals are written to the audit log as blocked.
  - Default is unchanged (`allow`).
- `run_code` scripts can look up the `autodom.*` API themselves, so a model
  does not need `code_api` or a long tool list in its context:
  - `codemode.search("fill form field", { limit, area })` returns ranked
    matches (`name`, `tier`, `area`, `summary`, `returnsAny`).
  - `codemode.describe("click")`, `describe(["click", "type_text"])`,
    `describe({ area })` or `describe({ query })` return the TypeScript
    declarations.
  - `codemode.index(area?)` returns one line per tool, grouped by area.
  - Lookups are not tool calls: no call number, no entry in the run
    record, nothing to replay. They do count toward the 200 host calls per
    run, and bad arguments throw `InvalidParams`.
  - Search now matches whole words and word starts in tool names and
    descriptions and ignores filler words, so "form" no longer finds
    `performance_*`. This also changes `code_api {query}`.
- `run_undo` works on `run_code` script runs (`code_…` runIds).
  - The extension records, per script call, how to reverse it:
    - a typed value, select or checkbox it changed (sensitive fields only
      if they were empty)
    - a cookie it set, overwrote, deleted or cleared
    - a single local or session storage key it wrote
    - an attribute it set
    - storage keys and cookies it added
    - the navigation it caused
  - `run_get` shows what each call can undo, or why it can't. `run_undo`
    lists the calls that cannot be undone: clicks and key presses,
    `type_by_index`, uploads, calls inside a frame, and
    `set_storage {clear}`.
  - Like workflow undo, the data stays in browser memory (session storage)
    for the 20 most recent script runs and is lost when the browser
    closes.
  - `steps` takes call seq numbers. A running or paused script must be
    stopped before it can be undone (`dryRun` works anytime).
  - Needs the matching extension version: an older extension ignores the
    request and records nothing.
  - Safety rules for restoring (these also apply to workflow undo):
    - A typed value, select or checkbox is put back only on the page's
      origin and only if the field still holds what the call wrote.
      Otherwise the step is reported as a `conflict` and nothing is written.
    - A previous value longer than 20,000 characters is not kept (it was cut
      to 2,000 before, so undo would have deleted the rest). The call is
      listed as irreversible instead.
    - Cookies "added" by navigation are no longer inferred when the URL
      path changed, because cookies scoped to the new path only look new.
    - The cookie read before `set_cookie` is the one the call writes
      (same name, path and domain). If that read fails, the call is
      reported as irreversible.
  - For a script run, each recorded tab gets the same takeover, managed
    policy and approval-rule checks as the caller's tab, plus an ownership
    check for isolated clients. Refused calls are listed as `refused` and
    change nothing.
  - Undo data is captured only after a call has passed those checks, so a
    denied or held call reads nothing from the page.
  - A script that is running or paused can't be undone (`dryRun` works).
    Stop it with `run_cancel` first; cancelling a paused run saved for a
    resume ends it and deletes its replay state.

---

## 7.7.1

### Fixed
- Confirm mode works again. Since the per-port broker (7.5.0), the AutoDOM
  process your IDE talks to forwards tool calls to the broker, and the
  confirm-mode pause only ran on the broker's own path, so with
  `--confirm-mode` every destructive tool failed with "cannot be proxied
  from a secondary server in confirm mode", approved or not. Your IDE's
  AutoDOM process now asks for `confirm_action` itself and forwards the
  approved call; the broker still refuses destructive calls that arrive
  unconfirmed.
- The bridge writes its lock file atomically. A worker or the native host
  reading it mid-write could get "Unexpected end of JSON input".
- Build is green again: the bridge tests copy the server files they need
  (`timing-stats.js` was missing), use their own ports, stop the broker
  they start, and match chat client ids under broker mode.

---

## 7.7.0

### Fixed
- Local CLIs are found no matter what started the bridge. The bridge used
  the PATH it inherited, so when Chrome's native host or a Dock-launched IDE
  started it (launchd's minimal PATH) Check CLI and chat failed with
  "Binary 'codex' not found on PATH" even though the CLI was installed. CLIs
  are now resolved to absolute paths through the login shell's PATH plus the
  usual install folders (Homebrew, `~/.local/bin`, npm-global, nvm, volta,
  bun), and run with that PATH so `#!/usr/bin/env node` scripts work. A CLI
  that really is missing reports the folders searched.
- Codex replies are read from the newer `item.completed` JSON envelope
  instead of coming back as raw JSON lines.

### Added
- The Local CLI settings detect installed CLIs (Claude Code, Codex, GitHub
  Copilot, and the new Gemini CLI kind) with path, version and sign-in state.
- A per-CLI Model dropdown filled with the models the CLI reports (`codex
  debug models`, Copilot and Anthropic model APIs) or a built-in list, with
  Refresh and a Custom… entry. The chat panel's model picker lists them too.
- Test runs the selected CLI end to end and shows its reply and timing.
  Binary and Extra args moved under Advanced; Extra args accept quoted values.
- Per-hop timing for bridge tool calls: `autodom_diagnostics` reports lane
  queue, execution, transport and relay times with per-tool p50/p95.

---

## 7.6.0

### Fixed
- Fix now moves a bridge onto newer server files even when its IDE has been
  idle. A bridge waited for an MCP handshake from a client that had sent
  nothing yet (typically the successor of an earlier in-place restart), so
  Fix said "Moving 7.4.0 → 7.5.0" and the bridge stayed on the old version.
  Only a half-finished handshake now delays the restart.
- The extension stays on its port when that port's bridge restarts. It used
  to fall back to the last port it had used, leaving the IDEs on the
  configured port without a browser. Fix also moves a connection that sits
  on another port back to the configured one, and its Reconnect step shows
  the port actually connected.
- "Stale servers" in the bridge check lists only orphans that Fix stops.
  Bridges of idle IDE sessions (kept by design; they reattach on their next
  tool call) are shown separately, so Fix no longer reports "Nothing stale"
  right after the check listed several.
- The chat panel no longer tries to load its stylesheet from a script left
  behind by an extension reload ("Unsafe attempt to load URL
  chrome-extension://…"), and inlines the CSS if a page refuses the link.

---

## 7.5.0

### Changed
- One detached broker per port now owns the extension connection. Each MCP
  client's stdio process is a worker that attaches to it, so a client
  quitting no longer drops the port for the others. A worker that finds no
  broker starts one; a spawn lock makes sure only one starts.
  `AUTODOM_BROKER=0` restores the old single-process mode.
- Calls from different clients are queued separately and served in turn.
  The in-flight cap follows the machine (2–8 by CPU count, halved under
  load; `AUTODOM_MAX_INFLIGHT` overrides it). Call ids are seeded from the
  clock, so they never collide after a broker restart.
- The tab-group idle setting is per client instead of shared.
- Idle clients (no tool call for 5 min, `AUTODOM_WORKER_IDLE_MS`) detach
  from the broker and keep their tabs; the next call reattaches. A broker
  exits after 2 min with no clients and no browser
  (`AUTODOM_BROKER_ORPHAN_EXIT_MS`), or after the inactivity timeout with
  no clients.
- Timers slow down after 60 s without calls (pings 15 s → 60 s, parent
  check 3 s → 15 s, lock check 5 s → 30 s).
- Extension: after 10 min disconnected with no tool calls, the offscreen
  keepalive page closes (kept open while a tab recording runs) and the
  reconnect watchdog wakes every 2 min instead of every 30 s. A reconnect
  or tool call restores both.

### Fixed
- **Fix** and the reaper no longer stop a server whose MCP client is still
  running (an idle Claude session was killed while Codex was active). Only
  servers whose client has quit, and brokers with nothing attached, are
  removed; old live-client servers are left until their client restarts.
- Random "bridge disconnected": a connection is dropped only after 3 missed
  server pings or 2 missed extension heartbeats, any message counts as a
  sign of life, and every close is logged with a reason.
- A second browser on a port already used by another live browser is
  refused (`PORT_BUSY_OTHER_BROWSER`) and pointed at a free port, instead
  of taking the bridge over.
- After 3 failed reconnects the extension asks the native helper to start a
  broker (`ensure`: start only, never stops anything).

---

## 7.4.0

### Added
- HAR recording for API testing:
  - Each request names the AutoDOM tool call that triggered it
    (`_autodom`: step, tool, call id). `_triggeredBy` for the user's own
    clicks is kept.
  - `har_start {label}` while recording starts the next test case;
    `har_stop` writes one `.har` per case, and `curl: true` adds a replay
    script (redacted values become shell variables).
  - `har_entries`: filterable rows with JSON request/response shapes.
  - `wait_for_request`: wait for a matching call after an action and
    return its status, timing, body shape or a `jsonPath` value; near
    misses on timeout.
  - Record-time filters (`apiOnly`, URL include/exclude, methods) and
    extra redaction of header and body-key names.
- Screenshots: `fullPage`; one element by `ref`, `selector` or `index`;
  `annotate` draws `@eN` refs on the image and lists them;
  `saveBaseline` / `diff` return changed regions; every result reports
  where the image sits on the page.
- `click_at_coordinates`: `from: "screenshot"` takes image pixels;
  `trusted: true` sends real input over the DevTools protocol.
- `take_snapshot {mode: "ax"}`: Chrome's accessibility tree with `@eN`
  refs, real states, and only the open modal dialog when there is one.
- `network_rules`: block, mock, delay or rewrite requests; flagged in
  HAR entries.
- `emulate`: network throttling presets or custom, CPU slowdown,
  locale, time zone, touch, and `reset`.
- `get_storage` / `set_storage`: IndexedDB and Cache Storage (reads;
  removals only for writes).
- `performance_stop_trace` writes a `.json` trace and returns LCP, CLS,
  INP, long tasks, navigation timing and the slowest requests.

### Changed
- HAR: headers and cookies are the ones sent over the wire; response
  JSON is redacted too; long bodies are truncated instead of dropped;
  a recording survives its tab closing; `har_stop` needs an absolute
  `.har` path and does not overwrite without `overwrite: true`.
- `wait_for_download` returns the saved path, size and MIME type.
- `upload_file` takes an `@eN` ref or selector and several files.

### Fixed
- `upload_file` passed the wrong node id to Chrome.
- One-shot DevTools tools (`handle_dialog`, `upload_file`, `print_to_pdf`)
  detached the debugger and silently dropped emulation and a running
  trace.
- `performance_stop_trace` kept no trace data.
- `browser_take_screenshot` ignored `fullPage` and `selector`.

### Removed
- `performance_analyze_insight` (returned placeholder text).

## 7.3.0

### Added
- Action tools report what the page did: `click`, `type_text`, `fill_form`,
  `press_key`, `select_option`, `hover`, the index/coordinate/force click
  tools, `drag_and_drop`, `iframe_interact`, `shadow_interact` and each
  `batch_actions` step attach `page_changes` after the page settles: dialogs
  and toasts that opened or closed (with `@eN` refs for their buttons),
  navigation, new tabs, native dialogs and validation errors. The key is
  absent when nothing changed. `observe: false` skips it; a number sets the
  settle cap in ms (default 2000). An action that changes nothing costs about
  50 ms more.
- Native `alert`/`confirm`/`prompt` are detected as they open on tabs that
  have a debugger session: the action returns with `page_changes.dialog`,
  other page tools answer `DIALOG_OPEN` at once, and `handle_dialog` runs even
  while another call holds the tab. New setting "Alert and confirm detection"
  (`dialogWatch`: AutoDOM tabs, all tabs, off); the default keeps Chrome's
  debugging bar off your own tabs. Elsewhere a blocked page is reported as
  `PAGE_BLOCKED` after about 2.5 s instead of a 30 s timeout.
- Sidebar chat on the local Claude CLI drives the browser with AutoDOM's own
  MCP tools (screenshots included), through a token-protected loopback
  endpoint, in place of the 30-tool text loop. Codex, Copilot and custom CLIs
  keep the old loop. `AUTODOM_CLI_MCP_TOOLS=0` opts out.
- `click`, `type_text`, `fill_form`, `hover`, `press_key` and `select_option`
  find elements in open shadow roots and in the tab's other frames when the
  top document has no match; results say where (`via`, `frameId`).
  `host >>> inner` selectors work. `wait_for_element` sees open shadow roots.
- `iframe_interact` exposes `select_option`, `hover`, `scroll` and
  `check_element_state`.

### Changed
- New permission: `webRequest`, to count the requests an action starts.
- `scroll` scrolls the pane that actually scrolls (the selector's scrollable
  ancestor, or the pane under the viewport centre on fixed-document apps),
  reports which container moved, and defaults to `behavior: "auto"`.

### Fixed
- Clicks fired twice (a synthetic click event plus `el.click()`) on
  selector, text, index, iframe, shadow and force clicks.
- The side panel received only final answers: streaming, tool cards, Stop
  state, plan approvals and action confirmations now reach it.
- The chat stopped following a reply after a tool card finished; the quick
  prompt (Cmd/Ctrl+Shift+L) now streams and scrolls.
- The in-panel agent's `scroll` ignored its distance (always 500 px).
- `press_key` on a ref ignored modifiers; `iframeSelector` failed for
  `srcdoc`, `about:blank` and same-src frames.
- Twelve tools had no safety tier and were treated as "write".

### Removed
- Unused code: the server's WebSocket batching, `listWorkflowFiles`, and
  dead chat-panel and popup helpers.

## 7.2.0

### Added
- Video and image analysis over MCP: `media_list`, `media_control`,
  `media_get_captions`, `media_capture_frame`, `media_sample_frames`,
  `image_list` and `image_get_data` were only available to the in-panel
  agent. Frames come back as image content blocks (no base64 in JSON text),
  with a `media` area in Code Mode.
- `media_list` searches every frame and open shadow root, lists player
  iframes (YouTube, Vimeo, Wistia, Loom, ...), reports visibility, live, DRM,
  seekable range and source type, and marks the primary video. Ids are stable
  across calls (`"3:m1"` inside frame 3); other media tools default to the
  primary video.
- `media_sample_frames`: frames are downscaled in the page (`maxWidth`,
  default 768) and encoded once; blank and near-duplicate frames are dropped
  (difference hash); `mode: "scene"` keeps the biggest visual changes; live
  streams sample within the DVR window or over time; a 4 MB payload budget.
  Cross-origin video without CORS falls back to a cropped screenshot of the
  player; DRM video reports that frames are unreadable.
- `media_get_captions` loads disabled tracks, returns one track's cues
  (`track`, `lang`, `fromSec`/`toSec`, capped), and on YouTube the full
  transcript.
- Tab recordings stop at `maxDurationSec` (default 600) or `maxBytes`
  (default 200 MB), and are freed from memory once downloaded, on
  `finish_session`, or after 10 minutes. `tab_recording_status` reports
  `heldBytes`.

### Fixed
- Sampling no longer hangs when a seek fires no `seeked` event (3 s per
  seek, 22 s overall), restores play state on every exit, and stops when the
  call is cancelled.
- `media_capture_frame` / `media_sample_frames` counted only `<video>` while
  `media_list` counted `<video>` and `<audio>`, so an index could pick the
  wrong element.
- `count: 0` and `quality: 0` were treated as unset; 4K frames were returned
  at full resolution.
- A stopped recording's chunks stayed in memory and were still reported by
  `tab_recording_status`.

### Removed
- The unused `AutoDOMMediaTools.tiers` copy (risk tiers live in
  `action-gate.js`).

## 7.1.0

### Added
- Code Mode (experimental, phase 1). `run_code` runs a model-written script
  against a typed `autodom.*` API in a QuickJS (wasm) sandbox and returns only
  the script's value and console output; `code_api` serves the API (one-line
  index or exact TypeScript declarations). Every inner call keeps its zod
  validation, guardrails, confirm mode, approval rules and audit entry. A call
  held for approval pauses the script: approving (inline elicitation or
  `confirm_action`) runs the call and resumes the script, declining
  (`cancel_action`) throws `ApprovalDenied` inside it. Listed only with
  `AUTODOM_CODE_MODE=1`; `AUTODOM_CODE_MODE=only` lists just the Code Mode
  set (about 8 KB of `tools/list` instead of 63 KB, with the script and schedule tools). The `code_api` index
  is grouped by area (`{area}` declares one), and the most used tools
  declare their result types.
- Saved and scheduled Code Mode scripts. `script_save` / `script_list` /
  `script_get` / `script_delete` manage scripts in `~/.autodom/scripts`;
  `run_code {script, input}` reruns one without a model. `schedule_create
  {scriptId}` schedules one: the extension fires it and the connected bridge
  runs it unattended in its own tab isolation client (a held call stops the
  run with status `held`; no bridge connected means `skipped`).
- Code Mode benchmark (`scripts/codemode-bench/`, results in
  `docs/CODE_MODE.md`): replays recorded real pages through a real server and
  compares what the model reads with the standard tools and with Code Mode.
  CI runs it with `--check`.
  New server dependencies: `quickjs-emscripten-core`,
  `@jitl/quickjs-wasmfile-release-sync`.

## 7.0.0

### Breaking
- Tool output is compacted by default (ATK, below). Agents or scripts that parse
  raw JSON from `get_console_logs`, `get_network_requests`, `get_html`,
  `extract_text`, `evaluate_script` or `execute_code` must pass `verbose: true`
  or run the bridge with `AUTODOM_OUTPUT=full`.
- `take_snapshot` defaults to `mode: "interactive"` (was `tree`).
- Playwright-compatible aliases are no longer listed in `tools/list`
  (still callable; `AUTODOM_PLAYWRIGHT_COMPAT=1` lists them).
- Plain-object results no longer carry a duplicate `structuredContent`.

### Added
- **ATK (AutoDOM Token Killer)**: RTK-style compaction of MCP tool output, on by
  default. Opt out per call with `verbose: true` or globally with
  `AUTODOM_OUTPUT=full`.
  - `get_console_logs`: repeats grouped with counts (`ERR [x37] …`), errors
    first, stacks capped at 4 frames, one-line summary when empty.
  - `get_network_requests`: grouped by method + endpoint pattern + status,
    failures first, static assets and trackers hidden unless `urlPattern` is
    set, duplicate `artifactCandidates` list dropped.
  - `get_html`: skeleton without scripts, styles, svg bodies, comments and
    noise attributes, sent as raw HTML instead of JSON-escaped.
  - `extract_text`, `evaluate_script`, `execute_code`, `take_snapshot`:
    budgeted with head/tail cuts and progressive JSON shrinking.
  - Every other tool: a 24 KB generic cap.
  - Anything cut is kept for 30 minutes and readable with the new `recall`
    tool (`from`/`lines` paging, `grep`).
- `token_stats` tool and an `atk` section in `autodom_diagnostics`: per-tool
  raw vs returned tokens.
- Optional output rules in `~/.autodom/filters.json` (`strip_lines_matching`,
  `keep_lines_matching`, `max_lines`, `on_empty`, `match_url`). Project-local
  `.autodom/filters.json` only with `AUTODOM_TRUST_PROJECT_FILTERS=1`.
- `take_snapshot {mode:"diff"}` returns only elements added, changed or removed
  since the last snapshot of the page. `click`, `type_text`, `select_option`,
  `press_key` and `navigate` accept `snapshot:"diff"|"full"` to append one
  after the action.

### Changed
- `take_snapshot` defaults to the interactive mode; `tree` is legacy.
- The 19 Playwright-compatible aliases (`browser_*` except `browser_fetch_raw`,
  plus `fetch_page_source`) are hidden from `tools/list` but still callable.
  Set `AUTODOM_PLAYWRIGHT_COMPAT=1` to list them. With shorter descriptions,
  `tools/list` shrinks from 80.6 KB to 61.9 KB.
- Plain-object results are no longer sent twice (`structuredContent` copy).
  `batch_actions` and `get_tool_tiers` return compact JSON; batch steps are
  compacted per tool and screenshots inside batches become a pointer.
- `execute_async_script` is marked deprecated in favour of `execute_code`.
- Features → compact snapshots is on by default for the in-extension agent.
- Dependencies: `@modelcontextprotocol/server` 2.3.1, `@modelcontextprotocol/node`
  2.1.1, `zod` 4.6.7, `ws` 8.22.0.

### Performance
- `execute_code` runs in the page's main world first. The isolated world is
  bound by the extension's MV3 CSP, so it always fell back to a CDP
  attach/detach. On pages whose CSP blocks eval, the origin goes straight to
  CDP next time and the debugger stays attached until 20 s idle.
- Extension keepalive every 20 s (was 45 s, above Chrome's 30 s service-worker
  idle limit); first reconnect after 750 ms (was 5 s). The bridge waits up to
  8 s (was 5 s) for a reconnect before failing a call.
- Ref actions and interactive snapshots inject the workflow library only when
  the page lacks it; the WebMCP probe runs alongside candidate collection.
- The tab-isolation setting is cached (invalidated on change) and the sweep
  alarm is checked once instead of on every call.
- `browser_wait_for {textGone}` uses the MutationObserver wait instead of a
  150 ms poll.

## 6.3.0

### Added
- Console and network capture over CDP with per-tab ring buffers, kept attached
  between `get_console_logs` / `get_network_requests` calls.
- HAR recorder (`har_start`, `har_status`, `har_stop`): HAR 1.2 log per tab with
  user actions attached and secrets redacted by default.
- Permission gating for tool actions, with a managed storage schema
  (`managed_schema.json`) for enterprise policy.

### Security
- Updated `@modelcontextprotocol/client` to 2.3.1 (GHSA-6qxp-vccf-f47h).

## 6.2.2

### Performance
- Audit queries stream daily logs and retain only the requested newest matches
  instead of loading and keeping the entire log in memory.
- Server updates reuse installed dependencies when only the release version
  changes. Dependency versions, integrity hashes and configuration still
  participate in the comparison.

### Security
- WebSocket frame size limits are enforced during receipt on primary and
  proxy connections. Oversized frames close only the offending connection.
- ZIP updates cap inflation before allocating output, validate directory and
  payload bounds, and reject unsafe or duplicate paths before writing files.
- Release inputs and signing secrets are passed as environment data rather
  than embedded in shell source. Signing keys use private temporary files
  with cleanup even when packaging fails.
- Version bump helpers reject malformed versions before changing files;
  Prepare Release now audits dependencies before creating its commit/tag.

## 6.2.1

### Fixed
- Bridge Check and Fix recognize an AutoDOM process listening on the configured
  port even when its lock file is missing. A working bridge is no longer
  incorrectly reported as a non-AutoDOM process.

## 6.1.0

### Added
- **Vision fallback for self-heal.** When locators, heuristics and the text
  model all fail to find a moved element, AutoDOM screenshots the page with
  numbered boxes on every on-screen control and asks your direct AI provider
  (needs a vision-capable model) which box fulfils the step. The boxes are
  removed again immediately. `vision: false` turns it off.
- **Dry run.** `workflow_run { mode: "dry" }` / `/replay <name> dry` checks
  that every step's target can be found without clicking or typing, and says
  what would self-heal. It checks up to the first step that could change the
  page (`checkAll: true` goes on best-effort).
- **Undo.** `run_undo` / `/undo` reverses what a run changed where that is
  safe: typed values, selects and checkboxes, storage keys and cookies the run
  added (same site only), and optionally navigation. Clicks and submitted
  forms are reported as not undoable. Undo data is RAM-only, for the last 20
  runs.
- **Parallel runs.** `workflow_run_many` runs workflows side by side, each in
  its own background tab (up to 5 at once, 20 per batch), with one combined
  report, `run_get { batchId }` and `run_cancel { batchId }`.
  `workflow_run { newTab: true }` runs one in a fresh tab.
- **MCP App viewer.** `run_report_view` and `workflow_view` render an
  interactive report in hosts that support MCP Apps (`ui://autodom/viewer.html`):
  step timeline, strategy and heal chips, page diffs, failure screenshot, and
  buttons to preview an undo or dry-check the workflow. Other hosts get a text
  summary.
- `run_list` now includes each run's `mode` and `batchId`.

### Changed
- **Take over button redesigned.** It is now a small, translucent icon beside
  the MCP badge that expands to "Take over" only on hover or keyboard focus,
  so it no longer sits over page content. While you are in control it becomes
  a calm, near-opaque "In control · Hand back" pill that stays readable on any
  page. It follows light/dark mode, can be dragged out of the way (the
  position is remembered), and lives in a closed shadow root so page styles
  cannot change it.
- Run statistics are updated one run at a time, so many runs of the same
  workflow in parallel no longer lose counts.
- A run that opens its own tab now closes it itself (scheduled runs behave as
  before).
- The public MCP inventory grows from 127 to 131 tools.

---

## 6.0.0

### Added
- **Teach a task, replay it without an LLM.** A new workflow engine replaces
  the old one-slot macro recorder. `/teach` in the chat panel (or
  `workflow_record_start` / `workflow_record_stop`) records clicks, typing,
  selects, checkboxes, Enter/Escape and navigations, whether you or the agent
  drive the page.
  - Every target is stored as a locator bundle: test id, id, name, role and
    accessible name, label, placeholder, text, CSS, XPath, position and the
    shadow-DOM path. Auto-generated ids are ignored.
  - Typed values become `{{variables}}`. Password-like fields become secret
    variables and are never stored.
  - `workflow_run` / `/replay` resolves each step from the most to the least
    stable locator.
  - **Self-heal:** when the page changed, a heuristic matcher (and, if one
    is configured, your direct AI provider) picks the element, and the
    healed locator is saved so the next run is deterministic again.
  - Run reports show the strategy used, any heals, before/after page diffs
    (URL, content, storage and cookie keys) and a screenshot on failure.
  - `workflow_export` produces a Playwright test (`getByRole` / `getByTestId`,
    variables from `AUTODOM_*` environment variables), a readable Markdown
    routine that can be imported again, or JSON. Saved workflows are mirrored
    to `~/.autodom/workflows/`.
  - New tools: `workflow_record_start`, `workflow_record_stop`,
    `workflow_save`, `workflow_list`, `workflow_get`, `workflow_delete`,
    `workflow_run`, `workflow_export`, `workflow_from_recording`,
    `run_list`, `run_get`, `run_cancel`.
- **Scheduled runs.** `schedule_create` runs a workflow (or, with a direct AI
  provider, a prompt) every N minutes, daily or weekly in a background
  AutoDOM tab. Failures raise a desktop notification. A run missed while the
  browser was closed fires once at the next start-up. Also
  `schedule_list`, `schedule_update` and `schedule_delete`, plus `/schedules`
  and `/runs` in the chat panel.
- **Saved shortcuts:** `/shortcut add <name> <prompt>` turns a prompt into its
  own `/<name>` command.
- **Compact snapshots with refs.** `take_snapshot { mode: "interactive" }`
  lists only actionable elements, one line each (`@e5 button "Sign in"`), as
  plain text. `click`, `type_text`, `hover`, `select_option` and
  `press_key` accept `ref: "@e5"`. `browser_snapshot` defaults to this mode
  when it has no target, and the `browser_*` aliases accept a Playwright-MCP
  `ref`.
- **WebMCP:** `webmcp_list_tools` and `webmcp_call_tool` call tools a site
  registered through `document.modelContext` (Chrome origin trial 149–156).
- **Approval rules:** `/rules add deny|ask|allow <site> [write|destructive|any]`.
  Agents can read the rules (`approval_rules`) but cannot change them. An
  `ask` rule holds the call for `confirm_action`, or, for MCP 2026-07-28
  clients that support elicitation, asks inline via `inputRequired` with a
  signed, single-use approval. Confirm mode uses the same inline prompt.
- **Take over / Hand back** button on the session border. It pauses workflow
  runs on that tab and defers agent calls with `USER_TAKEOVER` until you hand
  back.
- **Audit log:** write and destructive calls are appended to
  `~/.autodom/audit/YYYY-MM-DD.jsonl` with secrets redacted, and are
  searchable with `audit_query`. Set `AUTODOM_AUDIT=0` to turn it off or
  `=all` to include reads.
- New `notifications` permission, used for scheduled-run alerts. Chrome
  shows no prompt for it.

### Changed
- The chat panel's record button now records a workflow instead of a macro.
  The old `macro_*` agent tools are unchanged.
- The public MCP inventory grows from 107 to 127 tools.

---

## 5.4.1

### Fixed
- **Fix did nothing for bridges from before 5.4.0.** They cannot restart
  themselves, and Fix (and `setup.sh`) only reaped orphans and zombies, so the
  old primary was kept ("a live primary already owns the port") and the
  version warning never cleared. Bridge check now lists them under *Old
  bridges*, and Fix / `setup.sh` (`native-host --upgrade`) restart them onto
  the installed files. Only Fix and `setup.sh` do this, never the background
  watcher, because stopping an IDE's bridge drops that IDE's MCP connection
  until it reconnects. Bridges from 5.4.0 on restart themselves and are never
  killed.
- Plain `flush` still leaves working bridges alone; `--upgrade` is opt-in.

---

## 5.4.0

### Added
- **The server now updates and restarts itself — no more `setup.sh` after an
  update.** Two gaps used to leave the bridge on old code after the extension
  had updated: running bridges were never restarted onto new files, and a
  share-bundle install only ever replaced `extension/`, never `server/`.
  - **Restart in place.** A bridge that finds a newer `server/` on disk (an
    update landed, `git pull`, a self-update) waits until it is idle, starts a
    fresh process from the new files, and stays behind as a relay for the
    IDE's pipes. The IDE keeps the same PID and the same open connection, the
    MCP handshake is replayed to the new process, and the client id (so the
    AutoDOM tab group and pins) carries over. Detached `--bridge-only`
    daemons respawn themselves. A new version is used only after it has been
    on disk a moment and passes a syntax and dependency check, so a
    half-written update never takes a working bridge down.
  - **Server self-update.** Releases now publish `autodom-<version>-share.zip`
    (server + extension) with a SHA-256 in `updates.json`. When the extension
    is ahead of the server it is talking to (Chrome updated it, or a clone
    moved to a new tag), the bridge downloads the bundle, verifies it,
    installs dependencies *before* anything goes live (reusing `node_modules`
    when the lockfile is unchanged), swaps `server/` atomically with rollback,
    and restarts. Managed installs update the server without asking, as they
    already do for the extension; unpacked installs follow the "Auto-apply
    updates" switch. The extension is reloaded only when its own files
    changed.
  - **Bridge check / Fix.** Bridge check now says exactly what is wrong ("server
    files are v5.4.0 but this process still runs v5.3.0") instead of "run
    setup.sh", and Fix brings the server up to date and restarts stale
    bridges, including other IDEs'.
  - Opt-outs: `AUTODOM_AUTO_RESTART=0`, `AUTODOM_SERVER_SELF_UPDATE=0`.
- Bridge status reports `diskVersion` and `staleOnDisk`.

### Fixed
- The extension's port probe logged `WebSocket connection to
  'ws://127.0.0.1:9878/' failed: ERR_CONNECTION_REFUSED` into the Errors page
  every 30 s while the bridge was down. It now uses a plain HTTP request (a
  refused one is not recorded as an extension error), waits for three failed
  connects, and runs at most every 5 minutes.
- The bridge reaper no longer treats the relay left by an in-place restart as
  a zombie.

### Note for existing installs
Bridges older than this release cannot restart or update themselves, so the
move to this version needs one manual step: get the new files (`git pull`, or
unzip the new share bundle over the old folder and run `./setup.sh`) and
restart the MCP server in your IDE. From then on updates apply on their own.

---

## 5.3.0

### Added
- **Tab-group isolation.** AutoDOM now works in its own "AutoDOM" browser tab
  group and no longer takes over the tab you are using. Before, tools such as
  `switch_tab`, `open_new_tab`, `wait_for_new_tab` and `switch_to_popup` moved
  the browser's focus, and with no pin the agent acted on whatever tab was
  active, so you and the agent could not work in the same browser at once.
  - `navigate` and `open_new_tab` open background tabs inside the group.
    Nothing is activated or focused.
  - A tab of yours is touched only when the agent adopts it explicitly with
    `pin_tab {tabId}` (or `switch_tab {tabId}`). It is moved into the group.
  - New `finish_session` tool. It closes the tabs AutoDOM opened, removes the
    group, and puts adopted tabs back at their original window, position and
    group. It also runs by itself when the IDE disconnects, when the bridge
    stops (after a 30 s reconnect grace), and after 5 minutes without tool
    calls.
  - `list_tabs` lists only the AutoDOM group by default; `all:true` also shows
    your tabs (read-only). `switch_tab` takes `focus:true`, `close_tab` takes
    `force:true`, and `pin_tab` takes `adoptActive:true`.
  - Screenshots of a background tab use the DevTools protocol, and
    `set_viewport` emulates the viewport instead of resizing your window.
  - Turn it off in the popup ("Work in a separate AutoDOM tab group") or per
    bridge with `AUTODOM_ISOLATION=0`. `AUTODOM_ISOLATION_IDLE_MS` sets the
    idle timeout. Requests typed into the in-page chat panel still act on the
    page you are looking at.
- New `tabGroups` extension permission.

### Changed
- With isolation on, a tab-bound tool called before AutoDOM has a tab returns
  `NO_AUTODOM_TAB` instead of silently using your active tab. Agents that
  relied on "work on the page I have open" now call `pin_tab` (with `tabId` or
  `adoptActive:true`) first.

---

## 5.2.2

- Version bump only. The code is the same as 5.2.1.

---

## 5.2.1

### Fixed
- `setup.sh` failed its handshake check ("timed out after 8000ms waiting
  for tools/call") whenever other IDEs' bridges already held the port. The
  election plus `autodom_diagnostics` could not finish in 8 s. The installers
  now allow 20 s, and `autodom_diagnostics` waits at most 3 s for the
  extension instead of the full tool timeout.
- A live primary could end up with no lock file, so no new instance could
  read its token and every later IDE session went `degraded`. A peer deleted
  the dead predecessor's lock just after the new primary wrote its own. The
  primary now re-asserts its lock file every 5 s.
- `setup.sh` step 2 no longer kills the live primary (which set off that
  race). It runs the same reaper as the extension's Fix, keeping the primary
  and joined proxies and stopping only orphans and zombies.

---

## 5.2.0

### Added
- **Bridge check / Fix** in the popup's Status tab. Check reports the bridge
  helper, the primary server, stale AutoDOM processes, the extension ↔ bridge
  link, the port, the bridge's role and version, and the service-worker
  keepalive. Fix reaps stale servers, starts a fresh bridge when none owns the
  port, and reconnects. It runs on its own when the bridge drops.
- `com.autodom.bridge` native-messaging helper (`server/native-host.js`).
  `setup.sh` and `setup.ps1` register it per user, with no admin needed,
  through `scripts/native-host-install.mjs`. It is what lets Fix kill and
  start servers without a terminal. The extension asks for `nativeMessaging`
  as an optional permission on the first Fix click, so updating does not
  disable the extension over a new permission warning.
- `node server/index.js --bridge-only`: a detached primary with no stdio
  client. IDE-spawned instances join it as proxies. It exits after 10 minutes
  with neither an extension nor a proxy connected.
- The primary now knows its proxies. Proxies send `PROXY_HELLO`, and a
  `BRIDGE_STATUS` WebSocket message returns the pid, role, version and proxy
  list. `/health` now includes the role, pid and version.

### Fixed
- The bridge no longer stays down after Chrome suspends the MV3 service
  worker. Reconnect backoff lived on `setTimeout`, which dies with the worker.
  A 30 s `chrome.alarms` watchdog now re-kicks the connection. A Connect click
  also survives worker restarts, not just the auto-connect toggle. The
  offscreen keepalive is on by default while the bridge should run.
- Stale servers piled up. A `DEGRADED` instance with a live IDE parent was
  never reaped. The reaper (`server/bridge-reaper.js`) keeps the primary, the
  port owner and joined proxies. It kills orphans, and gives other instances a
  `SIGUSR2` nudge to rejoin before killing them.
- On macOS, `setup.sh` deleted `/tmp/autodom-bridge-<port>.json`, but the
  server writes the lock file under `$TMPDIR`. The stale lock was never
  cleared.
- `setup.sh` now uses `scripts/mcp-selftest.mjs` for its handshake check,
  like `setup.ps1`.

---

## 5.1.0

### Fixed
- The MCP server would not reliably auto-initiate, and restarting it from
  IntelliJ AI Assistant or GitHub Copilot MCP did nothing. Startup awaited
  stale-process cleanup *and* the WebSocket port election before attaching
  the stdio transport, so until both finished nothing read stdin and the
  client's `initialize` sat unread in the pipe. With the port free that was
  ~100ms — which is why Claude Code, usually the first client to start,
  always worked. With the port contended it was 5-11 seconds, past both
  hosts' handshake deadline. The stdio transport now comes up first and
  unconditionally; the bridge link is established in the background.
- A restart could hang the client forever. `setupProxyClient` and
  `tryRecoverSecondaryAsPrimary` called each other with no attempt cap and
  no backoff, and because the startup path awaited that promise chain, the
  stdio transport was never attached at all. The scenario was routine: the
  host SIGKILLs the launcher, the surviving grandchild keeps port 9876
  bound, and the replacement instance spins on it. Election is now a
  bounded state machine — a bind retry ladder (~4s, covering the departing
  instance's 3s hard-exit watchdog), at most three rounds, and recovery
  that is serialized and rate-capped instead of recursive.
- A failed election used to report success. `startWebSocketServer()`
  resolved through `.finally(resolve)` whether or not anything worked, so
  the server could come up owning neither the port nor a proxy link:
  `tools/list` answered normally and every single tool call returned
  "Chrome extension is not connected" — a bridge problem reported as a
  browser problem. There is now an explicit degraded state whose error
  names the port, the actual cause, and the `--stop` remedy, and
  `autodom_diagnostics` reports the real role.
- Tool calls arriving during startup took the primary path and produced the
  same misleading extension error, because the role defaulted to primary
  before anything had been decided. They now wait for the election to
  settle, and say so if it does not.
- A WebSocket server error after successful binding had no listener at all
  (`wss.once("error")` was consumed by the bind attempt). It fell through to
  the keep-alive `uncaughtException` hook, leaving a live process with a
  silently dead WebSocket server. A persistent handler now triggers recovery.
- `resources/list`, `resources/templates/list` and `prompts/list` answered
  `-32601`. That is spec-legal for an unadvertised capability, but some
  JetBrains AI Assistant builds treat a `-32601` on a startup probe as a
  fatal handshake error rather than "unsupported". Empty `resources` and
  `prompts` capabilities are now declared so those methods return empty
  lists, and `tools.listChanged` is advertised `false` to match reality —
  nothing ever emitted that notification.
- Every one of the 106 tool schemas shipped a top-level `$schema` keyword
  that zod stamps on conversion — ~5.8KB of dead weight, and some clients
  run incoming schemas through a sanitizer that rejects or mangles a draft
  it does not recognize. `tools/list` is now built without it.
- The pre-startup zombie scan matched every AutoDOM bridge on the machine
  and could SIGTERM/SIGKILL a healthy one serving a different port. It is
  now scoped to the port this instance is actually starting on.
- SIGHUP killed the bridge. The code deliberately left it unhandled on the
  belief that Node ignores SIGHUP when stdin is a pipe; it does not, the
  default action terminates — and `cli.js` forwarded SIGHUP into the child
  itself. macOS sends it on benign terminal and process-group changes, so a
  perfectly valid stdio pipe surfaced in the IDE as "Transport closed".
  SIGHUP is now explicitly ignored, and no longer forwarded.
- `--port=9877` was silently ignored by both entry points, which parsed only
  the space-separated form, so the server bound the default port instead and
  then collided with whatever already owned it. Both forms now work.
- `cli.js` could block for up to 60 seconds running `npm install` before the
  server process existed, which an MCP client sees as a dead server rather
  than a slow one. It now auto-installs only when a human is watching (stdin
  is a TTY) and otherwise fails immediately with the command to run.
- An orphaned bridge held the port for up to 15 seconds after its launcher
  died — exactly the window that forced the next client down the slow path.
  The liveness check now runs every 3 seconds, and because `cli.js` spawns
  the server rather than exec-replacing itself (Node cannot), the launcher's
  PID is passed down so the child notices a SIGKILLed launcher even after
  being reparented.
- `setup.ps1` had no JetBrains branch at all, so Windows IntelliJ AI
  Assistant users got zero configuration from the installer. The XML upsert
  now lives in `scripts/jetbrains-mcp-upsert.mjs`, shared with `setup.sh`,
  and the PowerShell installer registers every JetBrains IDE it finds.
- Both installers killed whatever held the target port without identifying
  it first, and `setup.sh` did it with a `kill` on a multi-line PID string
  that simply failed when there was more than one listener. Each holder is
  now identified, only AutoDOM processes are signalled, and the lock file is
  cleared only once the port is actually free — deleting a live primary's
  lock file stranded its auth token and broke every secondary's handshake.
- `setup.ps1` verified the server by feeding it invalid JSON-RPC and
  grepping its stderr banner, which passed even when the instance never
  became primary. Both installers now share `scripts/mcp-selftest.mjs`,
  which performs a real handshake and asserts the elected role.

---

## 5.0.2

### Fixed
- Copying the chat surface no longer picks up the UI. Select-all in the side
  panel (or on a host page with the panel open) swept in the header, status
  badge, page-context bar, welcome copy, suggestion chips, quick-action
  labels, keyboard hints, the footer legend, and the entire quick-prompt
  overlay, so a pasted conversation was mostly button text with the actual
  turns buried inside it. The panel and overlay roots now opt out of
  selection and only real content opts back in: message bodies, tool-result
  payloads, tool-card bodies, the page-context line, and form fields.
- The closed in-page panel and the dismissed quick-prompt overlay were hidden
  with `transform` / `opacity` alone, which leaves an element laid out — still
  selectable, still reachable with Tab, and still exposed to assistive tech as
  a live dialog. Both now leave the flow via `visibility`, with the flip
  delayed on the way out so the slide and fade still play. The side panel pins
  itself visible, since there the panel is the window.
- `closePanel()` is a no-op in the side panel. Esc and the MCP-disconnect
  auto-close both called it, which left the surface fully on screen (the
  side-panel overrides pin its transform) while the state machine believed it
  was shut: status polling stopped, the "chat panel will close" notice never
  came true, and the next toggle re-opened an already-visible panel.
- `/click` with no argument, and a bare `click ` in natural language, routed to
  `click_by_index` with `index: NaN` instead of falling through to the text
  matcher — `!isNaN("")` is true because `Number("")` is `0`. Both now require
  an explicit run of digits, and every `parseInt` in the command parsers passes
  radix 10.
- The chat and popup toasts stopped toggling `aria-hidden` on their
  `role="status"` live regions. Flipping a live region in and out of the
  accessibility tree announces unreliably — the text is set before the region
  re-enters it — and the faded-out string stayed parked in the DOM for the next
  select-all. They clear their text on hide instead.

---

## 5.0.1

### Fixed
- Unpacked installs can auto-update again. Since 4.3.0 the bridge refused any
  install root containing `.git`, which is every `git clone` install — the
  documented consumer path. It now classifies the root instead: a clean clone
  of the official repository is moved to the release tag with
  `git fetch --tags` + `git checkout v<X.Y.Z>` (updating `extension/` and
  `server/` together), a share bundle takes the existing verified-ZIP path, and
  a clone with uncommitted tracked changes or a different `origin` is refused
  with a specific reason. Untracked files no longer block an update and are
  never destroyed.
- The popup's ↻ button starts the bridge update on the first click for unpacked
  installs. It previously needed two: the first click only painted the
  "found" state.
- Updates now apply with no clicks at all when *Auto-apply updates* is on. The
  service worker starts the bridge update itself once a newer release is
  published, gated on a live bridge, a development install, no active agent
  run, and the existing retry cooldown. The toggle was previously inert for
  unpacked installs, which never receive a pending CRX.
- Unpacked installs no longer see managed-policy advice when an update needs
  attention; the notice reports what the bridge actually said.
- Replaced `extract-zip` with a dependency-free ZIP extractor. `extract-zip`
  2.0.1 (via unmaintained `fd-slicer`) hangs on Node >= 24 for any entry larger
  than one stream chunk, which silently broke share-bundle updates — the
  release archive stalls on `background/service-worker.js`. The replacement
  rejects path traversal, absolute names, symlinks, ZIP64, unsupported
  compression, and size/payload mismatches, and its output is byte-identical to
  system `unzip`.

### Tests
- Added coverage for install-root classification, tag checkout argv, the
  zero-click auto-update gates, first-click bridge start, and the ZIP
  extractor's adversarial cases.
- Verified all three update paths end to end against the live update channel:
  dirty-clone refusal, clean-clone Git update, and share-bundle ZIP update,
  each driven through the real bridge WebSocket.

---

## 5.0.0

### Changed
- Replaced FastMCP with the official Model Context Protocol TypeScript SDK v2.
- Added native MCP `2026-07-28` negotiation over stdio and an optional
  stateless Streamable HTTP endpoint at `/mcp`.
- Removed the legacy `/sse` and `/message` transport endpoints. The old
  `--sse-port` option remains as an alias for `--mcp-http-port`, but serves the
  new stateless `/mcp` endpoint.
- Replaced unsolicited IDE sampling with explicit `get_pending_chat_requests`
  and `respond_to_chat` tool handoff, matching the stateless protocol model.

### Improved
- Added public 60-second cache hints for `server/discover` and `tools/list`.
- Added localhost Host validation, extension/loopback Origin validation, and
  MCP `2026-07-28` CORS headers for the optional HTTP transport.
- Updated macOS/Linux and Windows setup dependency checks for official MCP SDK
  packages.

### Tests
- Migrated reconnect, proxy, concurrency, end-to-end, and setup verification
  flows to stateless per-request metadata.
- Verified modern stdio and Streamable HTTP negotiation at `2026-07-28`, all
  106 public tools, sessionless HTTP, cache hints, and the dependency audit.

---

## 4.3.0

### Added
- Added sticky-tab restriction and the public tools `double_click`,
  `middle_click`, `force_click`, `click_at_coordinates`, `key_down`, `key_up`,
  `get_bounding_box`, `get_computed_style`, `set_geolocation`,
  `delete_cookie`, `clear_cookies`, `print_to_pdf`, and `emulate_media`.
- Added explicit update lifecycle diagnostics covering discovery, runtime
  availability, pending-package receipt, apply attempts, install type, browser
  family, bridge state, and bounded blocked/failure reasons.
- Added canonical public tool-contract tests covering all 106 registrations,
  descriptions, schemas, handlers, uniqueness, and stale count copy.

### Fixed
- Separated published-manifest discovery from Chromium's downloaded
  `onUpdateAvailable` signal. Reload attempts are persisted and bounded; an
  ineffective reload becomes a truthful `blocked` state instead of an endless
  update/restart loop.
- Preserved unpacked share-bundle updates through the bridge while refusing to
  overwrite Git worktrees, which now receive exact `git pull` + Reload steps.
- Replaced `update.sh`'s unchecked in-place unzip with checksummed
  `updates.json`, a 50 MiB limit, staged validation, atomic replacement, and
  rollback.
- Propagated elevated Windows policy-installer failures and verified generated
  plist, JSON, and registry values after writing.

### Improved
- Upgraded FastMCP from 4.5.0 to 4.12.1 and resolved patched Hono, MCP SDK,
  `body-parser`, and `fast-uri` versions; `npm audit` reports zero
  vulnerabilities.
- Corrected managed-browser claims: Chrome/Edge require active vendor policy,
  Brave remains best-effort, and Arc/Ulaa/other Chromium browsers use the
  unpacked/manual path unless vendor support is verified separately.
- Pinned GitHub Actions and CRX release tooling to reviewed immutable versions.
- Split update-check orchestration into focused helpers, reducing measured
  `runUpdateCheck` cyclomatic complexity from 79 to 31 without changing test
  behavior.
- Removed hardcoded `70`/`70+` tool-count copy and corrected stale Node 18
  updater guidance.
- Hardened direct-provider context, WebSocket origin/auth handling, debugger
  tracking, destructive-tool tiers, cache feedback, and Security-tab escaping.

### Tests
- Added update lifecycle, policy installer, release workflow, updater
  integrity, and public tool-contract regression coverage.
- Verified FastMCP stdio, WebSocket auth, reconnect, proxy reconnect,
  concurrent multi-IDE traffic, and end-to-end tool calls.

---

## 4.2.1

### Fixed — update channel and updater integrity
- Release publishing now uploads and verifies CRX/ZIP assets before changing
  `updates.xml`, preventing manifests from pointing at missing release files.
- Added checksummed-channel `updates.json` metadata with SHA-256 artifact pins.
- Unpacked share updates now stream to disk, enforce a size limit, verify the
  digest and manifest, stage cross-platform extraction, and install atomically
  with rollback. Git worktrees are never overwritten.
- Periodic-update preference now remains respected after extension updates,
  and automatic reload waits until active agent work finishes.

### Improved — runtime speed and MCP compatibility
- Upgraded FastMCP 4, Zod 4, and ws 8; MCP server version now matches package
  version and unused roots negotiation is disabled.
- Raised bridge runtime floor to Node 20.19+, Node 22.12+, or Node 23+ because
  FastMCP 4 dependencies no longer support Node 18 or Node 21.
- Reduced `get_dom_state` subtree scans and repeated layout reads, standardized
  its 60-element default, clamped expensive inputs, and added opt-in scan
  diagnostics.

### Fixed — Multi-IDE bridge reliability ("secondary server can't reach primary")
- **Pre-startup cleanup no longer kills healthy sibling bridges.** During concurrent startup or an MCP restart, a newly launched instance could terminate another IDE's running bridge, orphaning every secondary that proxied through it. Root causes removed:
  - `phase1` only reclaimed the port from a listener whose **parent process name** matched a hardcoded IDE regex; bridges launched from terminals, `npx`, wrappers, or unrecognized IDEs were SIGKILLed. It now keeps any bridge whose **launching parent is still alive** (proxy mode) and only stops genuinely orphaned ones.
  - `phase1` also SIGKILLed any port holder it could not positively identify as its own bridge. It now never kills unidentified processes — it falls through to proxy mode / `EADDRINUSE` instead, so a false identification can no longer take down a user's process.
  - `phase3` zombie scan dropped the `CPU>50%` heuristic (startup spikes were false positives) and the "parent is not an IDE → kill" heuristic; it now reaps only truly orphaned bridges (parent dead / `PPID=1`) and never the lock-file owner.
  - `isBridgeProcess` now recognizes siblings launched with a **relative** script path (`node index.js`) by resolving the script argument against the process's working directory, instead of only matching the absolute server path.
- **Secondary tool calls now absorb a transient extension drop.** `_handleInternalProxyCall` (the primary's handler for proxied calls) waited zero time for the Chrome extension: closing/reopening the browser or a service-worker recycle made a secondary IDE hard-fail with "Chrome extension is not connected," even though the primary's own tool path waited it out. It now awaits `_waitForExtensionReady()` (the `RECONNECT_GRACE_MS` window) before erroring, and guards the result send against a closed secondary socket.

### Tests
- New `server/test/test-proxy-reconnect.cjs` — a secondary's proxied call survives an extension drop + reconnect within the grace window.
- `server/test/test-concurrency.cjs` now passes deterministically (previously failed ~50% of runs due to siblings killing each other at startup).

## 4.1.0

### Added — Media, image and recorder tools
- **`media_list`** — Enumerate `<video>` and `<audio>` elements on the active page with state (currentTime, paused, duration, dimensions, mute/volume, indexes).
- **`media_control`** — Play / pause / toggle / seek (`seekTo`, `seekBy`), set `playbackRate`, volume, mute / unmute, enter fullscreen or picture-in-picture. Addresses the previous inability to drive HTML5 video players.
- **`media_get_captions`** — Read active `TextTrack` cues; falls back to scraping YouTube DOM caption segments when no programmatic tracks are exposed.
- **`media_capture_frame`** — Grab the current `<video>` frame as a base64 PNG/JPEG dataURL.
- **`media_sample_frames`** — Sample N evenly-spaced frames between two timestamps (pauses, seeks, captures, restores play state) for vision-model summarisation.
- **`image_list`** — Enumerate `<img>` elements with src, alt, natural dimensions and bounding box.
- **`image_get_data`** — Fetch a page image's bytes as a base64 dataURL (fetch with credentials, canvas fallback). Reports clear CORS errors for cross-origin images without CORS headers.
- **`macro_record_start` / `macro_record_stop` / `macro_replay`** — Record user-style interactions on the active tab (clicks, inputs, key presses, scroll) and replay them at adjustable speed.
- **`tab_recording_start` / `tab_recording_stop` / `tab_recording_status`** — Record the active tab to a WebM video via `chrome.tabCapture` + `MediaRecorder` running inside the offscreen document. Stop returns an `objectUrl` that the chat panel downloads via `chrome.downloads`.

### Added — Chat panel UI
- Toolbar quick-actions for **List media**, **Describe images** (auto-attaches up to 4 page images to the next vision-model turn), **Record tab** (toggling WebM capture with a pulsing red ring), and **Record macro** (toggling JSON capture saved to `chrome.storage.local`).

### Changed
- `extension/manifest.json` declares `tabCapture` as an **optional** permission (`optional_permissions`). It is requested at runtime — via the popup's "Enable tab recording" button — so adding the tab recorder never forces a disable-on-update re-authorization prompt for existing installs. `tab_recording_start` checks the grant with `chrome.permissions.contains` and returns an actionable error when it is missing.
- `extension/offscreen.html` / `offscreen.js` now host the MediaRecorder in addition to the existing keepalive heartbeat; the SW relays recorder messages tagged with `__autodom_recorder: true`.
- `action-gate.js` classifies the new tools: reads (`media_list`, `media_get_captions`, `media_capture_frame`, `media_sample_frames`, `image_list`, `image_get_data`, `macro_record_stop`, `tab_recording_status`) are safe-read; recorders (`macro_record_start`, `macro_replay`, `tab_recording_start`, `tab_recording_stop`) are destructive and always confirm. `media_control` falls through to mutating.

### Tests
- New `tests/media-tools.test.mjs` covering catalog/tiers shape, handler surface, and the macro install/stop helper.
- Extended `tests/action-gate.test.mjs` with classification assertions for every new tool.

---

## [4.0.3] — 2026-05-20

### Fixed
- Fixed Ollama model routing on MCP bridge path so selected popup model is forwarded as `ollamaModel` (prevents fallback to missing `llama3.2`).
- Fixed stale chat model override handling so incompatible/old overrides no longer bypass active provider model.
- Fixed Ollama base URL normalization across popup, service worker, and provider client (`/api/tags`/`/api/chat` suffixes are stripped safely).

### Improved
- Added clearer Ollama 4xx diagnostics in chat errors, including request context for faster debugging.
- Added explicit 403 guidance for browser-origin blocks and `OLLAMA_ORIGINS` setup.
- Preferred local Ollama models in model list and guarded against `:cloud` tags in direct local path.

---

## [3.0.8] — 2026-05-06

### Improved
- Removed the beta Scripts surface from popup settings and simplified popup initialization for lower UI overhead.
- Removed legacy script-runner message paths (`RUN_AUTOMATION_SCRIPT` / `VALIDATE_AUTOMATION_SCRIPT`) from the extension bridge and service worker.

### Fixed
- Cleaned stale script/beta references and related dead code in popup, service worker, and server bridge logic.

---

## [3.0.7] — 2025-05-05

### Fixed
- Improved visibility checks in `waitForElement` tool to handle edge cases more reliably.

---

## [3.0.6] — 2025-05-04

### Improved
- Optimized status polling and shadow DOM traversal for better performance.
- Added cancellable timer for MCP inactive auto-close.
- Added error handling and availability checks for Chrome built-in AI.

### Fixed
- Chat panel reliability improvements.

---

## [3.0.5] — 2025-05-02

### Added
- **Playwright compatibility tools** — 18 `browser_*` aliases (`browser_snapshot`, `browser_click`, `browser_type`, `browser_navigate`, etc.) so agents built for Playwright MCP work with AutoDOM out of the box.
- Chrome built-in AI summarization and prompt support.
- Offscreen keepalive toggle and status command for long-running sessions.

### Improved
- Enhanced tool classification and tiering with parameter awareness.
- CLI performance tuning with configurable limits for turns, results, and history size.

---

## [3.0.4] — 2025-04-30

### Added
- Prepare-release GitHub Actions workflow for version bumping and tagging.
- Deferred rendering and scroll handling improvements in the chat panel.

### Improved
- Externalized chat panel CSS for improved performance.

---

## [3.0.2] — 2025-04-29

### Added
- Completion sound setting for the chat panel.
- Side panel toggle support.

### Improved
- Settings overlay handling in the popup.

---

## [3.0.1] — 2025-04-29

### Improved
- Update check logic with manifest preflight validation.
- Provider status handling and composer resize logic.

---

## [3.0.0] — 2025-04-29

### Added
- New tools for **iframe**, **shadow DOM**, and **canvas** interactions (`list_iframes`, `iframe_interact`, `list_shadow_roots`, `shadow_interact`, `deep_query`).
- Popup and window management tools (`list_popups`, `switch_to_popup`, `close_popup`, `wait_for_popup`).
- Chat request/response tools (`get_pending_chat_requests`, `respond_to_chat`).

### Removed
- Playwright/Node automation backends — AutoDOM is now 100 % browser-extension-native.

### Changed
- Documentation updated for the extension-only architecture.

---

## [2.2.9] — 2025-04-28

### Improved
- Refactored quick action prompts and added rich page analysis intent handling.
- CLI package installation support.
- Removed unused automation tools.

---

## [2.2.8] — 2025-04-27

### Added
- Auto-update functionality for extension updates.

---

## [2.2.7] — 2025-04-27

### Improved
- Refactored storage handling and runtime error suppression.

---

## [2.2.6] — 2025-04-26

### Added
- "Clear Tool Logs" functionality across client and server.

### Improved
- Refactored chat suggestions and added AI page query handling.

---

## [2.2.5] — 2025-04-25

### Improved
- Simplified GitHub Pages deployment in the release workflow.
- Version bump script for AutoDOM.

---

## [2.2.4] — 2025-04-24

### Improved
- Chat input expand button styles and behavior.

---

## [2.2.3] — 2025-04-24

### Improved
- CSP handling with fallback for code execution.
- Added iframe and shadow DOM interaction tools to agent capabilities.
- New browser automation tools and updates to existing ones.
- Revamped README for clarity and conciseness.

---

## [2.2.2] — 2025-04-23

### Changed
- Dropped Firefox/AMO support — Chrome-only distribution going forward.
- Embedded Chrome extension key in source manifest.

---

## [2.2.1] — 2025-04-22

### Added
- Update banner and expand button in the chat panel.
- Auto-update support for the extension lifecycle.

---

## [2.0.0] — 2025-04-20

### Added
- Initial public release.
- MCP bridge server with 50+ browser tools.
- In-page AI chat panel and inline overlay.
- Bring-your-own-provider support (OpenAI, Anthropic, Ollama).
- Zero-touch installer for macOS, Linux, and Windows.
- Enterprise silent-install policy templates.
- Manual script runner in the popup Scripts tab.
