# Session isolation: root cause and design

Status: approved and built. Sections 1 and 2 describe the code before it (line numbers: `main` at
`eb5b303`). Section 5 lists what differs from the design in sections 3 and 4.

## 1. Root cause

AutoDOM already isolates per **client id**. The client id is made once per **server process**
(`MY_CLIENT_ID`, `server/index.js:620`) and `frameClientId()` (`:742`) puts it on every
`TOOL_CALL`. Some desktop apps run **one** AutoDOM process for all their conversations. All
of them are therefore one client, with one pinned tab, one tab group and one `finish_session`.

How a call picks its tab today:

| Step | Where | What decides the tab |
|---|---|---|
| Conversation → app → server | one stdio connection | nothing says which conversation called |
| Server → extension | `frameClientId()` `server/index.js:742` | the process's client id |
| Extension admission | `_runBridgeTool` `service-worker.js:4805` | `_clientPins.get(clientId)`: one pin per client id |
| Tool | `getActiveTab(ctx)` `service-worker.js:8309` | that pin |

Each step of a `run_code` script reads the pin again. When another conversation navigates the tab,
the script goes on in the new page. Nothing checks that the page is still the one it started on.

### What identifies a session today

Only the process. Seen live on 2026-12-30: the first `list_tabs` a conversation ever made returned a
tab that another conversation of the same app owned.

An app may send an id of the conversation in a request's `_meta`. Not every app does, and
subagents of one conversation share it, so it can only help to find a session, never replace its id.

## 2. Evidence

Real extension and server from `main`, headless Chrome 159, throwaway profile, private port, two
local pages, broker mode off (the client id works the same way with it on). "One process" sends both conversations over one MCP connection, as such an app does.

| # | Run | Result |
|---|---|---|
| 1 | Two conversations, **one** process | B's first `list_tabs` shows A's tab. B navigates that same tab (the same tab id for both). A's script then changes B's page: `["#/dash/step1" … "#/dash/step5"]`, five changes. B reads `(empty: no such route #/dash/step1)` instead of `REPORT 42: 17 failed`. A's script reports `ok: true`. B's `finish_session` closes the tab and A gets `NO_AUTODOM_TAB`. |
| 2 | Control: same steps, one process **each** | Separate tabs, no hash changes on B's page, B reads the report every time, A still works after B finishes. |
| 3 | One session; its tab is navigated from outside mid-script | The script carries on in the new page and reports `ok: true`. |
| 4 | Extension reloaded while a session is active | `chrome.storage.session` loses the tab map, the tab stays open with no owner, the next call gets `NO_AUTODOM_TAB`. |
| 5 | Server process exits while a session is active | The session's tab is closed within 1 s; nothing is left to restore. |
| 6 | Confirm mode, one process | B's `cancel_action 1` cancels A's held call. B's `confirm_action 2` runs A's held call. |

Runs 1 and 2 differ only in the number of processes, which is what makes this the cause.

### Other shared state found

| State | Where | Effect |
|---|---|---|
| Held actions, numbered 1, 2, 3… | `pendingConfirmations` `server/index.js:767`, `:10709`, `:10759` | run 6 |
| Step snapshots by process | `stepTrail.*(MY_CLIENT_ID)` `:11549`, `:11637`, `:12611-12659` | one conversation reads or deletes another's |
| Recent errors and calls | `_toolErrorBuf` `:299`, `autodom_diagnostics` | shows other conversations' parameters |
| Session recording | `sessionRecording` `service-worker.js:3585` | one recording for everyone |
| Tab recorder | released by any `finish_session`, `:2139` | drops a finished recording made in the chat panel |
| Popup tools | `toolSwitchToPopup` `:17853`, `toolClosePopup` `:17887`, `toolWaitForPopup` `:17906` | no ownership check |
| `list_tabs {all:true}` | `:11007` | lists other sessions' tabs as if they were the user's |
| `adoptTab` | `tab-isolation.js:315` | no ownership check inside, so two sessions can adopt at the same moment |
| Error texts | `:2090`, `:11080` | print the other client's id |
| Bridge link lost for 30 s | `:411`, `releaseAll` | ends every session at once |

### Fallbacks to the active tab

`getActiveTab` without isolation (`:8309`), `pin_tab` without isolation (`:2079`), auto-pin
(`:4960`), and `isEnabled()` (`tab-isolation.js:67`), which returns false when the browser has no
tab groups and so turns all isolation off.

## 3. Design

### Session id

The server makes a random id, `ses_` + 16 hex characters, and sends it as the frame's `clientId`.
Everything the extension already keeps per client (pin, group, queue, step snapshots, undo) then
becomes per session, for every tool. The id does not depend on the process, so it survives a
server restart. The extension is the authority on which sessions exist.

| Call has | Result |
|---|---|
| `session`, known | runs in that session |
| `session`, unknown or ended | `SESSION_UNKNOWN`, with the reason; nothing runs |
| no `session`, but `task` | starts a new session, always, also with a conversation id in `_meta` |
| neither, no live session on this connection | starts a new session |
| neither, one or more live sessions | `SESSION_REQUIRED`; nothing runs |
| neither, but a trusted conversation id in `_meta` | that conversation's session while it has exactly one; with two or more `SESSION_REQUIRED` (parallel subagents share the id); with none it starts one |

