# AutoDOM zero-setup local install — design

Date: 2026-12-18. Status: draft for owner approval.

## Intent and why

Setting AutoDOM up is the pain. Today a user clones the repo, runs `setup.sh` (Node check,
`npm install`, port cleanup, absolute paths written into every IDE config, native helper,
a `sudo` policy step), then clicks Connect in the popup. Once running, the popup often shows
"Disconnected" or "reconnecting" although nothing is wrong, and a second browser needs its own
port and its own MCP entry.

The owner wants this instead:

1. Install AutoDOM with npm.
2. Add the extension once, without hunting for a folder.
3. The extension finds AutoDOM by itself.
4. A config page in the extension shows the snippet for each IDE or agent tool.
5. Several tools at once (Claude Code, Codex, IntelliJ, …) share the browser with no visible
   reconnecting or disconnected states.
6. With the extension in several browsers, exactly one is active, and the user chooses which.
7. Server and extension update themselves, together.
8. Existing clone and `setup.sh` users see a banner that moves them to the npm install.

## Goals

- No clone, no `setup.sh`, no `sudo`, no port to type, no Connect button to click.
- One MCP entry that is the same text in every tool.
- A link between extension and bridge that stays up for as long as the browser is open.
- One active browser at a time, switchable from the extension, with automatic takeover when the
  active one closes.
- One release, one version, one updater for server and extension.
- Tool names, schemas and behaviour unchanged.

## Non-goals

- A hosted service. Explored on Zoho Catalyst and dropped: see Approaches.
- Chrome Web Store listing.
- Two agents driving two different browsers at the same time.
- Automatic update of an extension copy loaded from outside AutoDOM's folder (a zip unpacked
  somewhere else). It works and is updated by hand.
- Changes to the managed (policy) install for fleets.

## Anti-goals

- An agent acting in a browser the user did not choose.
- A status that changes while nothing is wrong.
- A user who cannot find the extension folder.
- Server and extension drifting to different versions.
- Breaking installs that run from a clone with an absolute path in their IDE config.

## Constraints

- A Manifest V3 service worker sleeps after about 30 s idle; an open WebSocket with the existing
  20 s keepalive keeps it awake.
- An extension can start a local process only through native messaging. The host manifest is a
  per-user, per-browser file (registry key on Windows).
- A browser never updates an unpacked extension, and npm never updates a global package by
  itself.
- The existing updater swaps `server/` and `extension/` only when they sit side by side in one
  folder (`server/index.js:4749-4754`).
- The bridge accepts the extension by its origin. Every copy keeps the manifest `key`, so the
  extension ID stays `kpjdffgogiajnkajnjneiboaincnaokf`.
- Node 20.19+, 22.12+ or 23+ is still required on the machine.
- Map cards that cite changed code are updated in the same change (`map/AGENTS.md`).

## Approaches

**Where the server runs**

| Approach | Trade-off | Outcome |
|---|---|---|
| Hosted on Catalyst Functions | Nothing local. Advanced I/O stops at 30 s, Cache has no push, so `run_code`, waits and approvals break and every action gains polling delay | Dropped |
| Hosted relay on Catalyst AppSail | Nothing local. All page content passes through a server; auth, tenant isolation and running cost; WebSocket and multi-instance routing unproven | Dropped: the pain is setup, not local execution |
| **Local, installed from npm** | Needs Node. Removes every setup step but the install | **Picked by the owner** |

**Several browsers**

| Approach | Trade-off | Outcome |
|---|---|---|
| One port per browser (today) | Second browser needs its own port and MCP entry | Dropped: not simple |
| Agent picks the browser with new tools | Flexible; agent may land in the wrong logins; more work | Dropped |
| **One active browser, user switches** | Predictable; only one browser serves agents at a time | **Picked by the owner** |

**Updates**

