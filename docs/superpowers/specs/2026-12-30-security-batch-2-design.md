# Security batch 2: design

Approved by the owner on 2026-12-30 ("start batch 2"), with one decision made that day: JavaScript
run from a script (`page.eval`) follows the same rule as `execute_code`, so it is held in confirm
mode and runs freely otherwise.

## Goal

An action that needs approval runs only when the user approves it, and the tools that reach
cookies, other sites and local files have limits. A normal setup without confirm mode sees new
prompts only for file uploads, cookie values and another site's logged-in data.

## Approaches considered

| Question | Picked | Not picked, and why |
|---|---|---|
| Where the user approves when the MCP client cannot ask | The side panel of the linked browser (toolbar icon), with a badge and a notification | The in-page panel: the agent can click in the page. The chat in the IDE: the server only sees the agent's word for it. |
| What `confirm_action` does now | Waits for the user's answer, then runs the held call | Remove it: every client's guide and Code Mode's pause use it. |
| One risk table | The same block in `server/tool-tiers.js` and `extension/background/action-gate.js`, compared by a test | A generated file: one more build step, and both sides must work from a plain folder. |
| Where tools disagreed on risk | The stricter tier | Judging each again: lowering one would weaken rules users already set. |
| Cookie values | Hidden unless asked for with `values:true`, which needs approval | Hide only HttpOnly cookies: session cookies without the flag are as valuable. |
| Files | A list of folders, resolved through symlinks, no hidden or key files | Ask only: a long path in a prompt is easy to approve by habit. |

## Decisions

1. **Risk table.** One table for both sides. Raised in the server: opening, closing and switching
   tabs and popups, cookies and storage writes, dialogs, viewport, emulation, network rules,
   recordings, uploads. Raised in the extension: `fill_form`, `run_code`, `use_tool`,
   `script_save`, `schedule_create`, `schedule_update`, `respond_to_chat`, `har_start`. Tools the
   extension did not know (waits, reads) are reads there too.
2. **Approvals.** `confirm_action` runs a held call only after the user approved it. A client that
   can ask (elicitation) asks inline as before. Otherwise the server sends the request to the
   browser: the side panel lists it above the chat with the tool, site, client and parameters, and
   the toolbar badge shows the count. `confirm_action` waits up to 25 s for the answer and can be called again. The
   answer counts only when it comes from the browser's side panel, not from a tab or a content
   script, and no tool may open or act on AutoDOM's own pages. IDs are random and expire after 5 minutes. Rejecting, expiring or having no browser
   that can ask all mean not run.
3. **Other sites' data.** Cookie values (`values:true`) and unmasked recordings
   (`har_start {includeSensitive:true}`) ask. `get_cookies`, `set_cookie`, `delete_cookie`, `clear_cookies` and
   logged-in raw fetches ask when their URL is not on the site of the tab in use. An approval holds
   for that site until the session ends. A raw fetch with `credentials:"omit"` does not ask.
   The administrator's blocklist, the approval rules and the server's domain limits look at the URL
   the tool names, for reads too.
4. **Uploads.** Every upload asks, except where the user has an "allow" rule naming `upload_file`.
   Files must be regular, in an allowed folder, not hidden and not keys or credentials.
5. **Exports and imports.** Same folders. A path is resolved before the check, files are `0600`,
   and an existing file is replaced only with `overwrite:true`.

Allowed folders: Desktop, Documents, Downloads, Pictures, Movies, Music, the system temporary
folder, AutoDOM's exports and workflows folders, the folder the MCP server was started in (unless
that is the home folder or above it), and those in `AUTODOM_FILE_DIRS`.

## Limits that remain

- A client that answers its own elicitation prompts approves for the user.
- JavaScript in a page reads what that page can: its storage and cookies without the HttpOnly flag.
- A same-site fetch may be redirected to another site; only the block lists apply to where it lands.
