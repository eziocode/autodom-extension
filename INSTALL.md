# Installing AutoDOM

- [Prerequisites](#prerequisites)
- [Install with npm (recommended)](#install-with-npm-recommended)
- [From a clone (development, fleets)](#from-a-clone-development-fleets)
- [Firefox](#firefox) and its [limits](#limits-in-firefox)
- [Limits in every browser](#limits-in-every-browser)
- [Status words](#status-words)
- [Verifying the setup](#verifying-the-setup)
- [Using a custom port](#using-a-custom-port)
- [Troubleshooting](#troubleshooting)
- [Stopping the server](#stopping-the-server)
- [Uninstalling](#uninstalling)

"The popup" in these pages and in AutoDOM's own messages means AutoDOM's settings: click AutoDOM's icon in the
browser's toolbar, then the gear in the side panel.

## Prerequisites

| Requirement | Minimum Version | How to Check |
|---|---|---|
| **Node.js** | v20.19+, v22.12+, or v23+ | `node -v` |
| **npm** | (bundled with Node.js) | `npm -v` |
| **Chromium-based browser** | Chrome/Edge for managed installs; Brave best-effort; other MV3 browsers use unpacked/manual installation | Browser-specific policy support varies |
| **Firefox** (instead of a Chromium browser, or next to one) | 153 | See [Firefox](#firefox) |
| **IDE or AI tool with MCP support** | See the table below | |

### Supported IDEs

| IDE | MCP Config |
|---|---|
| **IntelliJ IDEA / WebStorm / PyCharm / GoLand / Rider** | Settings → Tools → MCP Servers |
| **VS Code** | `mcp.json` of your user profile, or `.vscode/mcp.json` in the workspace root |
| **Cursor** | `~/.cursor/mcp.json` (Win: `%USERPROFILE%\.cursor\mcp.json`) |
| **Claude Desktop** | macOS: `~/Library/Application Support/Claude/...` &nbsp;•&nbsp; Win: `%APPDATA%\Claude\...` &nbsp;•&nbsp; Linux: `~/.config/Claude/...` |
| **Gemini CLI** | `~/.gemini/settings.json` (Win: `%USERPROFILE%\.gemini\settings.json`) |
| **Codex CLI** | `~/.codex/config.toml` (Win: `%USERPROFILE%\.codex\config.toml`) |
| **Windsurf** | `~/.codeium/windsurf/mcp_config.json` |
| **Claude Code** | `~/.claude.json`; by hand with the command `claude mcp add`, see below |

### Port Requirement

AutoDOM uses **TCP port 9876** on localhost for the WebSocket bridge between the server and extension. If another
program uses it, free it or choose [another port](#using-a-custom-port). An AutoDOM server that is already running
may hold it; that is fine.

| OS | Check | Free it |
|---|---|---|
| **macOS / Linux** | `lsof -ti:9876` (prints nothing when it is free) | `lsof -ti:9876 \| xargs kill -9` |
| **Windows (PowerShell)** | `Get-NetTCPConnection -LocalPort 9876 -State Listen -ErrorAction SilentlyContinue` | `Get-NetTCPConnection -LocalPort 9876 -State Listen \| ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }` |

## Install with npm (recommended)

```bash
npm install -g @aswincodes/autodom && autodom setup
```

Windows PowerShell 5.1 does not accept `&&`; run the two commands on separate lines:

```powershell
npm install -g @aswincodes/autodom
autodom setup
```

Supported installs are `npm install -g @aswincodes/autodom` and `npx -y @aswincodes/autodom`. pnpm global
installs are not supported yet: the first start fails with a clear error.

npm 11 may print `npm warn install-scripts … has install scripts not yet covered by allowScripts`.
That is expected and harmless: npm skipped AutoDOM's postinstall step, and `autodom setup` does the
same work (it copies AutoDOM to `~/AutoDOM`). You do not need
`--allow-scripts`.

1. **Install** with the line above. It needs Node.js v20.19+, v22.12+, or v23+.
2. **Run `autodom setup`** and tick what you want: browsers, AI tools, and places for the
   [skill file](#the-agent-guide-as-a-skill). What is on your computer is ticked already. Keys: arrows, Space, `a`
   for all, Enter, Ctrl-C to stop. Where a terminal cannot do that, type the numbers.
   - Setup shows every file and registry key that it will change, and asks once more.
   - An entry of the same name that starts something else is replaced only when you say yes to that question.
   - A settings file that it cannot read, such as one with comments, is left alone: setup names the line and prints
     the entry to add by hand. The other areas go on.
   - A browser lets only you add the extension. Setup opens the `extension` folder in your file manager, copies its
     path and opens the extensions page. Turn on **Developer mode**, then drag the folder onto the page (or press
     **Load unpacked** and paste the path). Setup goes on when the browser is linked; Enter checks at once, `s` skips.
   - At the end it checks each part: ready (`✓`), something for you to do (`!`) or failed (`✗`), with the fix.
3. **Restart the AI tools** that setup names. For a tool that it does not know, or to do it by hand: the MCP server is
   the command `autodom` with no arguments. Put this in the tool's MCP config (locations in the table above):

   ```json
   { "mcpServers": { "autodom": { "command": "autodom" } } }
   ```

   VS Code wants another key: `{ "servers": { "autodom": { "type": "stdio", "command": "autodom" } } }`.

   On Windows, npm installs `autodom` as a `.cmd` shim, which clients that start the command
   from Node (VS Code, Cursor, Claude Desktop and most others) cannot run directly. Start it
   through `cmd` there:

   ```json
   { "mcpServers": { "autodom": { "command": "cmd", "args": ["/c", "autodom"] } } }
   ```

   Codex CLI (`~/.codex/config.toml`):

   ```toml
   [mcp_servers.autodom]
   command = "autodom"
   ```

   Claude Code (`--scope user` adds it for every project; on Windows end the line with
   `-- cmd /c autodom`):

   ```bash
   claude mcp add --scope user autodom -- autodom
   ```

   In IntelliJ / JetBrains IDEs use Settings → Tools → MCP Servers → **+** → **stdio**,
   name `autodom`, command `autodom`, no arguments. If your IDE cannot find the command,
   put the full path from `which autodom` (`where autodom` on Windows) in `command`. A GUI
   IDE may also lack `node` on its PATH; then set `command` to the full path of `node` and
   `args` to the full path of the package's `bin/autodom.mjs` (on Windows `where autodom` may
   list a `.cmd` shim, which is not that file).

The AutoDOM popup should then say **Ready** (see [Status words](#status-words)).

### Options of setup, status and uninstall

```bash
autodom setup --browsers chrome,firefox --clients claude-code,cursor --skills claude-code --yes
```

| Option | Meaning |
|---|---|
| `--browsers <list>` | `chrome`, `edge`, `brave`, `ulaa`, `vivaldi`, `chromium`, `arc`, `firefox` |
| `--clients <list>` | `claude-code`, `claude-desktop`, `codex`, `cursor`, `vscode`, `jetbrains`, `copilot-jetbrains`, `gemini`, `windsurf` |
| `--skills <list>` | `claude-code`, `agents` (Codex, Gemini CLI, Windsurf), `cursor`, `copilot` |
| `--scope user\|project` | Skill files for all projects, or for the folder you are in |
| `--yes` | Do not ask. Without a terminal it is needed, together with at least one list |
| `--dry-run` | Show what would change, change nothing |
| `--firefox-mode <mode>` | `signed`, `dev-persistent` or `dev`: how Firefox gets the add-on, see [Firefox](#firefox). One that does not work in your Firefox is an error that says why |
| `--no-wait` | Do not wait for the link |
| `--port <n>`, `--name <name>` | Another port than 9876, another name for the entry than `autodom` |
| `--browser-dir <folder>` | A Chromium browser or profile folder that setup does not know, for example one started with `--user-data-dir`, or Ulaa on Linux. `chrome://version` shows it as "Profile Path"; leave out the last name (`Default`). macOS and Linux only. Later runs keep it |
| `--extension-id <id>` | A build of AutoDOM with an ID of its own. Later runs keep it. The server needs that ID too, see [SECURITY.md](SECURITY.md) |

Each list takes names with commas, `all` for what is on this computer, or `none`. `--browser <id>` and
`--browser none` from older versions still work: one browser, no questions. `autodom uninstall --all` also forgets the
folders and IDs given with `--browser-dir` and `--extension-id`.

`autodom status` (or `autodom doctor`) shows what is set up and what is broken. It changes nothing and starts no server.
`autodom uninstall` takes `--browsers`, `--clients`, `--skills`, `--all`, `--yes` and `--dry-run`, see
[Uninstalling](#uninstalling).

Exit codes: 0 all ready, 1 something failed, 2 something is left for you to do (such as adding the extension), 3 wrong
option, 130 stopped.

Setup follows the variables that move a tool's settings: `CODEX_HOME`, `CLAUDE_CONFIG_DIR` and `GEMINI_CLI_HOME`. Set
them in the terminal where you run setup, too; `autodom status` says when a tool was set up in another place than the one
it looks at now.

**What was tested:** macOS with Chrome and Firefox (the unsigned add-on). The signed Firefox add-on, setup on Windows and Linux, the other browsers, and whether each AI
tool accepts its file were not. For Copilot in JetBrains on Windows the place of the file is not confirmed. If a tool
does not show AutoDOM, please use its snippet from the popup's **Config** tab, and tell us.

### Moving from a clone

You can keep using the clone (run `./setup.sh`, or `setup.ps1` on Windows, there as before), or let `autodom setup` do
the move. Do not mix the two: with both registered, which folder serves the browser depends on which one started first.

- **Old entries.** Tools whose entry `autodom` starts the clone are ticked. When you confirm, it starts the command
  `autodom`, with all the arguments for the server and the other settings it had, and the file gets a backup named
  `<file>.autodom-backup-<YYYYMMDD-HHMMSS>` beside it. What you untick stays as it is.
- **Entries started in another way,** for example through a shell or `env`, are not changed, and setup does not print
  their command, since it can hold secrets. It names the entry and prints the one to put in its place. Only
  `node <file> …`, `autodom …` and `cmd /c autodom …` are changed. With the npm install, an entry that gives options to
  `node` itself is left too, because the command `autodom` has no place for them.
- **Entries of another name,** such as `autodom-dev`, are your own choice: setup asks about each one by itself, and with
  `--yes` leaves them. If you set one up with `setup.sh --name`, run `autodom setup --name <that name>`.
- **The old server** is asked to stop once nothing is using it, unless you unticked all old entries. If it cannot be
  asked, setup says to restart your AI tools and prints the command that stops it.
- **The extension.** The steps tell you to remove the AutoDOM you loaded from the old folder first. An AutoDOM
  installed by your company stays as it is.

Your clone is left as it is. The popup offers the same move: a banner reading **AutoDOM now installs with npm and
updates itself.** and a **Move to the npm install** section in the **Config** tab.

### Where it lives

`npm install -g` also runs a postinstall step that prepares `~/AutoDOM`
(`%USERPROFILE%\AutoDOM` on Windows; set `AUTODOM_APP_DIR` to use another folder) and
renews the native helper in the browsers that have it. It adds the helper to no other browser: `autodom setup` does
that for those you tick. The step does nothing under `sudo`, outside a global install, or when
`AUTODOM_SKIP_POSTINSTALL` is set, and it never fails the install; `autodom setup` does the
same work and reports any problem.

Two things to know about `AUTODOM_APP_DIR`. Give it a full path: `~` is not expanded (a value
of `~/AutoDOM2` names a folder called `~` in the current folder). And set it where every
AutoDOM process sees it, not only in one shell: the native helper is started by the browser,
which does not see a variable you exported in a terminal, so set it in your login environment
(for example `launchctl setenv` on macOS, `~/.profile` or `environment.d` on Linux, or the user
environment variables on Windows), then restart the browser and your IDE.

The server and the extension run from `~/AutoDOM`, not from
npm's folder, so the extension path you load stays put. AutoDOM keeps both halves of
`~/AutoDOM` up to date itself (see [UPDATES.md](UPDATES.md)); `npm update -g @aswincodes/autodom` is
needed only when AutoDOM tells you the launcher itself is too old. `autodom --version` shows
the launcher and installed app versions.

## From a clone (development, fleets)

Run AutoDOM from a git checkout or a share bundle instead: Quick Setup and Manual Setup
below, up to [Firefox](#firefox), are that path. For a checkout:

```bash
git clone https://github.com/eziocode/autodom-extension.git
cd autodom-extension
```

### Quick Setup

#### macOS / Linux

```bash
./setup.sh

# Without questions:
./setup.sh --browsers chrome --clients cursor --yes

# A second entry on another port:
./setup.sh --name autodom-edge --port 9877
```

#### Windows (PowerShell)

```powershell
powershell -ExecutionPolicy Bypass -File .\setup.ps1

# Without questions:
powershell -ExecutionPolicy Bypass -File .\setup.ps1 --browsers chrome --clients cursor --yes

# A second entry on another port:
powershell -ExecutionPolicy Bypass -File .\setup.ps1 -Name autodom-edge -Port 9877
```

> `setup.ps1` was rewritten for 10.1.0 and has **not been run on Windows yet**.
>
> **Windows alternative:** in **Git Bash** you can run the same `./setup.sh` script. **WSL** counts as another system: a server
> in WSL links only with a browser that also runs inside WSL, because the helper of a browser on Windows cannot
> read that server's token. The same holds for a container.

Both scripts:

- check that Node.js is new enough (v20.19+, v22.12+, or v23+), and your options
- install the server's packages (`npm install`)
- start the server once, as a test
- start the setup described [above](#install-with-npm-recommended), with its questions and its
  [options](#options-of-setup-status-and-uninstall). The entries start the server of this folder with `node`.

They need no administrator rights. `./setup.sh --status`, `--uninstall` and `--dry-run` go to setup at once.

#### The extension by browser policy

`./setup.sh --company-policy` (Windows:
`powershell -ExecutionPolicy Bypass -File .\setup.ps1 -CompanyPolicy`) also writes and checks the Chromium policy files
that install the extension on the whole computer, for Chrome/Edge and best-effort Brave. It asks for the administrator's
password (Windows: UAC). Up to 10.0 the scripts did that without being asked; `--no-auto-update` and
`--enable-auto-update` do nothing now.

Restart the browser, then open its policy page and confirm that `ExtensionSettings` is active for AutoDOM. Only then
should the browser install and update it from the GitHub Pages channel.

To roll this out to many machines, see [UPDATES.md](UPDATES.md#rolling-out-to-many-machines)
(Group Policy, Intune, MDM, Ansible).

### Manual Setup

`./setup.sh` does steps 1 to 3 for you. A browser also needs the native helper to link, and only setup registers it:
`./setup.sh --browsers chrome --clients none --skills none`.

#### Step 1 — Install Server Dependencies

```bash
cd server
npm install
```

#### Step 2 — Load the Browser Extension

1. Go to `chrome://extensions` (or `edge://extensions`, `brave://extensions`)
2. Enable **Developer mode** (top-right toggle)
3. Click **Load unpacked**
4. Select the `extension/` folder inside `autodom-extension`
5. Pin AutoDOM to the toolbar

> The source `extension/manifest.json` ships with the canonical signing
> `key`, so an unpacked load resolves to the same extension ID
> (`kpjdffgogiajnkajnjneiboaincnaokf`) as the signed CRX from a GitHub
> Release. Chromium does not auto-update unpacked extensions through
> `requestUpdateCheck`: share bundles use AutoDOM's bridge updater, while Git
> worktrees require `git pull` followed by Reload on the extensions page.

#### Step 3 — Configure Your IDE

Most clients take the same JSON; only the file differs. VS Code uses another key, Codex and Claude Code have a
form of their own.

> **The path to `index.js` must be absolute.** Relative paths fail because the IDE's working directory is
> unpredictable.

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

##### IntelliJ / JetBrains IDEs

**GitHub Copilot agent mode** reads from `McpToolsStoreService.xml`:

1. Open Settings → Tools → MCP Servers
2. Click **+** → **stdio**
3. Name: `autodom`
4. Command: `node`
5. Args: `/absolute/path/to/autodom-extension/server/index.js`
6. Click OK / Apply

**JetBrains AI Assistant** has a separate enable/disable layer on top of the same server definitions:

1. Open Settings → Tools → AI Assistant → MCP Servers
2. Make sure **autodom** is checked / enabled

If autodom does not appear in the AI Assistant list, the server definition from Copilot's config needs to be registered. Setup handles this by writing both `McpToolsStoreService.xml` and `llm.mcpServers.xml`. It does so for IDEs from 2025.1 on. To do it manually, create or edit the per-IDE `options/llm.mcpServers.xml`:

| OS | JetBrains options dir |
|---|---|
| **macOS** | `~/Library/Application Support/JetBrains/<IDE><version>/options/` |
| **Windows** | `%APPDATA%\JetBrains\<IDE><version>\options\` |
| **Linux** | `~/.config/JetBrains/<IDE><version>/options/` |

Add an entry with `name="autodom"` and `enabled="true"` inside the `<commands>` block.

##### VS Code

Setup writes the file that **MCP: Open User Configuration** opens. For one project, create `.vscode/mcp.json` in your
workspace root, or run **MCP: Add Server** from the Command Palette:

```json
{
  "servers": {
    "autodom": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/autodom-extension/server/index.js"]
    }
  }
}
```

##### Cursor

Put the JSON from the start of this step into `~/.cursor/mcp.json` (Windows:
`%USERPROFILE%\.cursor\mcp.json`).

##### Claude Desktop

Put the same JSON into the Claude Desktop config:

| OS | Config Path |
|---|---|
| **macOS** | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| **Windows** | `%APPDATA%\Claude\claude_desktop_config.json` |
| **Linux** | `~/.config/Claude/claude_desktop_config.json` |

##### Gemini CLI

Put the same JSON into `~/.gemini/settings.json` (Windows: `%USERPROFILE%\.gemini\settings.json`).

##### Codex CLI

Add the server to `~/.codex/config.toml`:

```toml
[mcp_servers.autodom]
command = "node"
args = ["/absolute/path/to/autodom-extension/server/index.js"]
```

##### Claude Code

```bash
claude mcp add --scope user autodom -- node /absolute/path/to/autodom-extension/server/index.js
```

##### The agent guide as a skill

AutoDOM serves a short guide for the model itself (the working loop, choosing
elements, waiting, what to do when a call fails): MCP resources
`autodom://guide/<topic>`, the `autodom_task` prompt, and `code_api {guide:"start"}`
for clients that read neither. Nothing needs installing for that.

Agents that load skills from disk can also be given the same text as a skill. Setup writes
`autodom/SKILL.md` into the folders you tick, and renews it when you run it again after an update:

| For | All projects | One project (`--scope project`) |
|---|---|---|
| Claude Code | `~/.claude/skills/` | `.claude/skills/` |
| Codex, Gemini CLI, Windsurf | `~/.agents/skills/` | `.agents/skills/` |
| Copilot in VS Code | `~/.copilot/skills/` | `.github/skills/` |
| Cursor | none that is confirmed, so only for one project | `.cursor/skills/`, unless Claude Code's is there: Cursor reads that one |

By hand: copy `skills/autodom/` there. The file is generated from `server/guide.js`.

> **Windows path note:** Use forward slashes or escaped backslashes inside JSON, e.g. `"C:/dev/autodom-extension/server/index.js"` or `"C:\\dev\\autodom-extension\\server\\index.js"`.

#### Step 4 — Check the link

1. **Restart your IDE** after changing MCP config
2. Click the AutoDOM icon in the browser toolbar, then the gear
3. The popup should show **Ready** (green dot). The extension links to the bridge by itself; there is no Connect button
4. If it shows **Set up AutoDOM** or **Problem**, read the line under the word (see [Status words](#status-words))
5. In your IDE, AutoDOM should appear as an available MCP server with its browser tools

## Firefox

One build makes both packages, and the tools have the same names and answers in both browsers. What
Firefox does not let an add-on do is listed under [Limits in Firefox](#limits-in-firefox).

**Firefox 153 or newer.** 153 is the first version in which an add-on can aim an action at one exact
page, so a click cannot land on a page that the tab went to in the meantime. It is also the current
long-term version (ESR). Firefox refuses to install AutoDOM in an older one.

**Tested with** Firefox 153 ESR (153.9) and 162 on macOS, without a signature. **Not tested:** the signed add-on, Firefox on Windows and Linux, and an update that
Firefox makes by itself.

### The three ways

`autodom setup` looks at every Firefox on the computer, says which edition each is, and offers only what works there.
The first one offered is the one we recommend. `FIREFOX_BIN` names a Firefox in an unusual place.

| `--firefox-mode` | Firefox | Stays after a restart | Needs |
|---|---|---|---|
| `signed` (**not tested yet**) | every edition | yes | the file signed by Mozilla |
| `dev-persistent` | ESR, Developer Edition, Nightly | yes, in a profile of its own | a clone |
| `dev` | every edition | no | a clone |

Firefox Release and Beta keep only add-ons that Mozilla has signed, whatever their settings say. An edition that setup
does not recognise is treated like Release. A Firefox from Snap or Flatpak is found, but setup cannot start it, so it
shows the steps only.

`autodom status` says which way is in use: temporary (only until Firefox restarts), unsigned in the dev profile, or
signed. To tell the last two apart it reads what Firefox noted about AutoDOM in its own files. It does not guess: when
AutoDOM is in several profiles, in another version than the one that is linked, or one of your profiles cannot be read, it
says that this is not known. So it does while the dev profile was made but not opened yet. A profile that you start with `--profile` and that is not in Firefox's list is not seen.

### Install for users: the signed add-on

> **Not available at the moment.** There is no file signed by Mozilla yet. Setup looks for one each time, and installs it
> once it is there. You never need keys or an account for it. This way has not been tested with a real signed file.

1. Run `autodom setup` and tick Firefox. Setup downloads the signed add-on of the release, checks its checksum and its ID, and that it has
   the files of a signature, and opens it in your Firefox.
2. Firefox checks the signature itself and asks you: press **Add**. It lists what the add-on may do and which data
   it handles; [SECURITY.md](SECURITY.md#browser-extension-permissions) explains both.
3. Check in `about:addons`, AutoDOM, **Permissions**, that **Access your data for all websites** is on, see
   [Access to websites](#access-to-websites).
4. The popup should say **Ready** (see [Status words](#status-words)). Firefox needs no restart. If it
   says **Set up AutoDOM**, run `autodom setup` once more.

For many machines, see [enterprise/README.md](enterprise/README.md#firefox).

### Install for development: the temporary add-on

`./setup.sh --browsers firefox --firefox-mode dev` in the clone registers the native helper and shows both ways below.
Without `--yes` and in a terminal it can start the first one for you.

**In a Firefox profile that is thrown away:**

```bash
node scripts/dev-firefox.mjs
```

This builds the add-on and starts Firefox with it, in a new profile that is removed when Firefox
closes. `FIREFOX_BIN` names another Firefox.

**In your own profile:**

1. Run `node scripts/build-extensions.mjs`. This one command builds both packages: `dist/chrome` and
   `dist/firefox`, each also as a zip in `dist/`.
2. Open `about:debugging#/runtime/this-firefox`, press **Load Temporary Add-on…** and pick
   `dist/firefox/manifest.json`.

Both scripts need `bash`, `rsync` and `zip`.

**A temporary add-on is gone after a restart of Firefox.** Load it again each time. Firefox does
not update it. It has the same ID as the signed one, so the helper works the same.

### Install for testers: for good, in Firefox ESR, Developer Edition or Nightly

```bash
./setup.sh --browsers firefox --firefox-mode dev-persistent
```

Setup builds the add-on and makes a Firefox profile for it alone, in `~/.autodom/firefox-dev`. In that profile, and
nowhere else, the check for Mozilla's signature is off (`xpinstall.signatures.required`). Your own profiles and
Firefox's list of profiles are not touched.

- **Open it** with `./setup.sh --firefox` (npm install: `autodom firefox`). Each time it looks at the edition again, and
  refuses when that Firefox has become Release or Beta.
- **After an update of the clone** run the same setup again: it renews the add-on and keeps the profile.
- **Do not kill Firefox in the first seconds of its very first start.** It gives the add-on access to websites then, and
  forgets it when it is killed before it has saved that. `autodom status` then says "It may not use websites". To give it
  again, open `about:addons`, click AutoDOM, then **Permissions**, and turn on **Access your data for all websites**.
- **No links in that folder.** When `firefox-dev`, `profile`, `extensions` or `user.js` is a link to another place, setup
  writes nothing and does not start Firefox.
- **Use this profile for AutoDOM only.** It takes unsigned add-ons from anyone.
- Mozilla can block an add-on also in this Firefox.

[Firefox ESR](https://www.mozilla.org/firefox/enterprise/) has to be 153 or newer. On macOS its app has the same name as
the normal one: put it into a folder of its own, such as `/Applications/Browsers`, or it replaces that one.

Tested with Firefox ESR 153.9 on macOS: first start, a restart, the link and a tool. Not tested:
Developer Edition and Nightly, and other systems.

### Access to websites

AutoDOM needs access to the websites it works on. In Firefox you can take it away at any time, for all
websites or all but a few, on AutoDOM's page in `about:addons`.

- **No access:** tools that need a page answer `AutoDOM has no access to websites in Firefox. Open the
  AutoDOM panel and choose "Allow access to websites".` Tools for tabs, navigation, downloads and saved
  workflows still work.
- **Some websites only:** AutoDOM works on those. It takes no screenshots and records no tab, because
  Firefox allows both only with access to every website.
- **To give it back,** open the sidebar and press **Allow access to websites**. The next call works;
  nothing has to be restarted.

### The sidebar, and approving actions

The chat, the settings and the questions that need your answer are in AutoDOM's sidebar.

- Click AutoDOM's icon in the toolbar, or press **Alt+Shift+K**, to open or close it. If you moved the
  icon away, the shortcut and Firefox's menu View → Sidebar still work.
- **Alt+Shift+L** opens it too, but Firefox leaves the keyboard with the page: click the prompt before
  you type.
- When an action waits for you, the icon shows how many. Open the sidebar and press **Approve** or
  **Reject**. A click on AutoDOM's notification cannot open the sidebar in Firefox; it tells you to use
  the icon.

### Updates in Firefox

There are none until [a signed add-on](#install-for-users-the-signed-add-on) is there.

Firefox updates a signed add-on by itself, from AutoDOM's own list of versions. An unsigned one in the dev profile looks there too. An add-on cannot ask it to look for an update, so the ↻
button in the popup says how to do that in `about:addons`. When the add-on is newer than the server, the server updates
itself from GitHub without asking. How to turn that off is in [UPDATES.md](UPDATES.md#firefox).

### Limits in Firefox

Emulation of size, user agent, location, offline, latency and download speed works, within the limits below.

"Refused" means that the tool answers `<tool or option> is not possible in Firefox: <reason>` and did
nothing. When a call has several options and one of them is refused, none is applied.

| Feature | What happens | Why | What to do instead |
|---|---|---|---|
| **Mouse and windows** | | | |
| `hover` with `trusted: true`, or at `x`/`y` | Refused | An add-on cannot make real input | Pass a selector or ref. The page gets the mouse events, but its `:hover` styles do not show |
| `click_at_coordinates` with `trusted: true` | Refused | The same | Leave `trusted` out. The page then gets a click made by script |
| `drag_and_drop` with `mode: "mouse"` | Refused | The same | Leave `mode` out, see the next row |
| `drag_and_drop` without a mode | Works with events made by script: drag events for a source that is draggable (links and pictures are, too), mouse events for a title bar, a slider, a handle or an item of a list. Some pages do not follow them: one that checks for real input, a native slider (`<input type="range">`), a list that makes an item draggable only when it is pressed. The reply then says `effect: false` with a hint | The same | `requireEffect: true` makes that an error. Set a native slider with `fill_form`; do the other drags by hand |
| A click that opens a window or tab | Firefox blocks it, links with `target="_blank"` included. The reply has `page_changes.popup_blocked` with the address, and a hint | Firefox opens a window only after a click of yours | `open_new_tab` with that address. If the page needs the window itself, such as a sign-in, click there yourself |
| Full screen, clipboard, the page's file picker | The page may refuse them | They also need a click of yours | Do that step by hand. For files, `upload_file` works |
| **Pages** | | | |
| `about:` and `view-source:` pages, Mozilla's add-on and account sites, PDFs in Firefox's viewer, error pages | Error: `Cannot inject script into this page: it is restricted. …` | Firefox closes them to every add-on | Open a website first |
| A file on your computer (`file://`) | Refused, by `navigate` and all tools that open an address | An add-on cannot open local files | Serve it on `http://localhost` |
| `execute_code`, `evaluate_script`, `execute_async_script`, and `page.eval` in a script, on a page whose security policy forbids such code | Refused | An add-on cannot run code outside that policy | The tools with a purpose of their own work there: `click`, `extract_text`, `get_html`, `query_elements` and so on |
| `take_snapshot` with `mode: "ax"` | Refused | An add-on cannot read the accessibility tree | `mode: "interactive"`, which is the default |
| `print_to_pdf` | Refused | An add-on can only open a save dialog and never gets the PDF | `take_screenshot {fullPage: true}`, or print to a PDF by hand |
| `performance_start_trace`, `performance_stop_trace` | Refused | Add-ons have no tracing | Use a Chromium browser, or Firefox's own Profiler |
| A very large screenshot | An error, never a cut picture: in WebP above 16,383 pixels on a side, in PNG and JPEG above about 65,000 | The limits of WebP and of Firefox | PNG or JPEG, or one element at a time (`selector`) |
| A screenshot of a tab in the background | Takes about a second | Firefox slows down timers in hidden tabs | Nothing to do |
| `webmcp_list_tools` | Answers `supported: false` | Firefox has no WebMCP, so no page offers tools of its own | The normal tools |
| **Size and emulation** | | | |
| `set_viewport`, `browser_resize`, `emulate {viewport}` | The tab moves into a small window of its own, and back with `emulate {reset: true}` or at the end of the session. That window has no sidebar | An add-on cannot give a page a size inside a tab | Nothing to do. Press the sidebar's shortcut in the window with your other tabs; pressed in the small one, it brings that window forward and says so |
| The same for a tab you may have opened yourself, or for a popup of yours | Error with the reason | AutoDOM moves and resizes only what is its own | `open_new_tab`, and set the size there |
| The same with a size that does not fit | Error with the size that Firefox made | The window may be too large for the screen or too small for Firefox | Another size |
| `emulate {viewport: {deviceScaleFactor}}` and `{isMobile}` | Refused | An add-on cannot change a page's pixel ratio, or make it behave as in a mobile browser | Leave them out: that sets only the size |
| `emulate` with `colorScheme`, `locale`, `timezone`, `touch` or `cpuThrottle`; all of `emulate_media` | Refused | Firefox has no way to do it for one tab only | Use a Chromium browser |
| `emulate {network}` with `uploadKbps`, or a preset such as `"slow-3g"` | Refused | An add-on cannot slow down what a page sends, and each preset does | `network: {latencyMs, downloadKbps}`. The error names the numbers for the preset. `"offline"` works |
| `emulate {network: {downloadKbps}}` | Counts unpacked bytes, so compressed answers come slower than in Chromium | Firefox gives an add-on only the unpacked ones | Take a higher number |
| `emulate` and `set_geolocation`: the site's service worker | Its requests keep the real user agent and network | Firefox does not count them to the tab | The reply's `note` says so |
| `emulate` and `set_geolocation`: `about:blank` and `srcdoc` frames, and a page from a service worker | May read the real values for a moment at first | They begin before AutoDOM can reach them | The `note` says when a page may have read the real values. Reload before you rely on them |
| `set_geolocation`: a page that already watches the location | That watch keeps the real place | It began before | Reload the page |
| `navigate` while the tab is emulated offline | Error; the page before stays | The request is stopped, so Firefox never leaves the page | `emulate {reset: true}` first |
| **Dialogs** | | | |
| `alert`, `confirm`, `prompt` that AutoDOM cannot answer | Firefox shows its own dialog, the action's reply says that only you can answer, and `handle_dialog` is refused with the reason: the page's security policy prevents it; AutoDOM did not open the tab; the setting is off; you have taken over the tab; no link to the server; nobody answered for 5 minutes; more than 5 dialogs in a tab or 50 in all; the page did not wait; the session has ended | AutoDOM holds a dialog by stopping a request of the page, and only in its own tabs | Answer it yourself. For tabs you lent: popup → Features → **Alert and confirm detection** → All tabs |
| "Leave this page?" | `navigate`, `close_tab` and `finish_session` are refused; the question stays open for you | An add-on can neither see nor answer it | Answer it yourself. Do not call `close_tab` again: Firefox then closes the tab without your answer |
| Dialogs in a tab that was open while the add-on was reloaded or updated | Firefox shows its own, and AutoDOM does not hear of it | The page still has what the earlier copy put there | Reload the page |
| **Network** | | | |
| `resourceType: "XHR"` or `"Fetch"` in `network_rules`, `har_entries`, `wait_for_request` | Refused | An add-on cannot tell `fetch` from `XMLHttpRequest`; both have the type XHR | Leave it out and use `urlPattern` |
| `network_rules` with `do: "mock"` | Answers only the `fetch` and asynchronous `XMLHttpRequest` calls of the page. Any other request that matches is cancelled, and the rule then shows `notDelivered`: a picture, a script, a page, an event stream, a request of a worker, a call by the first script of an `about:blank` frame. The server never gets it | An add-on cannot answer a request itself, so the answer is made in the page | Make the pattern match calls only, or use `block`, `delay` or `modify` |
| A mock with a `resourceType`, with a redirect (301, 302, 303, 307, 308), with a status outside 200 to 599, or with `Set-Cookie` | Refused | The answer is made in the page, which cannot do these | Mock the address that a redirect leads to; set cookies with `set_cookie` |
| A mock on a page that takes no scripts | Error, and no rule is applied | It needs a script in the page | Open a website first |
| What requests show, also in a HAR | `fetch` has the type XHR. Missing are what started a request, the times for DNS, connecting and TLS, the content of a multipart form, and the size when neither Firefox nor the server gives it (`-1` in a HAR) | Firefox does not tell | A Chromium browser, when you need them |
| Requests marked `uncertain` | The request may have failed. The field says why. `failedOnly` lists them; `har_entries` and `wait_for_request` with status `failed` leave them out and say so in `note` | For some answers of other websites, and of a service worker, Firefox does not say what the page got | Look at the page, or repeat the call by itself |
| Requests that a service worker answers | Can stay pending for up to 60 seconds, then `uncertain`. A cancelled one can show as `uncertain` | Firefox reports only that the worker was asked | Wait, or unregister the worker for the test |
| A `no-cors` request for text or JSON to another website over plain `http://`, in Firefox 153 (tried with 153.9) | The request never ends and stays `pending` in the network tools. In Firefox 162 it ends | A fault of that Firefox version, which happens without AutoDOM too | A newer Firefox, or `https://` |
| Calls refused by CORS | Shown as failed when `Access-Control-Allow-Origin` or the permission for cookies is missing. Other CORS failures show the server's status | Firefox reports the server's answer, not what the page got | Firefox's own console names the reason |
| **Console** | | | |
| `get_console_logs`: what came before | Messages from before the first call are missing, and so is what a page writes while it is being left | Firefox does not repeat them | Call it once, then `navigate {action: "reload"}` |
| `get_console_logs`: what the browser says | Deprecations and similar messages are missing. Failed loads and policy violations are there | Add-ons do not get them | Firefox's own console |
| `get_console_logs`: details | An object of a page's own class shows as "Object". An error in a script of another website shows only "Script error." A page that locked its console is not captured; the first entry says so | AutoDOM reads values without running code of the page | `evaluate_script` for one value |
| **Access to websites** | | | |
| With access to some websites only | Screenshots and recordings are refused with an error. Requests to other websites are missing in the network tools and in `wait_for_network_idle`, and `network_rules` and `emulate` do not reach them. Frames of other websites cannot be entered | Firefox hides those websites from the add-on | Allow access to all websites, see [above](#access-to-websites) |
| A PDF without access to websites | The error names the missing access, not the PDF viewer | Without access nothing tells the two apart | Allow access |
| **Recording and files** | | | |
| Tab recording | No sound, about 10 pictures a second, one pixel per CSS pixel. AutoDOM's icon and the page show **REC**, and the sign on the page is in the video too. It needs no permission of its own, works in the background and goes on after `finish_session`, which says so | Firefox gives an add-on no video or sound of a tab, so AutoDOM takes pictures | A screen recorder, when you need sound |
| `upload_file` | At most 20 MB per call, all files together; more is an error that names the limit | An add-on cannot open a file by its path, so the server reads the files and sends their contents | Several calls, or a Chromium browser, which has no such limit |
| `upload_file` asked for by the chat in the sidebar, when the chat uses an AI provider directly | Refused | No server takes part in that call | Choose the file by hand, or ask from your IDE or command-line tool |
| **Sidebar and updates** | | | |
| Alt+Shift+L | Opens the sidebar without the keyboard in it | Firefox leaves the keyboard with the page | Click the prompt |
| A click on a notification | Does not open the sidebar | Firefox does not count it as a click of yours | Click AutoDOM's icon |
| Chat answers by the browser's built-in model | Not available | The model is a feature of Chrome | Set up an AI provider in the settings |
| The ↻ button in the popup | Says how to look for an update | An add-on cannot ask Firefox to look | `about:addons` → gear button → **Check for Updates** |
| A temporary add-on | Gone after a restart, never updated | Firefox keeps only signed add-ons | Load it again |

**What a page can notice.** While AutoDOM answers a page's dialogs, or captures or mocks its requests, the
page can tell: `String(confirm)`, `String(console.log)` and `String(fetch)` print without the function's
name, and each dialog leaves an entry with a random address in the page's list of requests. That request
never reaches the site, but a page with a strict policy can find the address in its policy report. During a drag
the page's three functions for capturing the pointer are AutoDOM's.

## Limits in every browser

- **Clicks are made by script.** A page that checks `isTrusted` can tell. In Chromium browsers
  `trusted: true` sends real input instead.
- **Blocked windows.** A browser may block a window that a page opens on such a click. The reply then
  names it in `page_changes.popup_blocked`. It is not noticed when the page uses a `window.open` of its own,
  submits a form by script, uses a link with a named target, or opens the window after the action has
  ended.
- **What a drag did** is judged by its source (whether it moved or left), by the target of a drop (whether its
  elements or its text changed, numbers aside) and by scrolling. A target that changes its words by itself just
  then can be taken for an effect, and the larger the target is, the more likely is a change that has nothing to do
  with the drop. When the drag moves something else (a map, a canvas, a slider by its track),
  when the drop only sends a request, or when its target changes a moment later, `drag_and_drop` says
  `effect: false` with a hint to check the page. A drag from a point (`sourceX`/`sourceY`) has no source to
  look at.
- **A dialog from before AutoDOM worked in the tab** can only be answered by you.
- **Going back or forward** cannot always be proven. The reply then has `loaded: false` and a `note`, and
  counts as failed in a batch or script.
- **`wait_for_network_idle`** does not see the requests of a site's service worker. It does not wait for
  event streams, video, sockets, or requests that stay open for longer than 5 seconds (half of
  `timeout`, if that is more), and names those in `note`. With a short `timeout` a slow GET counts as one of them.
- **A tab that you may have opened yourself** from AutoDOM's page stays open at the end of the session.
  `finish_session` names it in `leftOpen`.
- **Checkboxes.** `fill_form` reports a box that the page puts back at once, but not one that the page
  puts back later with a timer.
- **With tab isolation off,** a page that keeps mouse and key events to itself can hide that a popup was
  opened by you. `close_popup` may then take it for AutoDOM's.
- **What a HAR does not mask** is in [docs/TOOLS.md](docs/TOOLS.md#what-a-har-does-not-mask).

In Chromium browsers only: when two frames of a page ask in a dialog at the same time, the browser
answers the first with Cancel, and only you can answer the second. And the first capture on a page that is
busy for longer than 15 seconds takes it for blocked.

## Status words

| Word | Dot | Meaning |
|---|---|---|
| Ready | green | This browser is linked and is the active one |
| In use | green | An agent is working in this browser right now |
| Standby | grey | Another linked browser is active. The line under the word names it; press **Use this browser** to switch |
| Set up AutoDOM | amber | The native helper is not installed. Run `npm install -g @aswincodes/autodom && autodom setup` (on Windows the popup names two commands, `npm install -g @aswincodes/autodom`, then `autodom setup`: PowerShell 5.1 rejects `&&`), then reopen this popup (from a clone: `setup.sh`, or `setup.ps1` on Windows, in your AutoDOM folder) |
| Problem | red | The link failed. The line under the word says why; open Bridge check |

With two or more browsers linked, the popup lists them under **Browsers** with
`active` or `standby`. Tool calls go to the active browser. Press **Use this
browser** in the one you want and the other popup follows by itself.

## Verifying the setup

`autodom status` (from a clone `./setup.sh --status`) checks every browser, AI tool and skill file that is set up and
names the fix for what is broken.

With the npm install, `autodom --version` prints the launcher and installed app
versions (`autodom X.Y.Z (app X.Y.Z)`); the popup saying **Ready** is the real
check. From a clone, let the self-test start a server on a port of its own, do the MCP handshake
and read the tool list:

```bash
cd autodom-extension
node scripts/mcp-selftest.mjs "$PWD/server/index.js" --port 9945
node server/index.js --stop --port 9945      # stops the server that the test leaves for a while
```

Every line starts with a check mark; the last one is `autodom_diagnostics reports a bridge role`.

## Using a custom port

By default AutoDOM uses port **9876**. To use a different port:

1. Run `autodom setup --port 9877` and tick your AI tools: their entries get the port. By hand, add `--port` to the
   MCP config: with the npm install `{ "command": "autodom", "args": ["--port", "9877"] }`, from a clone:

```json
{
  "mcpServers": {
    "autodom": {
      "command": "node",
      "args": ["/path/to/server/index.js", "--port", "9877"]
    }
  }
}
```

2. In the extension popup, open **Config** → **Advanced** and change the port number to match (e.g. `9877`). The extension reconnects on that port by itself.

## Troubleshooting

### With the npm install

The npm-installed server runs from the AutoDOM folder as `node …/AutoDOM/server/index.js`.
Use these commands for it; the
`pkill "autodom.*index.js"` patterns and `server/index.js` paths further down are for a clone.

| Step | macOS / Linux | Windows |
|---|---|---|
| Stop the bridge | `autodom --stop` | same |
| Kill zombie processes | `pkill -9 -f "AutoDOM/server/index.js"` | `Get-CimInstance Win32_Process -Filter "Name='node.exe'" \| Where-Object { $_.CommandLine -like '*AutoDOM*server*index.js*' } \| ForEach-Object { Stop-Process -Id $_.ProcessId -Force }` |
| Free port 9876 | `lsof -ti:9876 \| xargs kill -9` | `Get-NetTCPConnection -LocalPort 9876 -State Listen \| ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }` |
| Remove stale lock file | `rm -f "${TMPDIR:-/tmp}"/autodom-bridge-9876.json` | `Remove-Item "$env:TEMP\autodom-bridge-9876.json" -ErrorAction SilentlyContinue` |
| Check the command works | `autodom --version` (prints the launcher and app versions) | same |
| Restart MCP in IDE | Settings → Tools → MCP Servers → click restart/refresh on autodom | same |

If the IDE reports "Transport closed" right away, check that it can run `autodom` (see the tip in
step 3 of [Install with npm](#install-with-npm-recommended)), and run `autodom setup` again.

### "Transport closed" in IDE (from a clone)

The MCP bridge server process died or failed to start.

**macOS / Linux:**

| Step | Command / Action |
|---|---|
| Kill zombie processes | `pkill -9 -f "autodom.*index.js"` |
| Free port 9876 | `lsof -ti:9876 \| xargs kill -9` |
| Remove stale lock file | `rm -f "${TMPDIR:-/tmp}"/autodom-bridge-9876.json` |
| Verify server starts (from a clone) | `node scripts/mcp-selftest.mjs "$PWD/server/index.js" --port 9945` |
| Check path is absolute (from a clone) | The `args` value in your MCP config must start with `/` |
| Restart MCP in IDE | Settings → Tools → MCP Servers → click restart/refresh on autodom |

**Windows (PowerShell):**

| Step | Command / Action |
|---|---|
| Kill zombie node processes | `Get-CimInstance Win32_Process -Filter "Name='node.exe'" \| Where-Object { $_.CommandLine -like '*autodom*index.js*' } \| ForEach-Object { Stop-Process -Id $_.ProcessId -Force }` |
| Free port 9876 | `Get-NetTCPConnection -LocalPort 9876 -State Listen \| ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }` |
| Remove stale lock file | `Remove-Item "$env:TEMP\autodom-bridge-9876.json" -ErrorAction SilentlyContinue` |
| Verify server starts (from a clone) | `node scripts\mcp-selftest.mjs "$PWD\server\index.js" --port 9945` |
| Check path is absolute (from a clone) | The `args` value in your MCP config must be a full path (use forward slashes or escaped backslashes inside JSON) |

### "AutoDOM is not linked to a browser"

Older bridges word this error "Chrome extension is not connected".

The bridge is running but the extension hasn't connected via WebSocket.

| Step | Action |
|---|---|
| Open popup | Click the AutoDOM icon in the browser toolbar, then the gear |
| Read the status word | **Set up AutoDOM** or **Problem**: the line under the word says what to do |
| Reload extension | `chrome://extensions` → find AutoDOM → click refresh icon |
| Check port | Make sure the port in the popup (Config → Advanced) matches the server's port (default 9876) |
| Verify bridge is listening | macOS/Linux: `lsof -ti:9876` &nbsp;•&nbsp; Windows: `Get-NetTCPConnection -LocalPort 9876 -State Listen` |

### Extension shows "Ready" but IDE says tools are unavailable

The extension connected to a zombie bridge process that the IDE no longer controls. (With the
npm install, use the commands in [With the npm install](#with-the-npm-install) instead of the
ones below, which match a clone's path.)

```bash
# macOS / Linux — kill everything and let the IDE start fresh:
pkill -9 -f "autodom.*index.js"
rm -f "${TMPDIR:-/tmp}"/autodom-bridge-9876.json
```

```powershell
# Windows (PowerShell) equivalent:
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -like '*autodom*index.js*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Remove-Item "$env:TEMP\autodom-bridge-9876.json" -ErrorAction SilentlyContinue
```

Then restart the MCP server from your IDE settings.

### High CPU from orphaned node processes

AutoDOM versions before 9.0.0 could leave orphaned bridge processes (PPID=1) that spin at 100% CPU
(these commands match a clone's path; with the npm install use `pkill -9 -f "AutoDOM/server/index.js"`
from [With the npm install](#with-the-npm-install)):

```bash
# Find them:
ps aux | grep "index.js" | grep -v grep

# Kill any with high CPU:
pkill -9 -f "autodom.*index.js"
```

The current version cleans these up when it starts.

### High CPU during normal use

If AutoDOM uses noticeable CPU without zombie processes, set these variables in your MCP config (with the npm install, keep `"command": "autodom"` and add the same `env` block):

```json
{
  "mcpServers": {
    "autodom": {
      "command": "node",
      "args": ["/path/to/server/index.js"],
      "env": {
        "AUTODOM_HEARTBEAT_MS": "30000",
        "AUTODOM_INACTIVITY_TIMEOUT": "300000"
      }
    }
  }
}
```

| Variable | Default | What it does |
|---|---|---|
| `AUTODOM_HEARTBEAT_MS` | `3000` | Parent/launcher liveness check interval (ms). Higher = less CPU, but an orphaned bridge holds the port for longer. |
| `AUTODOM_INACTIVITY_TIMEOUT` | `600000` | The server stops after this time without use (ms). `300000` = 5 min, `0` = never. |

`AUTODOM_WIRE_LOG` and `AUTODOM_DEBUG` must be off: they are for debugging. All variables are in
[docs/CONFIGURATION.md](docs/CONFIGURATION.md#variables).

AutoDOM also runs a small script (the session border) in every open tab; closing tabs you do not need helps.

### Node.js version too old

```bash
node -v   # must be v20.19+, v22.12+, or v23+
```

Update via:

```bash
# macOS (Homebrew)
brew install node

# Ubuntu / Debian
curl -fsSL https://deb.nodesource.com/setup_lts.x | sudo -E bash -
sudo apt-get install -y nodejs

# Windows
# Download from https://nodejs.org
```

### Extension won't load — Manifest V3 error

Make sure you selected the `extension/` folder (the one containing `manifest.json`), not the parent `autodom-extension/` folder.

### Tools fail on chrome:// pages

Chrome extensions cannot inject scripts into `chrome://` URLs, `chrome-extension://` pages, or the Chrome Web Store. Navigate to a regular `http://` or `https://` page first. Firefox closes its own pages (`about:`) and Mozilla's add-on site in the same way.

## Incognito and private windows

AutoDOM works in normal windows only, until you allow more:

| Browser | Setting |
|---|---|
| Chrome, Brave, Ulaa | `chrome://extensions`, **Details** at AutoDOM, turn on **Allow in Incognito** (Brave: **Allow in Private**) |
| Edge | `edge://extensions`, **Details** at AutoDOM, turn on **Allow in InPrivate** |
| Firefox | `about:addons`, click AutoDOM, set **Run in Private Windows** to **Allow** |

The browser restarts AutoDOM when you change it. Sessions in normal windows go on; one in incognito ends, and
its tabs stay open for you to close. What agents can do and see then is in
[docs/SESSIONS.md](docs/SESSIONS.md#incognito-and-private-windows) and [SECURITY.md](SECURITY.md#incognito-windows).

## Stopping the server

With the npm install, run `autodom --stop`. From a clone:

```bash
cd autodom-extension/server

# Stops the bridge on port 9876 (add --port for another one):
node index.js --stop

# Or force-kill:
pkill -f "autodom.*index.js"
```

## Uninstalling

1. Run `autodom uninstall` (from a clone `./setup.sh --uninstall`) and tick what should go, or use `--all`. It takes out
   the entries, skill files and helper registrations that setup added and that are still as it wrote them. Everything
   else stays and is named with what to do by hand: entries you made yourself or with a version before 10.1, also those
   that setup only pointed to another AutoDOM (it names the backup from before). Backups stay, also the ones that the
   uninstall makes. Remove those entries from your IDE config.
   The Firefox profile of `dev-persistent` is deleted as a whole, and only if setup's record says that setup made it;
   else it is named and left. Close that Firefox first.
2. Remove the extension from `chrome://extensions` (Firefox: `about:addons`)
3. Delete the `autodom-extension/` folder (from a clone). For the npm install, first stop the
   bridge (`autodom --stop`), then run `npm uninstall -g @aswincodes/autodom`
   and delete the `~/AutoDOM` folder (`%USERPROFILE%\AutoDOM` on Windows, or the folder
   `AUTODOM_APP_DIR` named). The npm install's leftovers are listed in step 5.
4. Clean up any leftover processes from a clone:

**macOS / Linux:**

```bash
pkill -f "autodom.*index.js"
rm -f "${TMPDIR:-/tmp}"/autodom-bridge-*.json
```

**Windows (PowerShell):**

```powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -like '*autodom*index.js*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Remove-Item "$env:TEMP\autodom-bridge-*.json" -ErrorAction SilentlyContinue
```

5. Leftover processes and lock files of the npm install (the server there runs from
   `…/AutoDOM/server/index.js`, which the patterns above do not match):

```bash
# macOS / Linux
pkill -f "AutoDOM/server/index.js"
rm -f "${TMPDIR:-/tmp}"/autodom-bridge-*.json
```

```powershell
# Windows (PowerShell)
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -like '*AutoDOM*server*index.js*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Remove-Item "$env:TEMP\autodom-bridge-*.json" -ErrorAction SilentlyContinue
```

6. Your saved workflows and scripts, the audit log and other data stay in `~/.autodom`. Delete that folder if
   you do not need them. A managed policy is removed with `enterprise/install.sh --remove`
   ([UPDATES.md](UPDATES.md#removing)).