| Approach | Trade-off | Outcome |
|---|---|---|
| Server from npm, extension from a zip anywhere | Two update tracks, both by hand; versions drift | Dropped |
| **AutoDOM-owned folder holding both** | One automatic updater, already tested. The extension must be loaded from that folder | **Picked by the owner**, on condition that finding the folder is easy |

## Design

### 1. Install

- Publish to npm as `autodom`, with a bin named `autodom`. The package carries the server and
  the extension.
- Two commands, shown as one line: `npm install -g autodom && autodom setup`.
- AutoDOM's folder is `~/AutoDOM` (`%USERPROFILE%\AutoDOM` on Windows): visible, not hidden, so
  it shows in every file picker. It holds `server/` and `extension/`. User data stays in
  `~/.autodom` as today.
- The `autodom` command is a small launcher: it makes sure `~/AutoDOM` exists (copying it from
  the package when missing), then runs the server from there. So updates never need npm again,
  and an IDE that starts `autodom` before `autodom setup` was run still works.
- The MCP entry everywhere is the command `autodom` with no arguments.
- The native helper `com.autodom.bridge` is registered for every Chromium browser found, at
  `autodom setup` and as a best-effort npm postinstall step that can never fail the install.
- `nativeMessaging` moves from optional to required permission in the manifest.

### 2. Adding the extension without hunting for a folder

`autodom setup` walks the user through it and does what it can for them:

1. Prepares `~/AutoDOM` and registers the helper.
2. Opens a file-manager window with the `extension` folder selected, and copies its path to
   the clipboard.
3. Opens the browser's extensions page when it can. With several browsers installed it asks
   which one.
4. Prints three short steps: turn on Developer mode; drag the highlighted `extension` folder
   onto the page (or Load unpacked and paste the path); done.
5. Waits, and prints a confirmation naming the browser as soon as the extension links. If
   nothing links, it says what to check.

Also:

- `autodom setup` can be run again at any time, for a second browser or after a problem.
- The popup's Config tab has "Add AutoDOM to another browser", which shows the same steps and
  the folder path with a Copy button.
- A zip is still published for sharing. A copy loaded from anywhere else works, and its popup
  says once that it is updated by hand, with a "How to switch" link to the steps above.
- The bridge tells whether the linked extension runs from `~/AutoDOM/extension` by a marker
  file it writes there and the extension reads back.

### 3. The extension finds the bridge

- Auto-connect is always on. The Connect button, the auto-connect switch and the port field
  leave the main view; a custom port stays available under an advanced setting.
- On browser start, on install, and on a periodic alarm while unlinked: try the port; if nothing
  listens, ask the native helper to `ensure` a bridge, then connect.
- If the helper is not installed, the popup shows "Set up AutoDOM" with the install line, and
  keeps trying quietly.

### 4. A link that stays up

- The detached bridge (`--bridge-only`) stays alive while at least one browser is linked. The
  rule "exit after 10 minutes with no agents" no longer applies while a browser is linked. It
  still exits 2 minutes after the last browser and the last agent are gone.
- The idle timeout no longer closes the link. Idle cleanup of AutoDOM's own tabs keeps its
  current behaviour, separated from the socket.
- Agents attach, go dormant and leave without the extension noticing.
- Status words in the extension:

  | Shown | Meaning |
  |---|---|
  | Ready | Linked, no agent working |
  | In use | An agent is working in this browser |
  | Standby | Linked; another browser is active |
  | Set up AutoDOM | No bridge installed yet |
  | Problem: … | A real fault (helper missing after install, port held by another program, versions too far apart) |

- A link drop shorter than a grace period (bridge restarting onto new code, service worker
  restart) changes nothing on screen, and tool calls made during it wait as they do today.

### 5. Several tools at once

The broker-and-worker model stays. What changes is only the bridge's lifetime (above), so a
worker going dormant or a tool quitting cannot disturb the others or the extension.

### 6. Several browsers: one active

Each browser profile is one "browser" (the existing per-profile `instanceId`).

- The bridge accepts a link from every browser and keeps a list. The refusal
  `PORT_BUSY_OTHER_BROWSER` goes away.
