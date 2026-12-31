# AutoDOM — Installation Guide

## Prerequisites

| Requirement | Minimum Version | How to Check |
|---|---|---|
| **Node.js** | v20.19+, v22.12+, or v23+ | `node -v` |
| **npm** | (bundled with Node.js) | `npm -v` |
| **Chromium-based browser** | Chrome/Edge for managed installs; Brave best-effort; other MV3 browsers use unpacked/manual installation | Browser-specific policy support varies |
| **Firefox** (instead of a Chromium browser) | 153 | See [Firefox](#firefox) |
| **IDE with MCP support** | See supported IDEs below | — |

### Supported IDEs

| IDE | MCP Config |
|---|---|
| **IntelliJ IDEA / WebStorm / PyCharm / GoLand / Rider** | Settings → Tools → MCP Servers |
| **VS Code / Cursor** | `.vscode/mcp.json` in workspace root |
| **Claude Desktop** | macOS: `~/Library/Application Support/Claude/...` &nbsp;•&nbsp; Win: `%APPDATA%\Claude\...` &nbsp;•&nbsp; Linux: `~/.config/Claude/...` |
| **Gemini CLI** | `~/.gemini/settings.json` (Win: `%USERPROFILE%\.gemini\settings.json`) |

### Port Requirement

AutoDOM uses **TCP port 9876** on localhost for the WebSocket bridge between the server and extension. Verify it is free before setup:

| OS | Check | Free it |
|---|---|---|
| **macOS / Linux** | `lsof -ti:9876` (should print nothing) | `lsof -ti:9876 \| xargs kill -9` |
| **Windows (PowerShell)** | `Get-NetTCPConnection -LocalPort 9876 -State Listen -ErrorAction SilentlyContinue` | `Get-NetTCPConnection -LocalPort 9876 -State Listen \| ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }` |

---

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
same work (it copies AutoDOM to `~/AutoDOM` and registers the native helper). You do not need
`--allow-scripts`.

1. **Install** with the line above. It needs Node.js v20.19+, v22.12+, or v23+.
2. **Add the extension as `autodom setup` shows.** Setup opens the `extension` folder in your
   file manager with it selected, copies the folder's path, and opens your browser's
   extensions page. Turn on **Developer mode**, then drag the folder onto the page (or press
   **Load unpacked** and paste the path). Setup waits until the extension links to the bridge
   and prints `Linked: <browser>`. If it times out it prints what to check; run
   `autodom setup` again at any time (for example for a second browser). Flags:
   `--port <n>`, `--browser <id|none>` (pick the browser to open, or `none` to open no page),
   `--no-wait`, and two that stay in force for later runs and updates:
   - `--browser-dir <folder>`: a Chromium browser or profile folder that setup does not know (for example
     one started with `--user-data-dir`, or Ulaa on Linux). `chrome://version` shows it as "Profile
     Path"; leave out the last name (`Default`). macOS and Linux only.
   - `--extension-id <id>`: a build of AutoDOM with an ID of its own. The server needs that ID too, see
     [SECURITY.md](SECURITY.md).

   To forget both, run `node scripts/native-host-install.mjs --uninstall` from a clone or a share bundle, then
   setup again.
3. **Point your AI tool at AutoDOM.** The MCP server is the command `autodom` with no
   arguments. Put this in your IDE's MCP config (locations in the table above):

   ```json
   { "mcpServers": { "autodom": { "command": "autodom" } } }
   ```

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

Then restart your IDE and open the AutoDOM popup: it should say **Ready** (see
[Status words](#status-words)).

> **Already installed from a clone?** You can keep using the clone (run `./setup.sh`, or
> `setup.ps1` on Windows, there as before), or let `autodom setup` do the move. Do not mix the
> two: with both registered, which folder serves the browser depends on which one started first.
> What `autodom setup` does for a clone install:
>
> - **Old IDE entries.** In a terminal it asks `[Y/n]` for each old entry it finds and rewrites
>   the ones you accept to the command `autodom`. Before each rewrite it keeps a backup named
>   `<file>.autodom-backup-<YYYYMMDD-HHMMSS>` next to the file. Press Ctrl-C or Ctrl-D at a
>   prompt to stop setup there: the remaining entries are left as they are and nothing else is
>   changed. Without a terminal it changes nothing and lists the entries it found, so you can
>   change them yourself.
> - **The old bridge.** An old bridge is asked to stop once nothing is using it (not when you
>   declined every old entry). If it cannot be asked, setup says to restart your AI tools and
>   then prints the command that stops it; until then the browser still links through the old
>   bridge.
> - **The extension.** Step 2 tells you to remove the AutoDOM you loaded from the old folder,
>   then drag the highlighted `extension` folder onto the page. An AutoDOM installed by your
>   company stays as it is.
>
> Your clone is left as it is. The popup offers the same move: a banner reading **AutoDOM now
> installs with npm and updates itself.** and a **Move to the npm install** section in the
> **Config** tab. That tab also shows a snippet to copy for Claude Code, Claude Desktop, Codex,
> Cursor, VS Code, JetBrains (Copilot and AI Assistant), Gemini CLI and Windsurf.

### Where it lives

`npm install -g` also runs a postinstall step that prepares `~/AutoDOM`
(`%USERPROFILE%\AutoDOM` on Windows; set `AUTODOM_APP_DIR` to use another folder) and
registers the native helper.

Two things to know about `AUTODOM_APP_DIR`. Give it a full path: `~` is not expanded (a value
of `~/AutoDOM2` names a folder called `~` in the current folder). And set it where every
AutoDOM process sees it, not only in one shell: the native helper is started by the browser,
which does not see a variable you exported in a terminal, so set it in your login environment
(for example `launchctl setenv` on macOS, `~/.profile` or `environment.d` on Linux, or the user
environment variables on Windows), then restart the browser and your IDE. It does nothing under `sudo`, outside a global install, or when
`AUTODOM_SKIP_POSTINSTALL` is set, and it never fails the install; `autodom setup` does the
same work and reports any problem. The server and the extension run from `~/AutoDOM`, not from
npm's folder, so the extension path you load stays put. AutoDOM keeps both halves of
`~/AutoDOM` up to date itself (see [UPDATES.md](UPDATES.md)); `npm update -g @aswincodes/autodom` is
needed only when AutoDOM tells you the launcher itself is too old. `autodom --version` shows
the launcher and installed app versions.

---

## From a clone (development, fleets)

Run AutoDOM from a git checkout or a share bundle instead: Quick Setup and Manual Setup
below, up to [Firefox](#firefox), are that path.

### Quick Setup

#### macOS / Linux

```bash
cd autodom-extension
./setup.sh

# Skip the silent-install policy enrollment (manual `Load unpacked` flow):
./setup.sh --no-auto-update

# Add a second MCP server entry on another port:
./setup.sh --name autodom-edge --port 9877
```

#### Windows (PowerShell)

```powershell
cd autodom-extension
powershell -ExecutionPolicy Bypass -File .\setup.ps1

# Skip the silent-install policy enrollment:
.\setup.ps1 -NoAutoUpdate

# Add a second MCP server entry on another port:
.\setup.ps1 -Name autodom-edge -Port 9877
```

> **Windows alternative:** in **Git Bash** you can run the same `./setup.sh` script. **WSL** counts as another system: a server
> in WSL links only with a browser that also runs inside WSL, because the helper of a browser on Windows cannot
> read that server's token. The same holds for a container.

Both scripts will:

- ✅ Check a supported Node.js version (v20.19+, v22.12+, or v23+) is installed
- ✅ Install server dependencies (`npm install`)
- ✅ Auto-configure all detected IDEs (JetBrains, VS Code, Cursor, Claude Desktop, Gemini CLI)
- ✅ On macOS/Linux: enable AutoDOM for both **GitHub Copilot** and **JetBrains AI Assistant**
- ✅ **Write and verify Chromium force-install policy files** for Chrome/Edge
  and best-effort Brave. Single sudo / UAC prompt.

After the script finishes:

1. **Restart Chrome / Edge / Brave once**, then open the browser policy page
   and confirm `ExtensionSettings` is active for AutoDOM. Only then should the
   browser install and update it from the GitHub Pages channel.
2. **Restart your IDE** so it picks up the new MCP config.
3. Open the AutoDOM popup in the browser → confirm it says **Ready** (see [Status words](#status-words)).
4. Your AI agent now has access to AutoDOM's browser-automation tool suite.

If you ran with `--no-auto-update` / `-NoAutoUpdate`, install the extension
manually:

- Open `chrome://extensions` (or `edge://extensions`, `brave://extensions`).
- Enable **Developer mode** (top-right toggle).
- Click **Load unpacked** → select the `extension/` folder.

> **Need to roll this out to many machines?** See **[UPDATES.md](UPDATES.md)**
> for fleet-management notes (Group Policy / Intune / MDM / Ansible).

---

### Manual Setup

#### Step 1 — Install Server Dependencies

```bash
cd autodom-extension/server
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

The MCP server config is the same JSON everywhere — only the file location differs.

> **⚠ The path to `index.js` must be absolute.** Relative paths fail because the IDE's working directory is unpredictable.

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

If autodom does not appear in the AI Assistant list, the server definition from Copilot's config needs to be registered. The `setup.sh` / `setup.ps1` script handles this by writing both `McpToolsStoreService.xml` and `llm.mcpServers.xml`. To do it manually, create or edit the per-IDE `options/llm.mcpServers.xml`:

| OS | JetBrains options dir |
|---|---|
| **macOS** | `~/Library/Application Support/JetBrains/<IDE><version>/options/` |
| **Windows** | `%APPDATA%\JetBrains\<IDE><version>\options\` |
| **Linux** | `~/.config/JetBrains/<IDE><version>/options/` |

Add an entry with `name="autodom"` and `enabled="true"` inside the `<commands>` block.

##### VS Code / Cursor

Create `.vscode/mcp.json` in your workspace root:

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

##### Claude Desktop

Edit the Claude Desktop config (path varies by OS):

| OS | Config Path |
|---|---|
| **macOS** | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| **Windows** | `%APPDATA%\Claude\claude_desktop_config.json` |
| **Linux** | `~/.config/Claude/claude_desktop_config.json` |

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

##### Gemini CLI

Edit `~/.gemini/settings.json` (Windows: `%USERPROFILE%\.gemini\settings.json`):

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

##### Codex CLI

Add the server to `~/.codex/config.toml`:

```toml
[mcp_servers.autodom]
command = "node"
args = ["/absolute/path/to/autodom-extension/server/index.js"]
```

##### Claude Code

```bash
claude mcp add autodom -- node /absolute/path/to/autodom-extension/server/index.js
```

##### Optional: the agent guide as a skill

AutoDOM serves a short guide for the model itself (the working loop, choosing
elements, waiting, what to do when a call fails): MCP resources
`autodom://guide/<topic>`, the `autodom_task` prompt, and `code_api {guide:"start"}`
for clients that read neither. Nothing needs installing for that.

Agents that load skills from disk can also be given the same text as a skill:
copy `skills/autodom/` into the agent's skills folder (Claude Code:
`~/.claude/skills/autodom/`). The file is generated from `server/guide.js`.

> **Windows path note:** Use forward slashes or escaped backslashes inside JSON, e.g. `"C:/dev/autodom-extension/server/index.js"` or `"C:\\dev\\autodom-extension\\server\\index.js"`.

#### Step 4 — Check the link

1. **Restart your IDE** after changing MCP config
2. Click the AutoDOM icon in the browser toolbar
3. The popup should show **Ready** (green dot). The extension links to the bridge by itself; there is no Connect button
4. If it shows **Set up AutoDOM** or **Problem**, read the line under the word (see [Status words](#status-words))
5. In your IDE, AutoDOM should appear as an available MCP server with its browser tools

## Firefox

Needs Firefox 153 or newer. Start Firefox at least once before `autodom setup`, so that setup
finds its folder and can register the native helper there.

### Install the signed add-on

1. Run `autodom setup` and choose Firefox (or `autodom setup --browser firefox`). It prints the
   link of the add-on:
   <https://eziocode.github.io/autodom-extension/autodom-firefox.xpi>
2. Open the link in Firefox and confirm the install. The popup should say **Ready** (see
   [Status words](#status-words)).

Release versions of Firefox install only add-ons signed by Mozilla, so the link works from the first
AutoDOM version whose add-on was signed. Until then it answers "page not found". When you choose
Firefox, setup looks whether the link works, and says so when nothing is published yet. The
temporary install below is then the only way.

Firefox updates the installed add-on by itself ([UPDATES.md](UPDATES.md#firefox)).

### Temporary install (development)

From a clone:

```bash
node scripts/dev-firefox.mjs
```

This builds the add-on and starts Firefox with it, in a new profile that is removed when Firefox
closes. `FIREFOX_BIN` names another Firefox. Both scripts in this section need `bash`, `rsync` and
`zip`.

To load it into your own profile instead, run `node scripts/build-extensions.mjs`, open
`about:debugging#/runtime/this-firefox`, press **Load Temporary Add-on…** and pick
`dist/firefox/manifest.json`.

**A temporary add-on is gone after a restart of Firefox.** Load it again each time. Firefox does
not update it.

### Limits in Firefox

- **`upload_file` takes at most 20 MB per call**, all files together. Firefox does not let an
  add-on open a file by its path, so the bridge reads the files and sends their contents. A larger
  upload fails with an error that names the limit. Chromium browsers have no such limit.
- **The chat is a sidebar.** Click AutoDOM's icon in the toolbar, or press Alt+Shift+K, to open or
  close it. Alt+Shift+L opens it too, but Firefox leaves the keyboard with the page: click the prompt
  before you type. A click on an AutoDOM notification cannot open the sidebar; it tells you to use the icon.
  A popup window has no sidebar and no icon: use them in the window with your tabs.
- **You can take away AutoDOM's access to websites**, in `about:addons`. Page tools then answer that
  it is missing, and the sidebar shows **Allow access to websites**. With access to some websites
  only, AutoDOM works on those, but cannot take screenshots or record a tab. Nothing has to be
  restarted after you allow it.
- **A tab recording has no sound** and takes about 10 pictures a second. It needs no permission, and
  goes on while the tab is in the background. Meanwhile AutoDOM's icon and the page show **REC**.
- Some tools and options do not exist in Firefox. They return
  `<tool or option> is not possible in Firefox: <reason>`.

---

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

---

## Verifying the Setup

With the npm install, `autodom --version` prints the launcher and installed app
versions (`autodom X.Y.Z (app X.Y.Z)`); the popup saying **Ready** is the real
check. From a clone, run a quick sanity check from your terminal:

```bash
cd autodom-extension/server
echo '{}' | node index.js 2>&1 | head -10
```

You should see:

```
🚀 AutoDOM Bridge Server Started (Primary)
🌐 WebSocket listening on: ws://127.0.0.1:9876
```

Press `Ctrl+C` to stop.

---

## Using a Custom Port

By default AutoDOM uses port **9876**. To use a different port:

1. In your MCP config, add `--port`. With the npm install the arguments go to the
   server as they are (`{ "command": "autodom", "args": ["--port", "9877"] }`); also run
   `autodom setup --port 9877` so setup waits on that port. From a clone:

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

---

## Troubleshooting

### With the npm install

The npm-installed server runs from the AutoDOM folder as `node …/AutoDOM/server/index.js`
(use `AUTODOM_APP_DIR` instead of `~/AutoDOM` if you set it). Use these commands for it; the
`pkill "autodom.*index.js"` patterns and `server/index.js` paths further down are for a clone.

| Step | macOS / Linux | Windows |
|---|---|---|
| Stop the bridge | `node ~/AutoDOM/server/index.js --stop` | PowerShell: `node $HOME\AutoDOM\server\index.js --stop` &nbsp;•&nbsp; cmd: `node %USERPROFILE%\AutoDOM\server\index.js --stop` |
| Kill zombie processes | `pkill -9 -f "AutoDOM/server/index.js"` | `Get-CimInstance Win32_Process -Filter "Name='node.exe'" \| Where-Object { $_.CommandLine -like '*AutoDOM*server*index.js*' } \| ForEach-Object { Stop-Process -Id $_.ProcessId -Force }` |
| Free port 9876 | `lsof -ti:9876 \| xargs kill -9` | `Get-NetTCPConnection -LocalPort 9876 -State Listen \| ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }` |
| Remove stale lock file | `rm -f /tmp/autodom-bridge-9876.json` | `Remove-Item "$env:TEMP\autodom-bridge-9876.json" -ErrorAction SilentlyContinue` |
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
| Remove stale lock file | `rm -f /tmp/autodom-bridge-9876.json` |
| Verify server starts (from a clone) | `cd server && echo '{}' \| node index.js 2>&1 \| head -10` |
| Check path is absolute (from a clone) | The `args` value in your MCP config must start with `/` |
| Restart MCP in IDE | Settings → Tools → MCP Servers → click restart/refresh on autodom |

**Windows (PowerShell):**

| Step | Command / Action |
|---|---|
| Kill zombie node processes | `Get-Process node -ErrorAction SilentlyContinue \| Where-Object { $_.Path -like '*autodom*' } \| Stop-Process -Force` |
| Free port 9876 | `Get-NetTCPConnection -LocalPort 9876 -State Listen \| ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }` |
| Remove stale lock file | `Remove-Item "$env:TEMP\autodom-bridge-9876.json" -ErrorAction SilentlyContinue` |
| Verify server starts (from a clone) | `cd server; '{}' \| node index.js 2>&1 \| Select-Object -First 10` |
| Check path is absolute (from a clone) | The `args` value in your MCP config must be a full path (use forward slashes or escaped backslashes inside JSON) |

### "AutoDOM is not linked to a browser"

Older bridges word this error "Chrome extension is not connected".

The bridge is running but the extension hasn't connected via WebSocket.

| Step | Action |
|---|---|
| Open popup | Click the AutoDOM icon in the browser toolbar |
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
rm -f /tmp/autodom-bridge-9876.json
```

```powershell
# Windows (PowerShell) equivalent:
Get-Process node -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -like '*autodom*' } |
    Stop-Process -Force
Remove-Item "$env:TEMP\autodom-bridge-9876.json" -ErrorAction SilentlyContinue
```

Then restart the MCP server from your IDE settings.

### High CPU from orphaned node processes

Previous sessions may have left orphaned bridge processes (PPID=1) that spin at 100% CPU
(these commands match a clone's path; with the npm install use `pkill -9 -f "AutoDOM/server/index.js"`
from [With the npm install](#with-the-npm-install)):

```bash
# Find them:
ps aux | grep "index.js" | grep -v grep

# Kill any with high CPU:
pkill -9 -f "autodom.*index.js"
```

The current version auto-cleans these on startup, but old zombies from before the fix must be killed manually once.

### High CPU / Fan Noise During Normal Use

If AutoDOM causes noticeable CPU usage even without zombie processes, tune these environment variables in your MCP config (with the npm install, keep `"command": "autodom"` and add the same `env` block):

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
| `AUTODOM_BOOTSTRAP_WAIT` | `12000` | How long a tool call waits for the primary/proxy election to settle (ms). |
| `AUTODOM_INACTIVITY_TIMEOUT` | `600000` | Session idle timeout (ms). `300000` = 5 min, `0` = never. |
| `AUTODOM_TOOL_TIMEOUT` | `30000` | Max time per tool call (ms). |
| `AUTODOM_WIRE_LOG` | `0` | Set to `1` only for debugging: writes every message, typed text included, to `~/.autodom/logs/wire.log`. |
| `AUTODOM_DEBUG` | `0` | Set to `1` for verbose stderr diagnostics. |

Also check browser tabs — the extension's content scripts (chat panel, session border) are injected into **every open tab**. Close tabs you're not actively automating.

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

Chrome extensions cannot inject scripts into `chrome://` URLs, `chrome-extension://` pages, or the Chrome Web Store. Navigate to a regular `http://` or `https://` page first.

---

## Stopping the Server

With the npm install, run `node ~/AutoDOM/server/index.js --stop` (PowerShell:
`node $HOME\AutoDOM\server\index.js --stop`; cmd: `node %USERPROFILE%\AutoDOM\server\index.js --stop`).
From a clone:

```bash
cd autodom-extension/server

# Graceful stop (finds and kills any running bridge on port 9876):
node index.js --stop

# Or force-kill:
pkill -f "autodom.*index.js"
```

---

## Uninstalling

1. Remove the MCP server entry from your IDE config
2. Remove the extension from `chrome://extensions` (Firefox: `about:addons`)
3. Delete the `autodom-extension/` folder (from a clone). For the npm install, first stop the
   bridge (`node ~/AutoDOM/server/index.js --stop`; PowerShell `node $HOME\AutoDOM\server\index.js --stop`,
   cmd `node %USERPROFILE%\AutoDOM\server\index.js --stop`), then run `npm uninstall -g @aswincodes/autodom`
   and delete the `~/AutoDOM` folder (`%USERPROFILE%\AutoDOM` on Windows, or the folder
   `AUTODOM_APP_DIR` named). The npm install's leftovers are listed in step 5.
4. Clean up any leftover processes from a clone:

**macOS / Linux:**

```bash
pkill -f "autodom.*index.js"
rm -f /tmp/autodom-bridge-*.json
```

**Windows (PowerShell):**

```powershell
Get-Process node -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -like '*autodom*' } |
    Stop-Process -Force
Remove-Item "$env:TEMP\autodom-bridge-*.json" -ErrorAction SilentlyContinue
```

5. Leftover processes and lock files of the npm install (the server there runs from
   `…/AutoDOM/server/index.js`, which the patterns above do not match):

```bash
# macOS / Linux
pkill -f "AutoDOM/server/index.js"
rm -f /tmp/autodom-bridge-*.json
```

```powershell
# Windows (PowerShell)
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -like '*AutoDOM*server*index.js*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Remove-Item "$env:TEMP\autodom-bridge-*.json" -ErrorAction SilentlyContinue
```