The reply that starts a session ends with
`session: ses_… (pass session:"ses_…" on every later call)`.
Calls that never reach a browser tab (`code_api`, `use_tool` listings, `autodom_diagnostics`,
workflow and script files) need no session. Inner calls of `run_code`, `batch_actions` and
`use_tool` inherit it. The chat panel and scheduled scripts keep their own ids and are unchanged.

An error never contains another session's id: whoever has an id can act as that session.

### Schema change

Two optional string parameters on every tool except `code_api` and `recall`:

- `session`: "Session id from your first call"
- `task`: "First call only: 2-4 words naming the work; starts your session"

No existing parameter changes and no tool had either name before. Measured cost: 1,055 tokens on the
default 22-tool list (5,752 before, 6,807 after) and 6,834 on the full 138-tool list (27,794 before,
34,628 after), as `mcpClient.listing.approxTokens` in `autodom_diagnostics` counts them.

### Tabs

- Ownership is by session id and tab id. Titles are never used to look anything up.
- Without tab groups, ownership still applies; only the grouping is skipped.
- Group title: `task`, else `<site> · <last 4 of the id>`. A taken title gets ` (2)`, ` (3)`…
- A tab opened by a session's tab joins that session. Adopted tabs count as openers too.
- One holder per tab. The claim is made synchronously before the first `await`. Others get `TAB_IN_USE`.
- `pin_tab {tabId}` or `{adoptActive:true}` is the only way to take a user's tab. `switch_tab` no longer adopts.
- Within a session, calls run in order. Between sessions they run in parallel. Work that must bring a
  tab forward takes one browser-wide `focus` queue and restores the previous tab.

### Guard before every action

It runs in the shared runner once the call holds its tab, and before each batch and workflow step.

| Finding | Error |
|---|---|
| tab no longer exists | `TAB_CLOSED` |
| owned by nobody or by another session | `TAB_IN_USE` |
| dragged out of the group, or pinned, by the user | `TAB_MOVED`; the tab becomes the user's and is never closed by AutoDOM |
| navigated by something else | `TAB_NAVIGATED`, with the old and new address |

Navigation counts as the session's own when one of its navigating or acting tools is running or
ended less than 3 s before, and as the page's own when Chrome reports a client or server redirect.
Address bar, back/forward, reload and bookmark navigations are always "something else" unless the
running tool is the one that does exactly that. A same-document change with no own action counts as
"something else" only when the tab is visible, because nobody can click in a background tab.

These errors carry `stop: true`. A script or batch ends there even if it catches errors. The new
page becomes the expected one after the error is reported, so a following call can look at it.

### Lifetime

| Event | Behaviour |
|---|---|
| `finish_session` | stops that session's scripts, closes tabs it created, puts adopted tabs back |
| idle | released after 30 min (today 5) |
| server process gone | released after 2 min (today at once) |
| browser link lost | same 2 min, per session (today 30 s, everyone) |
| release while a call runs | waits for the call |
| release while the user is looking at an owned tab | that tab stays open, leaves the group and becomes the user's |
| extension reload | map restored from `chrome.storage.local`; each tab must still exist with the same group and site |
| browser start | map cleared; ids answer `SESSION_UNKNOWN (the browser was restarted)` |

### Limits

- Cookies, site storage, clipboard and downloads folder belong to the browser profile. Two sessions
  on one site share a login.
- A user action in the same 3 s as the session's own click cannot always be told apart from its result.
- JavaScript already running inside a page cannot be recalled; the script stops at its next call.
- `AUTODOM_ISOLATION=0` still turns all of this off, for people who choose it.

### Fit with the page-size fix

That fix is separate (`2026-12-30-tab-size-stays-real.md`). It needs three things from here: the
tab's holder (`clientOwning(tabId)`), an awaited hook that runs before a session's tabs are closed or
handed back (`onBeforeRelease`, Task 2), and one that runs for each tab that stays open, before it
moves (`onGiveBack`, in `handBack()`), so a size override and the debugger are gone on every way a
tab leaves a session.

## 4. Decisions

1. **Schema:** add optional `session` and `task` as above.
2. **Strictness:** the table in section 3, for every client. A script or client that
   makes one conversation and cannot pass an id sets `AUTODOM_SESSIONS=single`. Letting a
   client with one process per conversation omit the id was turned down: its parallel subagents
   could still collide.
3. **Timeouts:** idle 30 min, disconnected 2 min.
4. **`switch_tab` stops adopting** a user's tab; `pin_tab` is the one explicit way.
5. **Base branch:** `feat/firefox-support` at a commit, not `main`: it has the real-browser test
   harness this work needs and edits the same files.

## 5. What was built differently

- **A page the user opened is theirs.** Opened in a tab a session created, it makes the tab the
  user's: it leaves the group, is never closed or left by an agent, and the session is told once
  (`TAB_NAVIGATED`). Trusted input in the page decides, together with what Chrome reports. While the
  user has taken the tab over, or shows a workflow, what they open is the session's.
- **Approvals.** A held action belongs to one session. The question names that session's page, and
  the answer counts for that page only.
- **Files name a session by a tag**, 16 hex digits of the id's SHA-256, never by the id.
- **An update while conversations are open.** A server from before sessions that restarts in place
  onto a newer one keeps its client's tool list, which has no `session`. That process serves one shared
  session until the app starts it again.
- **`task` on a later call** starts another session, as designed. When it then finds no tab, the error
  says so.
