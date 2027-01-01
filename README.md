# AutoDOM

AutoDOM lets an AI agent in your IDE or terminal use your real browser: open pages, read them, click, type,
fill in forms, and look at console and network. It works with every client that speaks MCP (Model Context
Protocol) over stdio, such as GitHub Copilot, JetBrains AI Assistant, Claude Code, Claude Desktop, Cursor,
Codex and Gemini CLI, and with Chromium browsers and [Firefox](#firefox).

It has two parts, which talk to each other on your computer only:

```
MCP client  <-- stdio -->  AutoDOM server  <-- ws://127.0.0.1:9876 -->  browser extension
(IDE, CLI)                 server/                                      extension/
```

The server checks each call, applies the [risk level](docs/TOOLS.md#risk-levels) of the tool and shortens long
results. The extension carries the call out in the browser. Several clients can use one browser at the same
time, each conversation in its own tabs.

- [Requirements](#requirements)
- [Install](#install)
- [Connect your AI tool](#connect-your-ai-tool)
- [Check that it works](#check-that-it-works)
- [Use](#use)
- [Firefox](#firefox)
- [Configuration](#configuration)
- [Security](#security)
- [Troubleshooting](#troubleshooting)
- [Documentation](#documentation)

Version history: [CHANGELOG.md](CHANGELOG.md). **Updating to 10.0.0?** Agents now have to pass a session id:
read [the upgrade steps](CHANGELOG.md#1000) first.

## Requirements

| | |
|---|---|
| Node.js | 20.19+, 22.12+ or 23+ (`node -v`) |
| Browser | A Chromium browser (Chrome, Edge, Brave, Arc, Ulaa, Vivaldi, ...) or Firefox 153 or newer |
| Client | Any MCP client that starts a server over stdio |
| Port | `9876` on `127.0.0.1` ([another port](INSTALL.md#using-a-custom-port)) |

You need no administrator rights, except for the [managed install](#other-ways-to-install).

## Install

```bash
npm install -g @aswincodes/autodom && autodom setup
```

In Windows PowerShell 5.1, which does not accept `&&`, run the two commands one after the other:

```powershell
npm install -g @aswincodes/autodom
autodom setup
```

`autodom setup` asks what to set up, with what it finds on your computer already ticked:

```text
  Browsers
  › [x] Google Chrome
    [ ] Microsoft Edge (not found on this computer)
  Space: on or off   a: all   Enter: go on   Ctrl-C: stop
```

1. **Tick** your browsers, the AI tools that may use them, and where you want the
   [skill file](INSTALL.md#the-agent-guide-as-a-skill).
2. **Look** at the list of every file that will change, and confirm. Only AutoDOM's own entry is added to a settings
   file; the rest of it stays, and a backup is kept beside it.
3. **Add the extension.** A browser lets only you do that. Setup opens the `extension` folder and the extensions page:
   turn on **Developer mode** and drag the folder onto the page, or press **Load unpacked** and paste the path, which
   setup has copied. It waits until the browser is linked, then goes on with the next one.
4. **Restart** the AI tools that it names.

Run it again at any time, for example for a second browser. What is set up already stays as it is.

| Command | What it does |
|---|---|
| `autodom setup --dry-run` | Shows what would change, and changes nothing |
| `autodom setup --browsers chrome,firefox --clients claude-code,cursor --yes` | Without questions, for scripts |
| `autodom status` | What is set up, what is broken, and how to mend it |
| `autodom firefox` | Opens the Firefox with the unsigned add-on, if setup made one ([Firefox](#firefox)) |
| `autodom uninstall` | Takes out what setup added, and only that. To remove AutoDOM itself, run `autodom --stop` after it, then `npm uninstall -g @aswincodes/autodom`, see [INSTALL.md](INSTALL.md#uninstalling) |

**Not tested:** setup on Windows and Linux, and with browsers other than Chrome and Firefox. The settings files of the
AI tools are written as their documentation says, but not every tool was tried with them. `autodom setup --help` lists
all names and options.

- The server and the extension are copied to `~/AutoDOM` (`%USERPROFILE%\AutoDOM` on Windows) and run from
  there. AutoDOM keeps that folder up to date itself, see [UPDATES.md](UPDATES.md).
- `npx -y @aswincodes/autodom` works too. Global installs with pnpm do not: the first start fails with an
  error that says so.
- npm 11 may warn that it skipped the package's install scripts. That is harmless: `autodom setup` does the
  same work.

[INSTALL.md](INSTALL.md) has the options of `autodom setup`, another folder than `~/AutoDOM`, and how to
uninstall.

### Other ways to install

- **From a clone of [the repository](https://github.com/eziocode/autodom-extension), or for many computers:** `setup.sh` and `setup.ps1` install the server's packages and then ask the same questions. With `--company-policy` they
  also install the extension by browser policy, which needs administrator rights. The managed policy path is for
  Chrome and Edge, and best-effort for Brave; Arc, Ulaa, and other browsers use the unpacked/manual path. See
  [INSTALL.md](INSTALL.md#from-a-clone-development-fleets) and [enterprise/README.md](enterprise/README.md).
- **Moving from a clone to the npm install:** `autodom setup` ticks the AI tools that still start the clone and changes
  them when you confirm. See [INSTALL.md](INSTALL.md#install-with-npm-recommended).

## Connect your AI tool

`autodom setup` does this for the tools in the table. By hand: the MCP server is the command `autodom`, without arguments:

```json
{ "mcpServers": { "autodom": { "command": "autodom" } } }
```

On Windows most clients cannot start npm's `autodom.cmd` directly. Use this there:

```json
{ "mcpServers": { "autodom": { "command": "cmd", "args": ["/c", "autodom"] } } }
```

| Client | Where |
|---|---|
| Claude Code | run `claude mcp add --scope user autodom -- autodom` (on Windows `-- cmd /c autodom`) |
| Claude Desktop | `claude_desktop_config.json`; macOS: `~/Library/Application Support/Claude/` |
| Cursor | `~/.cursor/mcp.json` |
| VS Code | `.vscode/mcp.json` in a project, or `mcp.json` of your user profile, which setup uses; the key is `servers`, not `mcpServers` |
| JetBrains IDEs | Settings → Tools → MCP Servers |
| Codex | `~/.codex/config.toml`: `[mcp_servers.autodom]` with `command = "autodom"` |
| Gemini CLI | `~/.gemini/settings.json` |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` |

The **Config** tab of AutoDOM's popup ([how to open it](#check-that-it-works)) shows the snippet for each of these, ready to copy. The
paths for all systems, and the entry for a clone, are in [INSTALL.md](INSTALL.md#step-3--configure-your-ide).
Restart the client after you changed its configuration.

## Check that it works

`autodom --version` prints the versions of the command and of the installed app. AutoDOM's settings,
called **the popup** here and in its messages, show one word. To open them, click AutoDOM's icon in the
browser's toolbar, then the gear in the side panel (Firefox: sidebar).

| Word | Meaning |
|---|---|
| Ready | This browser is linked, and tool calls go to it |
| In use | An agent is working in it right now |
| Standby | Another linked browser is the active one; press **Use this browser** to switch |
| Set up AutoDOM | The native helper is missing; run the line that the popup shows |
| Problem | The link failed; the line under the word says why, and Bridge check can fix it |

The extension links to the server by itself; there is nothing to click.

## Use

Ask your agent for something in the browser, for example "Open example.com and tell me what the page says".
It works in background tabs of its own, in a tab group named after the task. Your own tabs are left alone
unless you ask it to use one.

A click on AutoDOM's icon opens the side panel. You approve held actions there, change the settings, and can
chat with an AI provider or command-line tool of your choice.

### Sessions

Every conversation has its own **session** with its own tabs. The agent gets this rule from the server:

```text
Your first browser call: pass task:"2-4 words naming the work" (it names the tab group).
The reply gives you a session id; pass session:"<id>" on every later call, including
run_code and finish_session. Never use an id you were not given.
```

```js
navigate { url: "https://example.com/docs", task: "Docs dashboard" }
// ... session: ses_0123456789abcdef (pass session:"ses_0123456789abcdef" on every later call)
click { ref: "@e12", session: "ses_0123456789abcdef" }
finish_session { session: "ses_0123456789abcdef" }
```

An agent that leaves the id out gets `SESSION_REQUIRED`, and one that names a tab of another session or of yours
gets `TAB_IN_USE`. All codes, and what the agent does then, are in [docs/SESSIONS.md](docs/SESSIONS.md#errors).

A page you opened is never closed or left by an agent, also not in a tab that the agent created. Sessions
share your browser profile, so two of them on one site use the same login. The rules for tabs, when a session
ends, and the limits are in [docs/SESSIONS.md](docs/SESSIONS.md).

### Incognito and private windows

Say "in incognito" or "in a private window", and the agent works there. An agent may also choose it for a task
that needs a clean, logged-out state; the reply then gives the reason. Normal windows stay the default.

First allow it once: on the browser's extensions page, AutoDOM's **Details**, **Allow in Incognito**. In
Firefox: `about:addons`, AutoDOM, **Run in Private Windows**. Without that the agent gets a clear error and
opens nothing. AutoDOM saves nothing about these tabs, and sessions in incognito share their logins with each
other. With access allowed, agents can see title and address of your private tabs when they list tabs. See
[docs/SESSIONS.md](docs/SESSIONS.md#incognito-and-private-windows).

### Tools

An agent sees 22 tools at first, enough to use a page; `use_tool` finds and calls all the others. They cover
console and network, HAR recordings, cookies and storage, uploads and downloads, frames, drag and drop,
emulation, PDF, video, and more. [docs/TOOLS.md](docs/TOOLS.md) lists them all.

- **Scripts:** with `run_code` an agent does several steps in one call. See [docs/CODE_MODE.md](docs/CODE_MODE.md).
- **Workflows:** record a task once and repeat it without a model, also on a schedule. See
  [docs/WORKFLOWS.md](docs/WORKFLOWS.md) and [AUTOMATION.md](AUTOMATION.md).

## Firefox

> **At the moment there is no signed add-on,** and a normal Firefox keeps no other. Until there is one you can load the
> add-on for one session from a clone, or keep it in Firefox ESR, Developer Edition or Nightly.

Run `autodom setup` and tick Firefox. Setup finds out which Firefox you have and offers what works there:

| Way | Firefox | Stays after a restart | Needs |
|---|---|---|---|
| `signed` (**not tested yet**) | every edition | yes | a file signed by Mozilla; setup downloads it |
| `dev-persistent` | ESR, Developer Edition, Nightly | yes, in a profile of its own | a clone |
| `dev` | every edition | no | a clone |

[INSTALL.md](INSTALL.md#firefox) explains each.

The add-on has the same tools, with the same names and answers. A tool or option that Firefox does not allow
says so: `<tool or option> is not possible in Firefox: <reason>`.

- **Version:** Firefox 153 or newer. It is the first version in which an add-on can aim an action at one exact
  page, and the current long-term version (ESR).
- **Tested with** Firefox 153 ESR (153.9) and 162 on macOS, without a signature. Not tested: the signed way, Windows, Linux, and an update that
  Firefox makes by itself.

The main limits:

- no real mouse input, so native sliders and some lists cannot be dragged, and a click opens no new window:
  the reply gives its address instead;
- no PDF, performance trace or accessibility snapshot;
- no emulation of colour scheme, language, time zone, touch, CPU speed or pixel ratio (size, user agent,
  location, offline, latency and download speed work);
- no `execute_code` and `evaluate_script` on pages whose security policy forbids such code;
- a mock answers only the page's own `fetch` and `XMLHttpRequest` calls;
- recordings have no sound, and uploads take at most 20 MB per call.

[INSTALL.md](INSTALL.md#firefox) has every step, access to websites, and
[all limits](INSTALL.md#limits-in-firefox) with the reason and what to do instead.

## Configuration

Settings of the server are environment variables in the `env` block of the MCP entry. These are the ones
needed most; [docs/CONFIGURATION.md](docs/CONFIGURATION.md) has all of them, the HTTP ports, and the settings
for clients that limit the number of tools.

| Variable | Purpose |
|---|---|
| `AUTODOM_CONFIRM_MODE=true` | Every destructive call waits for your approval |
| `AUTODOM_ALLOWED_DOMAINS`, `AUTODOM_BLOCKED_DOMAINS` | The sites an agent may, or may not, change; comma separated |
| `AUTODOM_FILE_DIRS` | More folders for uploads and exports |
| `AUTODOM_SESSIONS=single` | One shared session, for a client that cannot pass a session id |
| `AUTODOM_TOOLS=full` | Shows the client every tool instead of 22 |
| `AUTODOM_OUTPUT=full` | Does not shorten results |

The port is an argument: `autodom --port 9877`. Set the same port in the popup (Config → Advanced).

## Security

- The server listens on `127.0.0.1` only. Browser and server prove themselves to each other before anything
  passes between them; `autodom revoke` cuts off everything that is linked.
- Uploads, cookie values and another site's logged-in data need your approval. Only you can give it, inline in
  the client or in the side panel, not the agent.
- What password fields hold is hidden in every tool result, and typed text is masked in the audit
  and error logs.
- A web page can write orders to the agent that reads it, and no wording makes a model immune to that. Limits
  and approvals are the boundary.
- Nothing is sent to AutoDOM's authors. Page content goes to your AI tool, and to the AI provider that you set
  up for the chat.

[SECURITY.md](SECURITY.md) has the details, the permissions of the extension, and how to report a
vulnerability.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Something does not work after the setup | `autodom status` names what is broken, with the fix |
| Popup shows Problem or Set up AutoDOM | Read the line under the word; run Bridge check, then Fix; reload the extension; check that the port (Config → Advanced) is the server's |
| Popup shows Standby | Another browser is the active one; press **Use this browser** |
| IDE lists no tools, or says "Transport closed" | Check that it can run `autodom` (in a clone: an absolute path to `server/index.js`), run `node -v`, restart the IDE. More steps in [INSTALL.md](INSTALL.md#troubleshooting) |
| Calls fail with `SESSION_REQUIRED` | The agent did not pass its session id. For a client that cannot, set `AUTODOM_SESSIONS=single` |
| "Secondary server could not reach primary" or "owns neither the WebSocket port" after an update | That AI tool still runs a server from before 9.0.0. Restart the tool; do not run `--stop`, which would stop the new server |
| Tool calls fail on `chrome://` or Web Store pages, or in Firefox on `about:` pages or Mozilla's add-on site | Browsers close these pages to extensions |
| Firefox: "AutoDOM has no access to websites" | Open the sidebar and press **Allow access to websites** |
| "... is not possible in Firefox" | The error says why; [INSTALL.md](INSTALL.md#limits-in-firefox) says what to do instead |
| Console or network tools ask for permission | They ask once per site, by design |
| Output looks cut | Follow the `recall {id:"..."}` hint, or pass `verbose: true` |
| Port in use | Stop the server that holds it: `autodom --stop`. Or use [another port](INSTALL.md#using-a-custom-port) |
| A fork or development build cannot link | Its extension ID is not known: see [SECURITY.md](SECURITY.md#who-may-link-to-the-server) |
| Chat: `Ollama 403` | Start Ollama with `OLLAMA_ORIGINS="chrome-extension://*,moz-extension://*,http://localhost,http://127.0.0.1"` |
| Chat: model not found | Pick an installed model in the provider settings |
| Update status looks stale | Popup → Status → Updates → **Clear extension cache** |

More in [INSTALL.md](INSTALL.md#troubleshooting) and [UPDATES.md](UPDATES.md#troubleshooting).

## Documentation

| Document | Contents |
|---|---|
| [INSTALL.md](INSTALL.md) | npm install, clone, each IDE, Firefox and its limits, ports, troubleshooting, uninstall |
| [docs/TOOLS.md](docs/TOOLS.md) | All tools, risk levels, dragging, step snapshots, output compaction, HAR recordings |
| [docs/SESSIONS.md](docs/SESSIONS.md) | Whose tab it is, when a session ends, limits |
| [docs/CONFIGURATION.md](docs/CONFIGURATION.md) | Variables, HTTP ports, which tools a client sees |
| [docs/CODE_MODE.md](docs/CODE_MODE.md) | Scripts with `run_code`, and what they save |
| [docs/WORKFLOWS.md](docs/WORKFLOWS.md) | Record, replay, export, schedule; approval rules, take-over, audit log |
| [AUTOMATION.md](AUTOMATION.md) | Automation without an AI model |
| [UPDATES.md](UPDATES.md) | How each kind of install is updated, managed installs |
| [SECURITY.md](SECURITY.md) | Linking, approvals, logs, permissions, updates |
| [enterprise/README.md](enterprise/README.md) | Force-install policies for many computers |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | Repository layout, tests, builds, adding a tool |
| [docs/RELEASE-SIGNING.md](docs/RELEASE-SIGNING.md), [docs/NPM-PUBLISH.md](docs/NPM-PUBLISH.md) | For the maintainer: signing and publishing |
| [docs/FIREFOX-REVIEW-NOTES.md](docs/FIREFOX-REVIEW-NOTES.md) | What Mozilla's reviewers are told about the Firefox add-on |
| [docs/FIREFOX-LISTING.md](docs/FIREFOX-LISTING.md) | The texts of the add-on's page at Mozilla, with the privacy policy |

## License

MIT, as declared in `server/package.json`.
