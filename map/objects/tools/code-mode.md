---
type: object
cluster: tools
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
title: "Code Mode (run_code)"
description: "Model-written JS runs in a QuickJS sandbox calling autodom.<tool>; holds pause the script"
entity: ../../../server/codemode/index.js
---

# Code Mode (run_code)

"Code Mode" = MCP tools `run_code`, `code_api` and `script_*`, implemented in `server/codemode/`. A script
calls `autodom.<tool>(params)` and `page.eval(fn)`; only its return value and console output go back to the
model.

## Why this shape

One tool call per browser step burns turns and context. A script chains steps and keeps intermediate results
in the sandbox. Each `autodom.<tool>` runs the same `execute` as MCP, so guardrails, confirm mode, approval
rules and audit apply per call. QuickJS, not `node:vm`, because vm is not a security boundary
(`server/codemode/sandbox.js`).

## Shape

- Engine: `createCodeMode`, `server/codemode/index.js`; behaviour (holds pause the script, run records,
  replay of paused runs).
- Not callable from scripts: `CODE_MODE_EXCLUDED`, incl. `use_tool`, `confirm_action`, `batch_actions`,
  `evaluate_script`, `recall`, `script_*`.
- A call whose reply is an error throws `ToolError`; so does a step back or forward that is not known to
  have worked (`server/unknown-navigation.js`), with its `note` as the message.
- No action twice after a crash: before a paused run goes on (`goOn`: approved, declined, resumed) its record
  on disk says "running", and until the next hold nothing says "paused" again. A call that a parallel branch
  makes during a pause is in the record before it is sent (`callTool`). Not written = not sent.
- Sandbox: `runInSandbox`, `server/codemode/sandbox.js`; limits `SANDBOX_DEFAULTS` 60 s, 32 MB heap, 200
  host calls, 4 MB result; guest has no fetch/require/timers/fs.
- A tool result with `stop: true` (or code `SESSION_UNKNOWN`) throws `StopRun` in `callTool`: the script
  ends there, also when it catches errors, and the report's `stopped` says why; calls it had sent along are
  cancelled ([tab-isolation](../storage/tab-isolation.md)).
- API generation: `buildApi` (`server/codemode/api-gen.js`), `schemaToTs`, tier ceiling `tierAllows` for
  `run_code {allow}`.
- Listing: `codeModeListing` hybrid / only / off from `AUTODOM_CODE_MODE`, `server/codemode/listing.js`.
- Tools: `run_code` (`server/index.js`), `script_save`, `code_api`, `run_list` / `run_get` / `run_undo`;
  instance `codeMode`.

## Connected to

- **owns:** run records, suspended runs.
- **owned-by:** the bridge process.
- **joins:** [tool-registry](tool-registry.md) (the API);
  [confirmation-hold](../permissions/confirmation-hold.md) (pause/resume);
  [scripts-coderuns](../storage/scripts-coderuns.md) (saved scripts, run history);
  [schedules](../storage/schedules.md) (scheduled script runs).
- **looks-like-but-is-not:** `evaluate_script` / `execute_async_script` (raw page JS, no `autodom.*`); the
  removed popup Scripts tab (`AUTOMATION.md` lists what replaced it).

## If you change this

- **Hits:** any tool schema change alters generated API types; `CODE_MODE_EXCLUDED` when adding a meta tool;
  sandbox limits; tests `tests/codemode.test.mjs`, `tests/code-mode-listing.test.mjs`,
  `tests/run-record-crash.test.mjs`,
  `server/test/test-codemode-e2e.cjs`, benchmark `scripts/codemode-bench/bench.mjs --check` (CI).
- **Does not hit:** extension handlers (scripts reach them only through tools).

## Surfaces

| Surface | Role |
|---|---|
| MCP clients | `run_code`, `code_api` |
| scheduler | runs saved scripts unattended |

## See

- Source: `server/codemode/index.js`; docs `docs/CODE_MODE.md`
