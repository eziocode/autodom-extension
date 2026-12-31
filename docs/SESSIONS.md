# Sessions and tabs

Every conversation gets its own session: its own background tabs, in a tab group named after the work. The
[README](../README.md#sessions) shows how an agent starts, uses and finishes one. This page has the rules.

- `task` always starts a new session, so it is sent once. Without a `task` the group is named after the
  first site.
- Every tool except `code_api` and `recall` takes `session` and `task`.
- A client that cannot pass an id, or that only ever has one conversation, can set
  `AUTODOM_SESSIONS=single`: one shared session per server process.
- An AI app that was running when AutoDOM was updated from a version without sessions stays in that mode
  until it is started again: its conversations keep the tool list they were given.
- In a browser without tab groups everything works the same, only without the group.

## Whose tab it is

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

## Errors

An error never names another session.

| Code | Meaning | What the agent does |
|---|---|---|
| `SESSION_REQUIRED` | No id was passed and there are live sessions | Pass `session`, or `task` to start a new one |
| `SESSION_UNKNOWN` | The session ended or never existed; the text says why | Start a new one with `task` |
| `TAB_IN_USE` | The tab is another session's, or yours | Use its own tab; `pin_tab` for one of yours, if you asked for it |
| `TAB_CLOSED` | The session's tab was closed | `navigate {url}` opens a new one |
| `TAB_MOVED` | You took the tab out of the group; it is yours now | Go on in a new tab |
| `TAB_NAVIGATED` | You opened a page in the tab; a tab the agent created is yours now | Go on in a new tab. In a tab you lent: look at the page, then call again |

A `TAB_` error stops a script, batch or workflow at once and says what changed.

## When a session ends

| Event | What happens |
|---|---|
| `finish_session` | The tabs the session created are closed and yours are given back. A tab with a page you opened stays open. A tab whose page asks "Leave this page?" is left to you and named in the reply |
| No call for 30 minutes | The same, except that a tab you are looking at stays open |
| The client is gone for 2 minutes | The same as for 30 idle minutes |
| The extension or the server restarts | Sessions are restored. One that cannot be answers `SESSION_UNKNOWN` |
| The browser restarts | Every session has ended: `SESSION_UNKNOWN` |

## Incognito and private windows

Needs the browser's permission ([INSTALL.md](../INSTALL.md#incognito-and-private-windows)). "Incognito" here
also means Firefox's private windows and Edge's InPrivate.

**Which window.** A session works in one kind of window, decided with its first tab:

| Situation | Window |
|---|---|
| The agent passes `incognito: true` with an `incognitoReason` ("user asked", or what needs it) | Incognito |
| It passes `incognito: false` | Normal, also when you are in incognito |
| It passes nothing | The kind of the window you used last when the session started. For incognito the reply says so |
| `pin_tab` on one of your tabs | That of the tab, also for the tabs it opens later, and after `unpin_tab` |

After that it stays. A change needs the other value and a reason, and opens a new tab. `navigate`,
`open_new_tab`, `browser_navigate` and `browser_tabs` take both parameters.

- An open incognito window is used, else one is opened behind yours. It closes with the session's last tab,
  unless you have a tab there.
- Everything on this page holds there too: a tab group of its own (one per kind of window), and no access to
  tabs of other sessions or to yours.
- The same rule holds for clients without a session id, with isolation off (there `navigate` without the
  parameters stays in the tab in front) and for AutoDOM's own chat. Only scheduled runs never follow you: they
  work in a normal window unless they ask for incognito themselves.
- Firefox with "Never remember history" has only private windows. If AutoDOM is allowed there, every session
  counts as incognito, and `incognito: false` cannot change that. Raw fetches then never send your login.
- **Logins:** all incognito windows share one set of cookies. Two sessions in incognito share their logins, and
  an incognito session shares yours from other open incognito windows. Nothing is copied to or from normal windows.
- The raw fetch tools (`fetch_page_source`, `browser_fetch_raw`, `verify_artifact_counts`) send no cookies there.

**What is saved: nothing.** What AutoDOM knows of such a tab is in memory only, so a session is over when
the extension restarts. The audit log has the time, the tool and "incognito". Undo works until then. There are
no step snapshots, and a finished `run_code` run is not kept in a file. Where AutoDOM does not know yet which
window a call belongs to (no answer from the browser, no session id, a server that has just started), it logs
the time, the tool, its tier and the decision only.

| Code | Meaning | What the agent does |
|---|---|---|
| `INCOGNITO_OFF` | You have not allowed it. Nothing was opened | Asks you, and names the setting |
| `INCOGNITO_REASON` | A reason is missing | Passes `incognitoReason` |
| `INCOGNITO_NOT_SAVED` | Workflows, recordings, schedules, shortcuts, scripts, site notes and exports without a file name are not kept | Names a file for a HAR, trace, PDF or export; for the rest uses a session in a normal window |
| `INCOGNITO_FAILED` | The browser gave no tab in the right kind of window. It was not used | Tries again |
| `INCOGNITO_LOST` | A client without session id had tabs there before a restart | Opens a page and says which window it wants |

**Your private tabs in lists.** With access allowed, every session sees title and address of your incognito
tabs in `list_tabs {all: true}`, `list_popups` and `autodom_diagnostics`, marked `incognito: true`, as it sees
your normal ones. It cannot act on them without `pin_tab`. AutoDOM does not write them down: see
[SECURITY.md](../SECURITY.md#incognito-windows).

A session that has worked in incognito counts as one to its end, also after it went back to a normal window.
For something to keep, start a new session.

## Limits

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

## Your tab keeps its size

AutoDOM works at the tab's real size and never resizes or un-maximises a browser
window. The size of the page changes only when a call asks for it (`set_viewport`,
`emulate {viewport}`), only in that session's own tab, and the real size returns with
`emulate {reset:true}` or when the session ends. In Firefox the tab sits in a small
window of its own meanwhile. A full-page screenshot enlarges the page for a moment and
puts it back.

AutoDOM cannot prevent one thing in Chromium browsers: while its debugger is attached to a tab,
Chrome shows a "started debugging this browser" bar in the window, which takes
about 56 px of height from every tab in it. It goes away a few seconds after the
session ends. Starting Chrome with `--silent-debugger-extension-api` hides it.

## With tab isolation off

`AUTODOM_ISOLATION=0` turns sessions and tab groups off: calls follow the active tab.

`close_popup` and `close_tab` leave a popup open that you
opened by a click or key while AutoDOM worked on the same page. A page that keeps
such events to itself can hide yours: a popup from its links or from a script AutoDOM
runs there, or in the second after an action, may then count as AutoDOM's.