- Rules, as the owner stated them:
  1. One browser linked: it is active. Its button shows Active.
  2. A second browser links: the first stays active; the second shows Standby and a
     "Use this browser" button.
  3. The user presses "Use this browser": that browser becomes active and is remembered as the
     user's choice, until the user switches again.
  4. The active browser closes while another is linked: the other becomes active.
- Added details (my calls, listed again at the end):
  - "Closed" means the link dropped, or the browser has no window left. On macOS a browser
    keeps running with every window closed; the extension reports that, and reports again when
    a window opens. This only matters when another browser with a window is linked: a lone
    browser with no window stays active, and an agent call opens a window in it as today.
  - Takeover in rule 4 waits a short grace period, so an extension reload does not flip the
    active browser.
  - With three or more browsers, the one that was active most recently takes over, otherwise
    the one linked longest.
  - When the remembered choice comes back, it becomes active again. With no remembered choice,
    nothing switches when a browser links.
  - The choice is stored under `~/.autodom`, so it survives a bridge restart.
  - Work in progress stays where it began. A client that has started using a browser keeps it
    until `finish_session`, until the extension's existing 5-minute idle sweep ends its session
    (`extension/background/tab-isolation.js:508-517`), or until that browser closes. Switching
    affects new work only. If its browser closes, the next call fails with a clear
    "browser closed" error and the client moves to the active browser on the call after that.
  - Every linked browser is told at once when the active one changes, so open popups update.
  - Requests that start inside an extension (chat panel, scheduled runs) are answered to that
    same extension, whichever is active.
    Known limit: a chat request handed to the IDE's own agent acts in the browser that IDE
    session is using, not necessarily the browser where the chat was typed.

### 7. Config page

The popup's Config tab is rebuilt:

- Top: the install line, with a tick and the installed version when the helper answers.
- A tool picker: Claude Code, Claude Desktop, Codex, Cursor, VS Code, JetBrains (Copilot and AI
  Assistant), Gemini CLI, Windsurf. Each shows where the snippet goes (file path or CLI command),
  the snippet itself and a Copy button.
- "Add AutoDOM to another browser" (section 2).
- The "Server Path" block and the port line go away.

### 8. Updates

- One updater for both, the one that exists: it reads `updates.json`, downloads the release
  ZIP, checks its SHA-256, swaps `~/AutoDOM/server` and `~/AutoDOM/extension` together with
  rollback, the extension reloads itself, and the bridge restarts in place so IDEs keep their
  connection ([UPDATES.md](../../../UPDATES.md)).
- The existing "Auto-apply updates" switch and "do not update during an agent run" rule stay.
- npm is used for the first install only. The launcher in the npm package changes rarely; when
  it must, the popup shows `npm update -g autodom`.
- An extension copy outside `~/AutoDOM` is not touched by the updater. When its version differs
  from the bridge's, both keep working inside a tolerated range and the popup says which side
  is older.

### 9. Existing installs

- One extension build with one behaviour for everyone, including copies installed by policy.
  The extension keeps handling an older bridge (`PORT_BUSY_OTHER_BROWSER`, `SESSION_TIMEOUT`)
  until old bridges are gone.
- Running from a clone with `setup.sh` keeps working and keeps its absolute-path configs. The
  docs lead with the new path.
- Clone and npm on one machine: installing claims the native helper (`npm install`,
  `autodom setup` or `setup.sh`, whichever ran last). An ordinary start repairs the helper only
  when the registered path no longer exists, so starting `autodom` does not take over a clone.

### 10. Moving existing users to the npm install

Users who run the bridge from a GitHub clone, a share bundle or `setup.sh` are asked to move.

- **Who sees it:** anyone whose linked bridge does not run from `~/AutoDOM`. The bridge already
  reports its own path to the extension (`SERVER_INFO`), and can tell a clone from a share
  bundle.
