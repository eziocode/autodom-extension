# Effects - which cards to open before a change

One job: "I am changing X — which cards do I open?" A catalog: it points, it does not explain.
If this index and a card disagree, fix the card. First-order only; each card's **If you change
this** lists the details.

## Inside the tree

O = [objects/](../objects/CONTEXT.md), P = [processes/](../processes/_index.md).

| Changing | Open | Watch for | Does not hit |
|---|---|---|---|
| add / rename an MCP tool | start: O [tool-registry](../objects/tools/tool-registry.md) (checklist with consequences); then [sw-tool-handlers](../objects/browser-runtime/sw-tool-handlers.md), [server-tiers](../objects/permissions/server-tiers.md), [action-gate](../objects/permissions/action-gate.md), [code-mode](../objects/tools/code-mode.md); P [tool-call](../processes/tool-call.md) | tier in BOTH tables; `CORE_ORDER`; `CODE_MODE_EXCLUDED`; saved Code Mode scripts call tools by name (workflows do not) | workflows (store step actions, not tool names); bridge election |
| a tool's risk tier | O [server-tiers](../objects/permissions/server-tiers.md), [action-gate](../objects/permissions/action-gate.md); P [approval-gating](../processes/approval-gating.md) | both tables; confirm mode; audit skips read tier | user approval rules (use ActionGate's table); enterprise blocklist |
| approval rules / Ask before act | O [action-gate](../objects/permissions/action-gate.md), [confirmation-hold](../objects/permissions/confirmation-hold.md), [chat-panel](../objects/browser-runtime/chat-panel.md); P [approval-gating](../processes/approval-gating.md) | `approvalRequired` shape; agents must not edit rules | server domain lists; confirm mode |
| admin blocklist / managed schema | O [enterprise-policy](../objects/permissions/enterprise-policy.md), [action-gate](../objects/permissions/action-gate.md) | browsers validate policy against the schema | user rules and site permissions (consulted after); server gating |
| a bridge frame field (`TOOL_CALL`, proxy, result) | P [tool-call](../processes/tool-call.md); O [bridge-roles](../objects/bridge/bridge-roles.md), [tool-lanes](../objects/bridge/tool-lanes.md) | add on worker, broker relay AND SW | chat-agent calls (enter at `executeAgentTool`) |
| what a browser can do, Firefox behaviour | O [browser-adapter](../objects/browser-runtime/browser-adapter.md), [firefox-protocol](../objects/browser-runtime/firefox-protocol.md), [sw-tool-handlers](../objects/browser-runtime/sw-tool-handlers.md), [native-host](../objects/bridge/native-host.md), [ws-auth](../objects/permissions/ws-auth.md) | new Firefox files go in `FIREFOX_SCRIPTS`; Chromium loads none of them | tool names, schemas, tiers |
| election, broker, dormancy | O [bridge-roles](../objects/bridge/bridge-roles.md), [lockfile](../objects/bridge/lockfile.md), [reaper](../objects/bridge/reaper.md), [native-host](../objects/bridge/native-host.md); P [connect-handshake](../processes/connect-handshake.md) | reaper keep/kill rules read roles | tool semantics; tiers; approvals |
| socket auth, extension ID, manifest `key` | O [ws-auth](../objects/permissions/ws-auth.md), [lockfile](../objects/bridge/lockfile.md), [enterprise-policy](../objects/permissions/enterprise-policy.md) | ID is pinned in server, enterprise templates, update channel | what a connected client may do |
| server self-restart / self-update | O [self-restart](../objects/bridge/self-restart.md), [update-manifest](../objects/bridge/update-manifest.md), [version](../objects/bridge/version.md); P [update](../processes/update.md) | IDE keeps same PID; relay replays `initialize` | the extension's own update (Chrome reloads it) |
| update channel, release assets | O [update-manifest](../objects/bridge/update-manifest.md); P [release](../processes/release.md), [update](../processes/update.md) | canonical URL pinned in `validateUpdateMetadata` | bridge election; tool calls |
| the version | O [version](../objects/bridge/version.md); P [release](../processes/release.md) | use `scripts/bump-version.sh`; restarts running servers | runtime, until the version on disk changes |
| workflow JSON, recorder, replay | O [workflows-runs](../objects/storage/workflows-runs.md); P [record-to-workflow](../processes/record-to-workflow.md), [scheduled-run](../processes/scheduled-run.md) | page library `VERSION`; disk mirror; exports | Code Mode scripts |
| Code Mode API, sandbox, saved scripts | O [code-mode](../objects/tools/code-mode.md), [scripts-coderuns](../objects/storage/scripts-coderuns.md), [confirmation-hold](../objects/permissions/confirmation-hold.md) | any tool schema change alters generated types; CI benchmark | extension handlers (scripts reach them only via tools) |
| tool output size / ATK filters | O [atk-recall](../objects/tools/atk-recall.md) | what every agent sees | raw extension results; stored data |
| a `chrome.storage` key | O [feature-flags](../objects/storage/feature-flags.md), [workflows-runs](../objects/storage/workflows-runs.md), [schedules](../objects/storage/schedules.md), [action-gate](../objects/permissions/action-gate.md), [tab-isolation](../objects/storage/tab-isolation.md) | existing users' stored data; content scripts copy flag defaults | server behaviour |
| `~/.autodom` layout | O [scripts-coderuns](../objects/storage/scripts-coderuns.md), [audit-log](../objects/storage/audit-log.md), [workflows-runs](../objects/storage/workflows-runs.md), [atk-recall](../objects/tools/atk-recall.md) | user files on disk; audit redaction | `chrome.storage` |
| which tab a tool acts on | O [tab-isolation](../objects/storage/tab-isolation.md), [tool-lanes](../objects/bridge/tool-lanes.md), [sw-tool-handlers](../objects/browser-runtime/sw-tool-handlers.md) | never take over the user's tab | permissions; tiers |
| step snapshots | O [step-trail](../objects/storage/step-trail.md); P [step-capture](../processes/step-capture.md) | file permissions; no typed text in labels | tool results |
| chat panel, side panel, content scripts | O [chat-panel](../objects/browser-runtime/chat-panel.md), [content-scripts](../objects/browser-runtime/content-scripts.md), [agent-tools](../objects/browser-runtime/agent-tools.md) | both hosts at once; declared scripts run on every page | MCP tool list |
| schedules | O [schedules](../objects/storage/schedules.md); P [scheduled-run](../processes/scheduled-run.md) | scripts need a bridge | workflow or script formats |
| the `~/AutoDOM` folder layout (`server/`, `extension/`, `install.json`, the marker) or `AUTODOM_APP_DIR` | O [app-folder](../objects/bridge/app-folder.md), [native-host](../objects/bridge/native-host.md), [update-manifest](../objects/bridge/update-manifest.md); P [update](../processes/update.md), [release](../processes/release.md) | users' existing folders and the marker the extension reads; the launcher's sentinel files; `autodom setup` lines; `scripts/build-npm-package.mjs` pins the bin and postinstall | `~/.autodom` state; the bridge lockfile |

