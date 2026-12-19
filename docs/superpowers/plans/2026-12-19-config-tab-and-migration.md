# Config Tab and Migration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The popup's Config tab gives a ready snippet for every IDE and agent tool, and the popup tells clone and share-bundle users that AutoDOM now installs with npm. It also tells them when this copy is updated by hand, when a version is behind, and when the launcher needs `npm update -g autodom`. `autodom setup` then does the move: it rewrites old IDE entries after asking, keeps backups, and retires the old bridge.

**Architecture:** Two pure popup modules decide what to show. `mcp-snippets.js` builds a snippet per tool, and `notices.js` decides which banner or notice applies, from the status the service worker already sends. `popup.js` only writes their results into the DOM. The worker adds versions and the helper's install info to its status. On the server, a pure-ish module (`server/setup/ide-configs.js`, file I/O injected) finds and rewrites AutoDOM entries in each tool's config. `autodom setup` uses it, then asks the old bridge to retire once nothing uses it, through a new token-only frame.

**Tech Stack:** Node 20.19+/22.12+/23+ ESM (`server/`), Chrome MV3 (`extension/`), `node --test` unit tests (`tests/*.test.mjs`), process tests (`server/test/*.cjs`).

**Spec:** `docs/superpowers/specs/2026-12-18-zero-setup-local-install-design.md`. This plan covers section 7, section 10, and the popup parts of sections 2 and 8 that plan 2 left as data only: the notice for a copy loaded elsewhere, the "which side is older" notice, and the `npm update -g autodom` notice. Plans 1 and 2 are merged (eziocode/autodom-extension#15, #16).

Work on branch `feat/config-tab-migration`, cut from `main` at `62203f0`.

## Global Constraints

- The install line is exactly `npm install -g autodom && autodom setup`. The MCP entry everywhere is the command `autodom` with no arguments. On Windows it is `{ "command": "cmd", "args": ["/c", "autodom"] }`. A non-default port adds `--port <n>` after `autodom`.
- The product's folder is `~/AutoDOM` (`AUTODOM_APP_DIR` overrides it).
- Banner copy: the title is exactly `AutoDOM now installs with npm and updates itself.` The buttons are exactly `Show me how`, `Remind me later` and `Don't show again`. "Remind me later" hides the banner for 7 days (604 800 000 ms). The Config tab entry is exactly `Move to the npm install`.
- The Config tab's tool picker lists exactly these tools, in this order: Claude Code, Claude Desktop, Codex, Cursor, VS Code, JetBrains (Copilot and AI Assistant), Gemini CLI, Windsurf.
- `autodom setup` asks before changing each IDE entry and keeps a backup of every file it changes. It leaves the old clone or folder untouched, and leaves a policy-installed extension as it is.
- No test, and no command an implementer runs, may write to the real home folder, the real `~/AutoDOM`, any real IDE config file, a real browser's `NativeMessagingHosts` folder or the Windows registry. None may open a real file manager or browser, write the real clipboard, or use ports 9876–9880. Tests pass temporary folders (`home`, `env`) and fake I/O.
- Tool names, schemas and behaviour do not change. `extension/manifest.json` keeps its `key` and is not edited.
- A map card that cites changed code is updated in the same task. Then run `python3 -I map/_tools/index.py objects/<cluster>` and `python3 -I map/_tools/links.py map`.
- Popup modules follow `extension/popup/link-view.js`: an IIFE that sets one global and also `module.exports`, loaded by a `<script>` tag before `popup.js`, and unit-tested with `node:vm` like `tests/popup-link-view.test.mjs`.
- Line numbers below are from `main` at `62203f0`. Find code by name.

## Review Focus

1. **A user with several AutoDOM entries in one file** (for example `autodom` and `autodom-edge --port 9877`). Each entry is asked about separately, and each keeps its own port. → Task 5.
2. **An IDE config that is not valid JSON, has comments, or is a symlink** (a dotfiles repo). The file is reported as "could not read" and left untouched, with no backup or write. A symlink is written through to its target, never replaced by a plain file. → Task 5.
3. **A file that already has `autodom` pointing at `~/AutoDOM`** next to an old entry. Only the old one is offered, and running setup twice changes nothing the second time. → Task 5.
4. **The popup opened while the bridge is not linked, or linked to an older bridge without `install` or `version`.** Not linked: no banner. Linked to an older bridge without `install`: the migrate banner shows (rule 1: `unknown` counts as old, spec §10). No `version`: no version notice. Never a thrown error. → Task 2.
5. **"Don't show again" pressed, then the user moves to npm and later back to a clone.** The banner stays hidden, because the dismissal is permanent, and the Config tab entry is still there. → Tasks 2 and 4.

---

### Task 1: Snippets for every tool (pure)

**Files:**
- Create: `extension/popup/mcp-snippets.js`
- Test: `tests/popup-mcp-snippets.test.mjs`

**Interfaces:**
- Consumes: nothing.
- Produces:

```js
globalThis.AutoDOMSnippets = { TOOLS, snippetFor };
// TOOLS: Array<{ id, name }> in this order:
//   claude-code "Claude Code", claude-desktop "Claude Desktop", codex "Codex", cursor "Cursor",
//   vscode "VS Code", jetbrains "JetBrains (Copilot and AI Assistant)", gemini "Gemini CLI", windsurf "Windsurf"
// snippetFor(id, { platform: "mac" | "win" | "linux", port: number }) ->
//   { where: string, kind: "cli" | "json" | "toml" | "steps", text: string }
```

Rules:
- `entry` means `{ "command": "autodom" }`. On `win` it is `{ "command": "cmd", "args": ["/c", "autodom"] }`. A port other than 9876 adds `"args"` (or extends them) with `"--port", "<n>"`.
- `claude-code`: kind `cli`, where `Terminal`, text `claude mcp add --scope user autodom -- autodom`. On `win`: `claude mcp add --scope user autodom -- cmd /c autodom`. (`--scope user`: every project; final-review fix wave.) The port is appended as ` --port <n>`.
- `claude-desktop`: kind `json`, text `{"mcpServers":{"autodom": entry}}` pretty-printed with 2 spaces. Where is `~/Library/Application Support/Claude/claude_desktop_config.json` (mac), `%APPDATA%\Claude\claude_desktop_config.json` (win), or `~/.config/Claude/claude_desktop_config.json` (linux).
- `codex`: kind `toml`, where `~/.codex/config.toml` (win `%USERPROFILE%\.codex\config.toml`). Text is `[mcp_servers.autodom]` + newline + `command = "autodom"`, plus an `args = [...]` line only when there are args. On win: `command = "cmd"` and `args = ["/c", "autodom"]`.
- `cursor`: json `mcpServers`, where `~/.cursor/mcp.json` (win `%USERPROFILE%\.cursor\mcp.json`).
- `vscode`: json `{"servers":{"autodom":{"type":"stdio", ...entry}}}`, where `.vscode/mcp.json in your project, or run "MCP: Add Server" from the Command Palette`.
- `jetbrains`: kind `steps`. Text: `Settings → Tools → MCP Servers → + → stdio. Name: autodom. Command: autodom` (win: `Command: cmd  Arguments: /c autodom`), with ` Arguments: --port <n>` appended for a custom port. Then a newline and `AI Assistant: Settings → Tools → AI Assistant → MCP Servers → enable autodom`. Where: `Your JetBrains IDE settings`.
- `gemini`: json `mcpServers`, where `~/.gemini/settings.json` (win `%USERPROFILE%\.gemini\settings.json`).
- `windsurf`: json `mcpServers`, where `~/.codeium/windsurf/mcp_config.json` (win `%USERPROFILE%\.codeium\windsurf\mcp_config.json`).
- An unknown id returns `null`.

- [ ] **Step 1: Write the failing tests.** Load the module with `vm` and compare with `JSON.parse(JSON.stringify(x))`:

```
"tools are listed in the spec's order": TOOLS.map(t => t.name) deep-equals
  ["Claude Code","Claude Desktop","Codex","Cursor","VS Code","JetBrains (Copilot and AI Assistant)","Gemini CLI","Windsurf"]
"Claude Code is one command": snippetFor("claude-code",{platform:"mac",port:9876}) deep-equals
  { where:"Terminal", kind:"cli", text:"claude mcp add --scope user autodom -- autodom" }
"a custom port reaches every snippet": for each TOOLS id with platform "linux", port 9877 → text contains "9877"
"Windows uses cmd /c": snippetFor("cursor",{platform:"win",port:9876}).text parsed as JSON
  → mcpServers.autodom deep-equals { command:"cmd", args:["/c","autodom"] }
"JSON snippets parse": for every id whose kind is "json", JSON.parse(text) does not throw, on mac and win, ports 9876 and 9877
"VS Code uses servers with type stdio": JSON.parse(snippetFor("vscode",{platform:"mac",port:9876}).text)
  deep-equals { servers:{ autodom:{ type:"stdio", command:"autodom" } } }
"Codex TOML": snippetFor("codex",{platform:"mac",port:9876}).text === '[mcp_servers.autodom]\ncommand = "autodom"'
"Claude Desktop path per platform": the where for mac, win and linux equals the three paths above
"unknown tool": snippetFor("nope",{platform:"mac",port:9876}) === null
```

- [ ] **Step 2: Run them to see them fail.** `node --test tests/popup-mcp-snippets.test.mjs` → FAIL, file not found.
- [ ] **Step 3: Implement** `extension/popup/mcp-snippets.js`.
- [ ] **Step 4: Run them to see them pass.** Same command → PASS, 9 tests.
- [ ] **Step 5: Commit.** `feat: popup snippets for every MCP client`

---

### Task 2: Which notice to show (pure)

**Files:**
- Create: `extension/popup/notices.js`
- Test: `tests/popup-notices.test.mjs`

**Interfaces:**
- Consumes: the `GET_STATUS` fields as Task 3 produces them (`linked`, `install`, `serverVersion`, `extensionVersion`, `setupCommand`).
- Produces:

```js
globalThis.AutoDOMNotices = { notices, REMIND_LATER_MS, INSTALL_LINE };
// REMIND_LATER_MS = 604800000; INSTALL_LINE = "npm install -g autodom && autodom setup"
// notices({ status, dismissed, now }) -> Array<Notice>, most important first, at most one of each id
//   status: { linked: boolean, install: { bridge, extension, launcherUpdate }, serverVersion: string|null,
//             extensionVersion: string, setupCommand: string }
//   dismissed: { migrate?: { until: number } | { forever: true }, elsewhere?: { version: string } }
//   Notice: { id: "migrate" | "elsewhere" | "launcher" | "skew", tone: "info" | "warn",
//             title: string, detail: string, command: string | null,
//             actions: Array<"show-how" | "remind-later" | "never" | "dismiss" | "how-to-switch"> }
```

Rules, applied in this order:
1. **`migrate`**: when `status.linked` is true and `install.bridge` is `clone`, `bundle` or `unknown`, and it is not dismissed (`forever`, or `until > now`).
   - title: `AutoDOM now installs with npm and updates itself.`
   - detail: `Your browser is using AutoDOM from a downloaded folder. Moving takes a minute and keeps your settings.`
   - command: `INSTALL_LINE`; actions: `["show-how","remind-later","never"]`; tone `info`.
2. **`elsewhere`**: when `install.bridge` is `owned`, `install.extension` is `elsewhere`, and `dismissed.elsewhere?.version` differs from `extensionVersion`.
   - title: `This copy of AutoDOM is updated by hand.`
   - detail: `It was loaded from a folder other than ~/AutoDOM/extension, so updates do not reach it.`
   - command: `null`; actions: `["how-to-switch","dismiss"]`; tone `info`.
3. **`launcher`**: when `install.launcherUpdate` is true.
   - title: `Update the AutoDOM command.`
   - detail: `This AutoDOM needs a newer launcher than the one npm installed.`
   - command: `npm update -g autodom`; actions: `[]`; tone `warn`.
4. **`skew`**: when `serverVersion` is set and differs from `extensionVersion` (compared numerically per part, `X.Y.Z`).
   - App older: title `The AutoDOM app (v<s>) is older than this extension (v<e>).`
   - Extension older: title `This extension (v<e>) is older than the AutoDOM app (v<s>).`
   - detail: `It updates itself shortly.` when `install.bridge` is `owned` and `install.extension` is `owned`. Otherwise `Update both from the same release: ` + `status.setupCommand`.
   - command: `null`; actions: `[]`; tone `warn`.
- A missing or malformed `status` (no `install`, versions null) returns `[]` without throwing.

- [ ] **Step 1: Write the failing tests.** Load the module with `vm`:

```
"a clone bridge shows the migration banner": status {linked:true, install:{bridge:"clone",extension:"unknown",launcherUpdate:false},
    serverVersion:"8.5.0", extensionVersion:"8.5.0", setupCommand:"./setup.sh"} → one notice; id "migrate";
    title "AutoDOM now installs with npm and updates itself."; command "npm install -g autodom && autodom setup";
    actions ["show-how","remind-later","never"]
"an older bridge counts as old": install.bridge "unknown", linked true → a "migrate" notice
"not linked: no banner": linked false, install.bridge "clone" → []
"remind me later lasts seven days": dismissed {migrate:{until: now + REMIND_LATER_MS}} → no migrate;
    with now advanced by REMIND_LATER_MS + 1 → migrate again
"don't show again is forever": dismissed {migrate:{forever:true}} → no migrate even 10 years later
"the owned folder shows no banner": install {bridge:"owned",extension:"owned"} with equal versions → []
"a copy from elsewhere is told once per version": owned/elsewhere → "elsewhere" with actions ["how-to-switch","dismiss"];
    with dismissed {elsewhere:{version: extensionVersion}} → none; with a different extensionVersion → shown again
"an old launcher is named": launcherUpdate true → a "launcher" notice with command "npm update -g autodom"
"version skew names the older side": serverVersion "8.4.0", extensionVersion "8.10.0" →
    title "The AutoDOM app (v8.4.0) is older than this extension (v8.10.0)."; the reverse case gives the other title
"skew on the owned folder fixes itself": owned/owned with skew → detail "It updates itself shortly."
"order is migrate, elsewhere, launcher, skew": a status that triggers several → ids in that order
"nothing breaks on an empty status": notices({}) and notices({status:{}}) deep-equal []
```

- [ ] **Step 2: Run them to see them fail.** `node --test tests/popup-notices.test.mjs` → FAIL.
- [ ] **Step 3: Implement** `extension/popup/notices.js`.
- [ ] **Step 4: Run them to see them pass.** Same command → PASS, 12 tests.
- [ ] **Step 5: Commit.** `feat: popup notice rules for migration, copies, launcher and versions`

---

### Task 3: The worker reports versions and the helper's install

**Files:**
- Modify: `extension/background/service-worker.js`: `_onWsConn_SERVER_INFO` (`:5043`), `GET_STATUS` (`:5934`), `broadcastStatus`, the runtime-message handler
- Test: `tests/sw-install-info.test.mjs` (harness `tests/helpers/sw-harness.mjs`, as `tests/sw-install-place.test.mjs` uses it)
- Modify: `map/processes/connect-handshake.md`, `map/objects/bridge/app-folder.md`

**Interfaces:**
- Consumes: `SERVER_INFO { version, install }` (plan 2); `_nativeHostRequest("version")`, whose reply is `{ ok, version, node, install: { kind, root }, launcherVersion }` (plan 2).
- Produces:
  - `GET_STATUS` and `STATUS_UPDATE` gain `linked: boolean` (same as `connected`), `serverVersion: string | null` (from the last `SERVER_INFO.version` on the live link, cleared when the link is lost for longer than `LINK_BLIP_GRACE_MS`), and `extensionVersion: string` (`chrome.runtime.getManifest().version`).
  - A new runtime request `{ type: "GET_INSTALL_INFO" }` responds with `{ helper: { ok, version, launcherVersion, kind, root } | { ok: false }, appExtensionDir: string | null }`. `appExtensionDir` is `<install.root>/extension` when the live or last helper-reported kind is `owned`, otherwise null. It calls the helper at most once per 10 s and caches the reply in memory.

- [ ] **Step 1: Write the failing tests:**

```
"status carries both versions": SERVER_INFO {version:"8.5.0", install:{kind:"owned",root:"/h/AutoDOM",marker:"m",launcherUpdate:false}}
    → GET_STATUS.serverVersion === "8.5.0", .extensionVersion === the harness manifest version, .linked === true
"an older bridge has no server version until it says one": SERVER_INFO without version → serverVersion === null
"a long drop clears the server version": after linking, close the socket and advance past LINK_BLIP_GRACE_MS → serverVersion === null
"install info comes from the helper": the native-message stub answers version with
    {ok:true, version:"8.5.0", node:"v22", install:{kind:"owned", root:"/h/AutoDOM"}, launcherVersion:"8.5.0"}
    → GET_INSTALL_INFO deep-equals { helper:{ok:true,version:"8.5.0",launcherVersion:"8.5.0",kind:"owned",root:"/h/AutoDOM"},
      appExtensionDir:"/h/AutoDOM/extension" }
"no helper": the stub answers {ok:false, unavailable:true} → helper.ok === false and appExtensionDir === null
"the helper is asked at most once per ten seconds": two GET_INSTALL_INFO calls 1 s apart → one native request
```

- [ ] **Step 2: Run them to see them fail.** `node --test tests/sw-install-info.test.mjs` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to see them pass.** Run the new file, then `node --test tests/sw-install-place.test.mjs tests/sw-always-link.test.mjs tests/bridge-check.test.mjs` → all pass.
- [ ] **Step 5: Update the map cards** and run the two map tools.
- [ ] **Step 6: Commit.** `feat: worker reports versions and the helper's install`

---

### Task 4: Popup banner, notices and the new Config tab

**Files:**
- Modify: `extension/popup/popup.html`: a notice area at the top of `<main class="app-main">`, above the tabs' content, plus the Config tab (`#tab-config`, `:612`); `<script>` tags for `mcp-snippets.js` and `notices.js` before `popup.js`
- Modify: `extension/popup/popup.js`: remove `generateConfigs` (`:2620`) and its callers; render notices and the Config tab; handle the buttons
- Modify: `extension/popup/popup.css`
- Modify: `map/objects/browser-runtime/popup.md`

**Interfaces:**
- Consumes: `AutoDOMSnippets` (Task 1), `AutoDOMNotices` (Task 2), `GET_STATUS` and `GET_INSTALL_INFO` (Task 3).
- Produces: nothing other tasks use. Storage keys (`chrome.storage.local`): `noticeDismissals` is `{ migrate?: {until}|{forever:true}, elsewhere?: {version} }`.

The notice area:

```
┌─────────────────────────────────────────────────────────┐
│ AutoDOM now installs with npm and updates itself.        │   title (bold)
│ Your browser is using AutoDOM from a downloaded folder…  │   detail
│ npm install -g autodom && autodom setup          [Copy]  │   command row, only when command is set
│ [Show me how]  [Remind me later]  [Don't show again]     │   the notice's actions
└─────────────────────────────────────────────────────────┘
```

- It shows the first notice from `AutoDOMNotices.notices(...)` on every tab, and the rest are listed under it. It re-renders on every status refresh (the 2 s poll and `STATUS_UPDATE`).
- `Show me how` and `How to switch` open the Config tab and expand the "Move to the npm install" section.
- `Remind me later` stores `{ until: Date.now() + REMIND_LATER_MS }`, `Don't show again` stores `{ forever: true }`, and `Dismiss` stores `{ version: extensionVersion }`. Each hides the notice at once.
- Text is written with `textContent` only. The area has `role="status"`.

The Config tab, top to bottom:
1. **Install.** The install line with a Copy button. When `GET_INSTALL_INFO.helper.ok` is true: `✓ Installed — v<version>`, plus ` (launcher v<launcherVersion>)` when known. Otherwise: `Not installed yet`.
2. **Connect your tools.** A `<select>` with the `TOOLS` names. Below it, `where`, the snippet in a `<pre>`, and a Copy button. The platform is taken from `navigator.userAgentData?.platform` or `navigator.platform` (`mac` / `win` / `linux`, default `linux`), and the port from the stored `mcpPort` (default 9876). The last chosen tool is remembered in `chrome.storage.local.configTool`.
3. **Add AutoDOM to another browser.** A `<details>` holding the three steps (turn on Developer mode; drag the `extension` folder onto the extensions page or press Load unpacked; done), the folder path (`appExtensionDir`, or `~/AutoDOM/extension` when unknown) with a Copy button, and the line `Or run: autodom setup`.
4. **Move to the npm install.** A `<details>`, always present, holding:
   1. Run `npm install -g autodom && autodom setup` (Copy). It asks before changing your IDE settings and keeps a backup.
   2. On the extensions page, remove the AutoDOM you loaded from the old folder, then add the `extension` folder it opens.
   3. Restart your IDEs.
   4. Your old folder is left as it is; delete it when you no longer need it.
5. **Advanced.** The existing port field stays as it is. The "Server Path" block, the old MCP Config and TOML blocks, the destinations table and the port note are removed.

- [ ] **Step 1: Implement** the markup, CSS and rendering above, using the existing popup classes (`panel`, `config-block`, `copy-btn`, `config-code`, `field-hint`).
- [ ] **Step 2: Check.** `node --check extension/popup/popup.js && node --test tests/popup-link-view.test.mjs tests/popup-mcp-snippets.test.mjs tests/popup-notices.test.mjs` → all pass. Grep `extension/popup/` for `serverPath`, `mcpConfig`, `tomlConfig`, `generateConfigs` → nothing left, except the `serverPath` storage key if another feature still reads it (say which in the report).
- [ ] **Step 3: Build check.** `bash scripts/build-chrome.sh`: the zip contains `popup/mcp-snippets.js` and `popup/notices.js`. Delete the untracked `dist/`.
- [ ] **Step 4: Update** the map card and run the two map tools.
- [ ] **Step 5: Commit.** `feat: popup migration banner, notices and a Config tab for every tool`

Live check, handed to the owner (it cannot be automated here): open the popup linked to a clone bridge, and check the banner, its three buttons and the Config tab sections.

---

### Task 5: Find and rewrite AutoDOM entries in IDE configs

**Files:**
- Create: `server/setup/ide-configs.js`
- Test: `tests/setup-ide-configs.test.mjs`
- Modify: `map/objects/bridge/app-folder.md`

**Interfaces:**
- Consumes: `upsertStore` / `ensureAiServerEnabled` patterns from `scripts/jetbrains-mcp-upsert.mjs` (read the store the same way); `renameWithRetrySync` from `server/app-home.js`.
- Produces:

```js
export function configLocations({ platform, home, env }): Array<{ tool: string, file: string, format: "json-mcpServers" | "json-servers" | "json-claude-code" | "toml-codex" | "jetbrains-store" }>
// tool names as in the popup (Task 1) plus "VS Code (user)", "Copilot (JetBrains)";
// macOS/Linux/Windows paths:
//   Claude Desktop  ~/Library/Application Support/Claude/claude_desktop_config.json | %APPDATA%\Claude\… | ~/.config/Claude/…   json-mcpServers
//   Claude Code     ~/.claude.json                                                                  json-claude-code (top-level mcpServers and every projects[*].mcpServers)
//   Codex           ~/.codex/config.toml                                                            toml-codex
//   Cursor          ~/.cursor/mcp.json                                                              json-mcpServers
//   VS Code         ~/.vscode/mcp.json (json-mcpServers, what setup.sh writes) and the user mcp.json:
//                   ~/Library/Application Support/Code/User/mcp.json | %APPDATA%\Code\User\mcp.json | ~/.config/Code/User/mcp.json   json-servers
//   Copilot (JetBrains) ~/.config/github-copilot/intellij/mcp.json (win %USERPROFILE%\.config\…)     json-servers
//   JetBrains       <JetBrains options dir>/<IDE><ver>/options/McpToolsStoreService.xml for each IDE folder found
//                   (~/Library/Application Support/JetBrains | %APPDATA%\JetBrains | ~/.config/JetBrains)   jetbrains-store
//   Gemini CLI      ~/.gemini/settings.json                                                         json-mcpServers
//   Windsurf        ~/.codeium/windsurf/mcp_config.json                                             json-mcpServers

export function findOldEntries({ locations, appDir, readFile, exists, realpath }):
  { entries: Array<{ tool, file, format, name: string, scope: string | null, oldCommand: string, oldArgs: string[], port: number | null }>,
    unreadable: Array<{ tool, file, error: string }> }
// An entry is an old AutoDOM entry when its command plus args name a file matching /[\\/]server[\\/](index|cli|wrapper)\.js$/
// whose install root (two folders up) is not appDir (real paths compared), and its name or that path matches /autodom/i;
// or when it runs `npx` with "autodom-server". `port` is the value after "--port" in its args, else null.
// An entry already running `autodom` (or `cmd /c autodom`) is not old. A file that fails to parse goes into `unreadable`.

export function rewriteEntry(entry, { platform, readFile, writeFile, copyFile, realpath, now }):
  { backup: string }
// Replaces only that entry's command and args with the new form (Global Constraints; port kept), and keeps every other
// field and entry. Backup: copy the file first to "<file>.autodom-backup-<YYYYMMDD-HHMMSS>" (counter if taken).
// Writes temp-then-rename to the real path of the file (a symlink is written through, never replaced). JSON keeps
// 2-space indentation; TOML edits only the `command` and `args` lines inside `[mcp_servers.<name>]`; the JetBrains store
// is rewritten like upsertStore, and llm.mcpServers.xml is left as it is. Throws on any failure, writing nothing.
```

- [ ] **Step 1: Write the failing tests.** Build every file under a temporary `home`, and pass that `home`, an `env` and the real `node:fs` functions:

```
"finds an old entry in Claude Desktop": mac layout; claude_desktop_config.json with
    {"mcpServers":{"autodom":{"command":"node","args":["/src/autodom-extension/server/index.js"]},"other":{"command":"x"}}}
    → entries has one item {tool:"Claude Desktop", name:"autodom", port:null}
"an entry already on autodom is not old": {"autodom":{"command":"autodom"}} plus {"autodom-edge":{"command":"node","args":["/src/a/server/index.js","--port","9877"]}}
    → entries has only autodom-edge, port 9877
"an entry pointing at ~/AutoDOM is not old": args ["<home>/AutoDOM/server/index.js"] with appDir <home>/AutoDOM → entries []
"Claude Code project scopes are searched": ~/.claude.json with an old entry under projects["/p"].mcpServers → found, scope "/p"
"a broken file is reported, not touched": cursor mcp.json containing "{ // comment" → unreadable has it; the file bytes are unchanged
"rewrite keeps the port, other fields and other entries": rewriteEntry on autodom-edge (platform mac) → parsed file has
    autodom-edge {command:"autodom", args:["--port","9877"]}, "other" unchanged, an "env" field on autodom-edge kept;
    a backup file exists with the original bytes
"rewrite on Windows uses cmd /c": platform win → {command:"cmd", args:["/c","autodom"]}
"Codex TOML is edited in place": config.toml with [mcp_servers.autodom] command = "node" / args = ["/src/a/server/index.js"]
    and an unrelated [model] table → the table now has command = "autodom" and no args line; [model] unchanged
"JetBrains store is rewritten": an options dir with McpToolsStoreService.xml holding the old entry → transport command "autodom"
"a symlinked config is written through": the config is a symlink to <tmp>/dotfiles/mcp.json → after rewrite the link is
    still a symlink and the target holds the new entry
"a second run finds nothing": rewrite every entry, run findOldEntries again → entries []
"nothing is written when the write fails": writeFile that throws → rewriteEntry throws; file bytes unchanged; no temp file left
```

- [ ] **Step 2: Run them to see them fail.** `node --test tests/setup-ide-configs.test.mjs` → FAIL.
- [ ] **Step 3: Implement** `server/setup/ide-configs.js`.
- [ ] **Step 4: Run them to see them pass.** Same command → PASS, 12 tests.
- [ ] **Step 5: Update** the map card. Commit: `feat: setup finds and rewrites old AutoDOM entries in IDE configs`

---

### Task 6: The old bridge retires when nothing uses it

**Files:**
- Modify: `server/index.js`: message dispatch, the broker idle check (`_brokerIdleCheck`)
- Modify: `server/bridge-client.js`: add `retireBridge`
- Create: `server/test/test-bridge-retire.cjs`. Modify: `.github/workflows/build.yml` (add it after `test-broker-lifecycle.cjs`)
- Modify: `map/objects/bridge/bridge-roles.md`

**Interfaces:**
- Consumes: `readBridgeLock(port)` (`server/bridge-client.js`).
- Produces:
  - Frame `BRIDGE_RETIRE {}`, accepted only from a socket that authenticated with the lockfile token and is not an extension socket. The bridge replies `BRIDGE_RETIRE_RESULT { ok: true, pid }` and sets `retiring`. From then on, `_brokerIdleCheck` shuts the process down as soon as `proxyPeers.size === 0` and `pendingCalls.size === 0`. Before it exits, it closes each extension socket with close code 1000 and sends no `SESSION_TIMEOUT`. Extensions reconnect, and their native-helper `ensure` starts the bridge the helper now points at.
  - `export async function retireBridge(port, timeoutMs = 1500): Promise<{ ok: boolean, pid?: number }>` in `server/bridge-client.js`.

- [ ] **Step 1: Write the failing process test** in the style of `server/test/test-broker-lifecycle.cjs`: port `19925`, temporary `AUTODOM_HOME` and `TMPDIR`, `AUTODOM_AUTO_RESTART=0`.

```
1. A worker starts the broker; a fake browser links.
2. retireBridge(19925) is called while the worker is attached
       → result ok; the broker is still alive 3 s later (a worker is attached)
3. The worker exits
       → the broker exits within 5 s; the fake browser's socket closes with a normal close code
4. An extension-origin socket sends BRIDGE_RETIRE to a fresh broker
       → it is ignored (no result frame); the broker stays alive
```

- [ ] **Step 2: Run it to see it fail.** `cd server && node test/test-bridge-retire.cjs` → FAIL at check 2.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run it to see it pass.** Then run `node test/test-broker-lifecycle.cjs && node test/test-multi-browser.cjs` → PASS.
- [ ] **Step 5: Update** the map card. Commit: `feat: an old bridge can be asked to retire when idle`

---

### Task 7: `autodom setup` does the move

**Files:**
- Modify: `server/setup/cli.js`: `runSetup`, with the IDE step after the helper line and before the folder reveal
- Modify: `tests/setup-cli.test.mjs`, `server/test/test-npm-launcher.cjs`
- Modify: `map/objects/bridge/app-folder.md`

**Interfaces:**
- Consumes: `configLocations`, `findOldEntries`, `rewriteEntry` (Task 5); `retireBridge` (Task 6); `readBridgeLock`, `queryBridgeStatus` (`server/bridge-client.js`).
- Produces: new optional injectables on `runSetup`: `ideConfigs` (defaults to the Task 5 functions over real `node:fs`) and `retire` (defaults to `retireBridge`).

Output, inserted after the helper line:

```
  Found AutoDOM in 3 tool settings that point at an old folder:
  Use autodom in Claude Desktop (~/Library/Application Support/Claude/claude_desktop_config.json)? [Y/n] y
  ✓ Claude Desktop now uses autodom (backup: …claude_desktop_config.json.autodom-backup-20261219-101500)
  Use autodom in Cursor (~/.cursor/mcp.json)? [Y/n] n
  - Cursor left as it is
  ! Could not read ~/.codex/config.toml: <error>. Add this yourself:
      [mcp_servers.autodom]
      command = "autodom"
  Restart those tools to use the new setting.
```

- When `io.isTTY` is false, nothing is changed. Instead print `  Found AutoDOM in <n> tool settings that point at an old folder. Run "autodom setup" in a terminal to update them, or change each to the command autodom.`, followed by one line per entry (tool and file).
- When the bridge serving the port reports `install.kind` other than `owned` (from `queryBridgeStatus`), call `retire(port)` after the helper is claimed. Print `  ✓ The old AutoDOM bridge will stop once nothing is using it` on `ok`, or nothing otherwise.
- When a move was detected (old entries found, an old bridge, or a helper registration for another folder before this run), replace step 2 with:
  `  2. Remove the AutoDOM you loaded from the old folder, then drag the highlighted "extension" folder onto the page`
  and add after the paste line: `     (An AutoDOM installed by your company stays as it is.)`
- Answers: an empty answer, `y` or `yes` (any case) means yes, and anything else means no.

- [ ] **Step 1: Write the failing tests** in `tests/setup-cli.test.mjs`, using fakes for `ideConfigs` and `retire`:

```
"old IDE entries are offered one by one": two old entries, answers "" then "n" → rewriteEntry called once (the first);
    lines include "  ✓ Claude Desktop now uses autodom (backup: " and "  - Cursor left as it is"
"without a terminal nothing is rewritten": io.isTTY false → rewriteEntry never called; the "Run \"autodom setup\" in a terminal" line printed
"an unreadable file gets the snippet": unreadable [{tool:"Codex", file, error:"bad"}] → the "! Could not read" line and the TOML snippet
"an old bridge is retired": status install.kind "clone" → retire called with the port; the "will stop once nothing is using it" line
"the owned bridge is left alone": install.kind "owned" → retire not called
"a move changes step 2": old entries found → the "Remove the AutoDOM you loaded from the old folder" line and the company line
"a fresh install keeps the old step 2": no entries, owned bridge, no earlier registration → the original step 2 line
```

  Extend `server/test/test-npm-launcher.cjs` with check 9: a temporary `HOME` holding `.cursor/mcp.json` with an old entry pointing at `<T>/clone/server/index.js` (with `<T>/clone/server/index.js` existing). Run `autodom setup --no-wait --browser none` with stdin closed (not a TTY). Then exit 0, the "Run \"autodom setup\" in a terminal" line is printed, and the file's bytes are unchanged.
- [ ] **Step 2: Run them to see them fail.** `node --test tests/setup-cli.test.mjs` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to see them pass.** `node --test tests/setup-cli.test.mjs tests/setup-ide-configs.test.mjs` → PASS. Then `cd server && node test/test-npm-launcher.cjs` → checks 1–9 pass.
- [ ] **Step 5: Update** the map card. Commit: `feat: autodom setup moves IDE settings and retires the old bridge`

---

### Task 8: `setup.sh` / `setup.ps1` notice and docs

**Files:**
- Modify: `setup.sh` (before the closing `Troubleshooting?` line, `:654`) and `setup.ps1` (`:410`)
- Modify: `INSTALL.md` (the "Already installed from a clone?" note now points to `autodom setup` doing the move), `README.md`, `UPDATES.md`, `CHANGELOG.md`
- Modify: `map/effects/CONTEXT.md` (outside-the-tree row: IDE config files that `autodom setup` may rewrite, with backups)

**Interfaces:** consumes the names above, and produces nothing for other tasks.

Both scripts print, as their last block:

```
  AutoDOM now installs with npm and updates itself:
      npm install -g autodom && autodom setup
  It asks before changing your IDE settings and keeps a backup. Your clone is left as it is.
```

- [ ] **Step 1: Make the change.** `bash -n setup.sh` passes. For `setup.ps1` there is nothing to run here, so check by reading it.
- [ ] **Step 2: Write the docs and map row.** `python3 -I map/_tools/links.py map` → 0 broken.
- [ ] **Step 3: Commit.** `docs: point clone users to the npm move`

---

### Task 9: Whole-change verification

- [ ] **Step 1: Run everything CI runs**, in `build.yml`'s order, one process test at a time and including the new `test-bridge-retire.cjs`. Expected: every command exits 0.
- [ ] **Step 2: Run the package check.** `node scripts/build-npm-package.mjs --out <temp>` and `npm pack --dry-run` there: `server/setup/ide-configs.js` is listed.
- [ ] **Step 3: Re-anchor map line citations** changed by this branch, after the final review's fix wave.

**Handed to the owner:**
- The popup linked to a clone bridge: banner, buttons, Config tab.
- `autodom setup` on the owner's real machine with real IDE configs. Check the questions, the backups, the old bridge retiring, and the extension swap.