- **Where:** a banner at the top of the popup, on every tab. It ships in the same extension
  build, so clone users get it with their next update and policy-installed copies get it from
  the browser.
- **What it says:** AutoDOM now installs with npm and updates itself; the install line with a
  Copy button; "Show me how", which opens the steps.
- **Buttons:** "Remind me later" hides it for 7 days. "Don't show again" hides it for good; the
  Config tab keeps a "Move to the npm install" entry so it can be found later.
- **`setup.sh` and `setup.ps1`** print the same notice when they finish.
- **`autodom setup` does the move:**
  1. Finds AutoDOM entries in the IDE and agent configs that point at an old path, lists them,
     and asks before changing each to the command `autodom`. It keeps a backup of every file it
     changes. Tools it cannot edit are listed with the snippet to paste.
  2. Claims the native helper for the new install and stops the old bridge once it is idle.
  3. For an unpacked extension loaded from the old folder: tells the user to remove it and add
     the one in `~/AutoDOM/extension`, with the folder opened as in section 2. A policy-installed
     extension stays as it is.
  4. Leaves the old clone or folder untouched. Deleting it is the user's choice.
- **After the move** the banner disappears by itself, because the bridge now runs from
  `~/AutoDOM`.

## Verification

- Banner: shown for a clone and a share bundle, not for `~/AutoDOM`; both buttons; gone after
  the move. `autodom setup` against a temporary home with old-path configs: lists, asks, rewrites,
  backs up.
- Unit tests for the active-browser rules as a pure state machine, and for the status mapping.
- Process tests with two fake extensions and three workers: link, switch, close active, no
  window left, grace period, work staying on its browser, idle release.
- Tests that expect `PORT_BUSY_OTHER_BROWSER` are rewritten for the new rules.
- `npm pack`, install into a temporary global prefix, run `autodom setup` against a temporary
  home, run the MCP self-test through `autodom`.
- Updater test against `~/AutoDOM` layout: both folders move to the new version, rollback on a
  bad archive.
- Live run: two Chromium browsers (one of them Ulaa) with Claude Code, Codex and IntelliJ
  attached together; 30 minutes idle with no status change; switch active; close and reopen
  each browser; one real update from the previous release.

## Left to the builder

- Frame names and fields for the browser list, active state and "no window left".
- Grace-period lengths, alarm period, the tolerated version range.
- Module layout (the selection rules should be a pure module with its own tests).
- Layout and wording of the Standby button, the Config tab and the `autodom setup` output.
- How to open the extensions page and reveal a folder on each OS, and the fallback when it
  cannot be done.
- Current config file location and format for each tool in the picker.
- Whether a browser restart is needed after the helper is registered, and how the popup says so.
- Which map cards change, and a new card for the active-browser rules.

## Open with the owner

- npm publishing: the name `autodom` shows "unpublished 2026-07-30" on the registry. Until the
  owner says otherwise: the owner publishes by hand under their own account, the name stays
  `autodom`, and release CI does not publish.

## Calls I made (owner did not decide these)

1. Global install with a bin, and a second command `autodom setup` for the guided part.
2. Folder is `~/AutoDOM`, visible, separate from user data in `~/.autodom`.
3. `autodom` is a launcher that runs the server from `~/AutoDOM`.
4. Helper registered at install and setup; `nativeMessaging` required.
5. Bridge lives as long as a browser is linked.
6. Status words as in the table.
7. "No window left" counts as closed.
8. Grace period before takeover; tie-break with three or more browsers.
9. A remembered choice becomes active again when it comes back.
10. Work in progress stays on its browser until it finishes, goes idle, or that browser closes.
11. A copy outside `~/AutoDOM` works and is updated by hand.
12. One extension build for everyone; clone plus `setup.sh` keeps working; who claims the helper.
13. Migration banner: popup-wide, two buttons (7-day snooze, never again), also printed by
    `setup.sh`; `autodom setup` rewrites old IDE entries only after asking and keeps backups; the
    old folder is never deleted.
