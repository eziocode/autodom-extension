# Map context - how to walk the AutoDOM map

One job: say how to read the map, which names collide, and what in the tree is not the main path.

## How to walk

1. Pick the cluster in [AGENTS.md](AGENTS.md); open its `_index.md` (one line per card, with status).
2. Open one card. Follow its **See** to source. Do not open the whole `objects/` folder.
3. A card with `status: stub` has no content yet: go to its `entity:` file directly.
4. For a movement across files (tool call, approval, update), open its card in
   [processes/](processes/_index.md); its `consumes` / `produces` name the object cards.
5. Before a change, open [effects/CONTEXT.md](effects/CONTEXT.md): it names the cards to read,
   and what outside the repo points in.

## Universes

| Universe | Meaning |
|---|---|
| **live** | In force. Implement and cite against these. |
| **leftover** | Still present, no longer the main path. Touch only if that path is in scope. |
| **ghost** | Named or filed, not wired. Do not implement against these. |

## Name collisions (product word = code name)

| Product / UI | Code |
|---|---|
| Ask before act | `ActionGate`, MCP tool `approval_rules`, chat `/rules`, server `_holdForConfirmation` |
| Teach a task / Routine | `workflow_*`, `AutoDOMWorkflow`, `readRoutineFile` |
| Step snapshots | `step_trail`, `STEP_FRAME` |
| Code Mode | `run_code`, `server/codemode/`; saved scripts are `script_*` |
| Shortcut | `SHORTCUT_KEY` (`extension/background/scheduler.js:26`); a schedule "prompt run" |
| Hand back / takeover | `_takeoverTabs`, `takeover_set` |
| Chat side panel vs inline AI overlay | the same `extension/content/chat-panel.js` in two hosts |
| bridge / primary / proxy / broker | roles of one `server/index.js` process |
| lanes | extension per-tab mutex (`AutoDOMToolLanes`) vs server per-client fairness (`_scheduleOnLane`) |
| native host | `com.autodom.bridge` repair helper (`server/native-host.js`), not the MCP server |

"Recording" means four things: the session action log (`start_recording`), the workflow
recorder (`workflow_record_*`), the offscreen video recorder, and HAR capture. Say which.

## Leftovers and ghosts (not the main path)

| Path | Universe | Why |
|---|---|---|
| `AUTOMATION.md` | leftover | describes a removed popup Scripts tab; still linked from `README.md:752` |
| `examples/browser-extension-script.js` | leftover | served that removed tab; nothing references it |
| `docs/RELEASE-READINESS-4.3.0.md` | leftover | one-off 4.3.0 snapshot; nothing references it |
| `dist/` | leftover | gitignored build output; currently stale (8.3.1 vs 8.3.4) |
| `server/test/test-broker-lifecycle.cjs`, `server/test/test-self-restart-silent.cjs` | leftover | not run by CI (`.github/workflows/build.yml`) |
| `README.md:53` "Later instances start in proxy mode" | leftover | broker mode is now the default |
| `TIERS` in `extension/background/workflow-engine.js:3454` | ghost | exported as `AutoDOMWorkflow.tiers`; nothing reads it |
| comment `extension/background/agent-tools.js:15-17` | leftover | says chat agent bypasses the confirmation gate; code runs ActionGate |
| comment `extension/popup/popup.js:1-5` | leftover | says "Status tab + Config tab"; popup has six tabs |

The map never moves these; cleanup is separate work.

## Broken invariants (on purpose)

- **Entry file is the repo-root `CLAUDE.md`, not `AGENTS.md`.** Root `AGENTS.md` is the owner's
  local, gitignored file (`.gitignore`: `/AGENTS.md`), so the committed entry imports this map's
  `AGENTS.md` instead.
- **`entity:` paths point outside the map** (into `extension/`, `server/`). The map cites the
  tree it maps; it holds no copy of it.
- **`_tools/index.py` differs from upstream icm-architect `8bc2f56` by one line**: it writes with
  `open(..., newline="\n")` so it runs on Python 3.9 (macOS `/usr/bin/python3`).