## Outside the tree (what points in)

Nothing inside the repo names these; they break silently. Recorded on the card each one lands on.

Confirmed by the owner 2026-12-05, except the two rows marked (npm install), which were added
2026-12-19 from the code.

| Consumer | Points at | Card |
|---|---|---|
| IDE MCP configs (Cursor `~/.cursor/mcp.json`, Claude Code `~/.claude.json`, JetBrains `llm.mcpServers.xml`) | `server/index.js` by absolute path in a checkout | [bridge-roles](../objects/bridge/bridge-roles.md), [tool-registry](../objects/tools/tool-registry.md) |
| Chromium browsers loading `extension/` unpacked from a checkout (owner uses Ulaa) | `extension/`, ID from manifest `key`; manual reload to pick up changes | [ws-auth](../objects/permissions/ws-auth.md), [content-scripts](../objects/browser-runtime/content-scripts.md) |
| Native-messaging host manifests per browser (`NativeMessagingHosts/com.autodom.bridge.json`) | wrapper with absolute path to `server/native-host.js` | [native-host](../objects/bridge/native-host.md) |
| gh-pages update channel (`updates.xml`, `updates.json`; `firefox-updates.json`, `autodom-firefox.xpi`) | read by every installed copy and enterprise force-install; the last two by Firefox and `autodom setup` | [update-manifest](../objects/bridge/update-manifest.md) |
| `~/.autodom` user data (`audit/`, `runs/`, `scripts/`, `workflows/`, `filters.json`) | file layout and JSON shapes | [scripts-coderuns](../objects/storage/scripts-coderuns.md), [audit-log](../objects/storage/audit-log.md), [workflows-runs](../objects/storage/workflows-runs.md), [atk-recall](../objects/tools/atk-recall.md) |
| Deployed enterprise browser policies | extension ID, `update_url`, `blockedUrlPatterns` key | [enterprise-policy](../objects/permissions/enterprise-policy.md) |
| (npm install) users' `~/AutoDOM` folders (or `AUTODOM_APP_DIR`) | the layout `server/`, `extension/`, `install.json` (`launcherVersion`, `source`, `marker`) and `extension/install-marker.json`; browsers hold `~/AutoDOM/extension` as the unpacked path | [app-folder](../objects/bridge/app-folder.md), [update](../processes/update.md) |
| (npm install) IDE configs that name the command `autodom` with no arguments (JSON `mcpServers`, Codex TOML, `claude mcp add --scope user autodom -- autodom`) | the launcher bin `autodom`, its argument pass-through to `server/index.js`, and nothing on stdout | [app-folder](../objects/bridge/app-folder.md) |
| (npm install) IDE config files that `autodom setup` may rewrite after a `[Y/n]` answer, each first copied to `<file>.autodom-backup-<YYYYMMDD-HHMMSS>` | the old entries it recognises (a command or argument naming a clone's `server/index.js`, `cli.js` or `wrapper.js`) in `server/setup/ide-configs.js`; the prompt and the bridge retire request in `server/setup/cli.js`; `setup.sh` and `setup.ps1` print a notice pointing here | [app-folder](../objects/bridge/app-folder.md), [bridge-roles](../objects/bridge/bridge-roles.md) |
