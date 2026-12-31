# Running automation without an AI model

Three ways to run browser automation that need no model at run time. Each
still goes through AutoDOM's safety checks (Ask before act, approval rules,
administrator policy) and is recorded in the audit log.

| Way | Runs where | Needs | Details |
|---|---|---|---|
| **Workflow** (teach once, replay) | the extension | the browser open | [docs/WORKFLOWS.md](docs/WORKFLOWS.md#1-teach-a-task) |
| **Saved Code Mode script** | the bridge (QuickJS sandbox) | a running bridge, i.e. an MCP client | [docs/CODE_MODE.md](docs/CODE_MODE.md#saved-and-scheduled-scripts) |
| **Schedule** of either one | the extension's scheduler | the browser open; a bridge for scripts | [docs/WORKFLOWS.md](docs/WORKFLOWS.md#4-schedules-and-shortcuts) |

## Workflows

Record a task once (`/teach` in the side panel's chat, or `workflow_record_start` /
`workflow_record_stop`), save it, and replay it with `workflow_run`. Replay is
deterministic: each step keeps several ways to find its element and repairs a
step whose element moved. Typed values become `{{variables}}`; passwords
become secrets and are never stored.

## Saved scripts

A script that worked in `run_code` can be kept with `script_save {name, code}`
(stored in `~/.autodom/scripts/`) and rerun with `run_code {script: id, input}`.
`AUTODOM_SCRIPT_SAVE=ask|deny` controls whether a model may save scripts.

## Schedules

`schedule_create` runs a workflow (`workflowId`) or a saved script
(`scriptId`) every N minutes, daily or weekly. A prompt shortcut can be
scheduled too, but that one does use an AI provider.

## What was removed

Older builds had a popup **Scripts** tab that ran pasted JavaScript in the
active tab, and server-spawned Playwright/Node script runners
(`RUN_AUTOMATION_SCRIPT`). Both are gone; workflows and saved Code Mode
scripts replace them.
