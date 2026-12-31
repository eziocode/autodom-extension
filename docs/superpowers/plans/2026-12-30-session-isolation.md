# Session Isolation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Separate conversations can use AutoDOM at the same time without seeing or touching each other's tabs, even when their client runs one AutoDOM process for all of them.

**Architecture:** The server gives each conversation a random session id and sends it as the frame's `clientId`, so the extension's existing per-client isolation applies to every tool unchanged. The extension is the authority on sessions and tab ownership; one guard in its shared call runner checks the tab before every action. Session records move to storage that survives an extension reload.

**Tech Stack:** Chrome MV3 service worker (classic scripts), Node 20.19+/22.12+/23+, zod, `node --test`, the real-browser harness in `tests/e2e` (from `feat/firefox-support`).

**Spec:** `docs/superpowers/specs/2026-12-30-session-isolation-design.md`. Read it first; sections 3 and 4 hold the rules and the owner's decisions. This plan assumes decisions 1–5 are accepted as recommended.

Work on a new branch `feat/session-isolation` in its own worktree, cut from the tip commit of `feat/firefox-support`. Never edit the worktree `.claude/worktrees/firefox-support`: another session has uncommitted work there. Line numbers below are for `main`; find the named function on the branch.

## Global Constraints

- The fix lives in the shared session and tab layer. No per-tool isolation code, except where a tool reads a browser-wide list (tabs, windows, downloads).
- Session id: `ses_` + 16 lowercase hex. New parameters, both optional strings: `session`, `task`. No other schema changes.
- Error results stay `{ error: "<CODE>: <text>", code: "<CODE>" }`. Codes: `SESSION_REQUIRED`, `SESSION_UNKNOWN`, `TAB_IN_USE`, `TAB_CLOSED`, `TAB_MOVED`, `TAB_NAVIGATED`. The four `TAB_*` codes also carry `stop: true`.
- No result, error, log shown to an agent, or diagnostics field contains another session's id, tab title or address.
- Never fall back to the active tab or to another session's tab.
- `AUTODOM_SESSIONS=single` keeps today's rule (one implicit session per process). `AUTODOM_ISOLATION=0` keeps its meaning.
- A new server with an old extension, and the reverse, must still work: unknown frame fields are ignored on both sides.
- Tests use throwaway profiles and free ports, never 9876–9880. Use Google Chrome (`CHROME_BIN` unset).
- Before Task 1, run `node --test tests/*.test.mjs` and record the baseline. After every task it has 0 failures, and `node tests/e2e/run.mjs --browser chrome --compare tests/e2e/baseline-chrome.json` is no worse.
- A map card that cites changed code is updated in the same task, then `python3 -I map/_tools/index.py objects/<cluster>` and `python3 -I map/_tools/links.py map`.

## Review Focus

1. **An agent loses its id** (long conversation, summarised context) and calls without one. It gets `SESSION_REQUIRED` with the way out, never another session's tab and never another session's id. → Task 3
2. **The user drags a session tab out of the group, or pins it.** It is theirs from then on: the script stops and `finish_session` leaves it open. → Task 5
3. **A page changes its own address in the background** (login redirect, dashboard rotating its hash). Work continues without a false `TAB_NAVIGATED`. → Task 5
4. **`handle_dialog` arrives while the same session's click is stuck behind that dialog.** It must run at once, although calls in a session run in order. → Task 4
5. **The user middle-clicks a link in a tab they lent to a session.** The new tab is the user's and is not closed by `finish_session`. → Task 2

---

### Task 1: Failing multi-session tests and the desktop probe

**Files:**
- Create: `tests/e2e/sessions.mjs`
- Modify: `tests/e2e/chrome.mjs` (add `reloadExtension()`), `server/index.js` (request handler in `createAutoDomMcpServer`, `:9139`; diagnostics), `server/client-profile.js`
- Test: `tests/client-profile.test.mjs`

**Interfaces:**
- Produces: `node tests/e2e/sessions.mjs [--case <name>]`, cases `collision`, `control`, `mixed`, `same-label`, `foreign-nav`, `tab-closed`, `finish`, `ext-reload`, `server-exit`, `confirm`, `single`. Prints one JSON line per case: `{case, expected, actual, ok}`; exits 1 if any is not ok. Each case has its own browser and finishes within 60 s; at most 3 at once.
- Produces: `conversationIdFrom(meta: object|undefined): string|null` in `client-profile.js`; `mcpClient.metaKeys: string[]` in `autodom_diagnostics`.

- [ ] **Step 1: Write the end-to-end cases.** `collision` runs both conversations over one `McpClient`: A opens `/dashboard`, B opens `/reports#/report/42`, A runs a script that sets `location.hash` five times with waits. Assert:

```js
assert.notEqual(a.tabId, b.tabId);
assert.deepEqual(await driver.page("/reports").eval("hashes"), []);
assert.ok(bReads.every((t) => t.includes("REPORT 42: 17 failed")));
assert.ok((await A.call("extract_text", { session: a.session })).text.includes("DASHBOARD")); // after B finished
```

`reloadExtension()` calls `Extensions.loadUnpacked` again on the same folder. `chrome.runtime.reload()` leaves a test extension disabled.

- [ ] **Step 2: Run them.** `node tests/e2e/sessions.mjs`. Expected: `control` and `single` ok, all others not ok, as in section 2 of the spec.
- [ ] **Step 3: Write the failing unit test.**

```js
assert.equal(conversationIdFrom({ "claudecode/sessionId": "a1b2-c3" }), "a1b2-c3");
assert.equal(conversationIdFrom({ "anthropic/conversationUuid": "c0ffee00-0000-4000-8000-000000000000" }), "c0ffee00-0000-4000-8000-000000000000");
assert.equal(conversationIdFrom({ progressToken: 7, "claudecode/toolUseId": "toolu_1" }), null);
assert.equal(conversationIdFrom({ "claudecode/sessionId": "x".repeat(300) }), null); // /^[A-Za-z0-9_-]{1,128}$/
```

- [ ] **Step 4: Implement** `conversationIdFrom`, and record the **names** (never values) of the `_meta` keys seen on `tools/call`.
- [ ] **Step 5: Probe the desktop app.** Ask the owner before installing this build in their setup. Then call `autodom_diagnostics` from two desktop conversations and write the observed `metaKeys` into section 1 of the spec, replacing the "not from capturing" sentence.
- [ ] **Step 6: Commit** `test: reproduce session collisions in a real browser`

### Task 2: Session records and tab ownership in the extension

**Files:**
- Modify: `extension/background/tab-isolation.js`
- Test: `tests/tab-isolation.test.mjs`

**Interfaces (on `AutoDOMTabGroup`):**
- `startSession(sessionId, { task? }) → Promise<void>`; idempotent
- `sessionState(sessionId) → { status: "live" } | { status: "ended"|"unknown", reason: string }`
- `claim(sessionId, tabId, kind: "owned"|"adopted") → boolean`; synchronous; false when another session holds it
- `adoptTab(sessionId, tabId) → Promise<{adopted: boolean, already?: true}>`; throws an error with `code: "TAB_IN_USE"`
- `disown(sessionId, tabId) → Promise<void>`; the tab becomes the user's
- `onBeforeRelease(fn: ({sessionId, tabIds, reason}) => Promise<void>) → unsubscribe`; awaited, at most 2 s for all hooks, before any tab is closed or restored
- `expectedGroupId(sessionId, tabId) → number|null`; null when the tab was never grouped
- `isEnabled()` no longer depends on tab groups; `supported()` only decides whether to group

- [ ] **Step 1: Write failing tests**, one per line:
  - `isolation stays on without tab groups; ownership still works` (`makeChrome({withGroups:false})`: `isEnabled()` true, `createOwnedTab` ok, `ownsTab` true, `groupId` null). It replaces the test that expects isolation off.
  - `two sessions adopting one tab at the same moment: one wins` (`Promise.allSettled`: one fulfilled, one rejected with `TAB_IN_USE`, message without the other id)
  - `same task twice gives two groups titled "Docs dashboard" and "Docs dashboard (2)"`, with different group ids and separate `list()` results
  - `no task: titled by site and last 4 of the id once the first page is known` (`app.example.com · 7f3a`)
  - `long or multi-line task is cut to one line of 40 characters`
  - `a tab opened by an owned or adopted tab during the session's action joins it; one the user opens from an adopted tab does not` (Review Focus 5; caller passes `actedRecently(tabId)` through `configure`)
  - `release awaits onBeforeRelease before closing or restoring; a hook that hangs or throws does not block it past 2 s`
  - `release leaves an owned tab open and ungrouped when it is the active tab of its window`
  - `ended sessions answer with their reason` for `finished`, `idle for 30 minutes`, `disconnected`, `the browser was restarted`, `could not be restored`; the newest 200 are kept
- [ ] **Step 2: Run** `node --test tests/tab-isolation.test.mjs`. Expected: the new tests fail.
- [ ] **Step 3: Implement.** Ownership is one `Map<tabId, sessionId>` written synchronously by `claim`; the per-session sets stay for listing. Set the group title only through a helper that checks titles in use.
- [ ] **Step 4: Run again.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: own tabs by session id, with or without tab groups`

### Task 3: Session ids in the server

**Files:**
- Create: `server/sessions.js`
- Modify: `server/index.js` (`frameClientId` `:742`, `createAutoDomMcpServer` `:9139`, `listingFor`, `callExtensionTool` `:5486`, relay `_runInternalProxyCall`, `use_tool` `:10635`, `finish_session` `:11538`), `extension/background/service-worker.js` (`_runBridgeToolCall`)
- Test: `tests/sessions.test.mjs`, `tests/client-compat.test.mjs`, `tests/tool-contract.test.mjs`

**Interfaces:**
- Consumes: `startSession`, `sessionState` (Task 2); `conversationIdFrom` (Task 1)
- Produces, in `sessions.js`:
  - `createSessionRegistry({ mode: "strict"|"single", idleMs, now?, newId? })` with `resolve({session?, task?, conversationId?}) → {id, start: boolean, task?} | {error, code}`, `confirmLive(id)`, `end(id)`, `liveIds(): string[]`
  - `sessionContext: AsyncLocalStorage<{given, resolved?}>` and `currentSessionId(): string|null`
- Frame field on `TOOL_CALL` and `INTERNAL_PROXY_CALL`: `session: { start: boolean, task?: string }`; `clientId` is the session id. An extension that does not know the id and gets `start:false` answers `SESSION_UNKNOWN` and runs nothing.

- [ ] **Step 1: Write failing registry tests.**

```js
const r = createSessionRegistry({ mode: "strict", idleMs: 1000, now: () => t, newId: ids });
assert.deepEqual(r.resolve({}), { id: "ses_1", start: true });
assert.equal(r.resolve({}).code, "SESSION_REQUIRED");                 // one live session: still no guess
assert.ok(!r.resolve({}).error.includes("ses_"));                      // Review Focus 1
assert.deepEqual(r.resolve({ task: "Docs dashboard" }), { id: "ses_2", start: true, task: "Docs dashboard" });
assert.deepEqual(r.resolve({ session: "ses_1" }), { id: "ses_1", start: false });
assert.equal(r.resolve({ session: "ses_1; x" }).code, "SESSION_UNKNOWN");
assert.equal(r.resolve({ conversationId: "c1" }).id, r.resolve({ conversationId: "c1" }).id);
// single mode: every call without an id is the same session
```

Error texts, exact:

```text
SESSION_REQUIRED: this call has no session id. Pass session:"<the id AutoDOM gave you on your first call>". If this is your first call, or you no longer have the id, pass task:"<2-4 words naming the work>" to start your own session.
SESSION_UNKNOWN: there is no such session in this browser (<reason>). Nothing was done. Start a new one with task:"<2-4 words naming the work>".
```

- [ ] **Step 2: Write failing server tests:** every tool except `code_api` and `recall` has optional `session` and `task`; `click({})` without an id sends no frame to the extension; the starting reply ends with the `session: ses_…` line and later replies do not; `run_code`'s inner calls, `use_tool {name,args,session}` and `batch_actions` all send the same `clientId`; `autodom.*` declarations from `code_api` do not show the two parameters; `sessionId` is accepted as a spelling of `session`.
- [ ] **Step 3: Run both files.** Expected: FAIL.
- [ ] **Step 4: Implement.** Resolve lazily, inside `callExtensionTool`, so a tool that never reaches the browser needs no session. Exempt extension calls that touch no tab: `__diagnostics`, `schedule_*`, `approval_rules_get`, `workflow_list|get|save|delete|export`, `run_list`, `run_get`. The order in `frameClientId()` stays script, chat panel, then session. The relay copies the `session` field.
- [ ] **Step 5: Run again, then** `node tests/e2e/sessions.mjs --case collision`. Expected: PASS and ok.
- [ ] **Step 6: Measure** `mcpClient.listing.approxTokens` before and after; put the number in the spec in place of the estimate.
- [ ] **Step 7: Commit** `feat: give each conversation its own session id`

### Task 4: One queue per session, ownership on every tab a call names

**Files:**
- Modify: `extension/background/service-worker.js` (`_runBridgeTool` `:4805`, `_runInToolLanes`, `toolListTabs` `:11007`, `toolSwitchTab` `:11058`, popup tools `:17853-17970`, `_handlePinTabTool` `:2046`, `_captureBackgroundTab` fallback `:9623`)
- Test: `tests/sw-sessions.test.mjs` (harness of `tests/sw-tool-lanes.test.mjs`), `tests/tab-isolation.test.mjs`

**Interfaces:**
- Consumes: `claim`, `adoptTab`, `ownsTab` (Task 2)
- Produces: `_checkTabParams(toolName, params, ctx) → Promise<null | {error, code, stop?}>` for any `tabId`, `windowId` or `index` argument, called once in the shared runner; `_withBrowserFocus(ctx, tab, fn)`

- [ ] **Step 1: Write failing tests:**
  - `calls of one session run in order, also on two tabs; two sessions overlap`
  - `handle_dialog, run_cancel and get_pinned_tab do not wait for the session's running call` (Review Focus 4)
  - `a tabId or windowId of another session is TAB_IN_USE for close_tab, switch_tab, pin_tab, workflow_run, har_start, switch_to_popup and close_popup`
  - `switch_tab on a user's tab is refused and names pin_tab`
  - `list_tabs returns own tabs only; all:true adds the user's tabs, and other sessions' tabs only as inUseByOtherSessions: <count>`
  - `wait_for_popup ignores a window another session or the user opened`
  - `two tools that need focus run one after the other and the previously active tab is active again, also after an error`
- [ ] **Step 2: Run** `node --test tests/sw-sessions.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** Hold the session's admission until the call ends, except for `_LANE_FREE_TOOLS`. `focus` is taken last, inside the tab lane, and nothing inside it waits for another lane. A popup window belongs to the session that owns its tab.
- [ ] **Step 4: Run again, then** `--case mixed` and `--case same-label`. Expected: PASS and ok.
- [ ] **Step 5: Commit** `feat: keep every call on its own session's tabs`

### Task 5: Stop a script when its tab changes under it

**Files:**
- Create: `extension/background/tab-guard.js`; load it in the service worker and in the Firefox manifest's background list
- Modify: `extension/background/service-worker.js` (`_runBridgeTool`, `toolBatchActions` `:17675`), `extension/background/workflow-engine.js` (step loop `:2890`, new dependency `checkTab`), `server/codemode/index.js` (`callTool`)
- Test: `tests/tab-guard.test.mjs`, `tests/codemode.test.mjs`, `tests/workflow-advanced.test.mjs`

**Interfaces:**
- Consumes: `expectedGroupId`, `disown`, `ownsTab` (Task 2)
- Produces: `AutoDOMTabGuard.makeGuard({ tabs, isolation, now, settleMs = 3000 })` with `begin(tabId, toolName, params) → end()`, `onNavigation(kind: "committed"|"history"|"fragment", details, { tabActive })`, `check(sessionId, tabId) → Promise<null | {error, code, stop: true, from?, to?}>`, `actedRecently(tabId): boolean`, `forget(tabId)`

- [ ] **Step 1: Record what Chrome reports.** In a scratch run of the harness, log `transitionType` and `transitionQualifiers` for: `tabs.update`, `tabs.reload`, `tabs.goBack`, `location.href=`, a CDP click on a link, `pushState`, a hash change. Put the table in a comment at the top of `tab-guard.js`. If it contradicts the rules in section 3 of the spec, stop and tell the owner.
- [ ] **Step 2: Write failing guard tests**, one per row:

| Event | `check` |
|---|---|
| own `click` running, `link` commit | null |
| own `navigate` running, any commit | null |
| nothing running, `client_redirect` | null (Review Focus 3) |
| nothing running, fragment change, tab in background | null (Review Focus 3) |
| nothing running, fragment change, tab visible | `TAB_NAVIGATED` with `from` and `to` |
| own `wait_for_text` running, `link` commit without redirect | `TAB_NAVIGATED` |
| own `click` running, `typed` + `from_address_bar` | `TAB_NAVIGATED` |
| tab removed | `TAB_CLOSED` |
| group differs from the expected one, or tab pinned | `TAB_MOVED`, and `disown` was called (Review Focus 2) |
| owner is another session | `TAB_IN_USE` |
| second `check` after `TAB_NAVIGATED` | null |

- [ ] **Step 3: Write the failing stop tests.** Code mode: a script that wraps each call in `try/catch` ends at the first result with `stop: true`, reports `stopped.reason` starting `TAB_NAVIGATED`, and makes no further call. Batch: later steps are skipped even with `stopOnError: false`. Workflow: the run ends as `error` without healing or retrying the step.
- [ ] **Step 4: Run them.** Expected: FAIL.
- [ ] **Step 5: Implement.** `check` runs after the tab lane is taken and right before the handler. `navigate {url}`, `open_new_tab`, `switch_tab`, `list_tabs`, `pin_tab` and `finish_session` skip the navigation finding, not the ownership ones. In code mode, throw the existing `StopRun`, which a script cannot catch.
- [ ] **Step 6: Run again, then** `--case foreign-nav` and `--case tab-closed`, each with a second session running a script that must finish. Expected: PASS and ok.
- [ ] **Step 7: Commit** `feat: stop a script when its tab is closed, moved or navigated`

### Task 6: Separate the remaining shared state

**Files:**
- Modify: `server/index.js` (`_holdForConfirmation` `:813`, `confirm_action`, `cancel_action`, `_resumeApprovedTool`, `stepTrail` calls `:11549-12659`, diagnostics `:11574`, `_auditToolCall`), `server/codemode/index.js` (run record gets `session`), `extension/background/service-worker.js` (`sessionRecording` `:3585`, `_handleFinishSessionTool` `:2129`, `_bridgeDiagnostics`, download tools `:18656`)
- Test: `tests/sessions-shared-state.test.mjs`, `tests/step-trail.test.mjs`

**Interfaces:**
- Consumes: `currentSessionId()` (Task 3). `confirm_action`, `cancel_action`, `run_cancel` and the step tools never start a session: without an id they follow the same table, but answer `SESSION_REQUIRED` where it would start one.

- [ ] **Step 1: Write failing tests:**
  - `cancel_action and confirm_action on another session's confirmId answer "No pending confirmation with id 1." and leave it pending`
  - `step tools list, read and clear only the calling session's frames`
  - `diagnostics shows the caller's recent calls and errors, and for others only { sessions: <count> }`
  - `start_recording in two sessions gives two recordings`
  - `finish_session stops that session's running and paused scripts, no others, and leaves the chat panel's finished tab recording in memory`
  - `run_cancel and run_code {resume} on a live run of another session are refused`
  - `list_downloads and wait_for_download return downloads whose request came from the session's tabs (matched by webRequest tabId and URL); the rest only as otherDownloads: <count>`
  - `audit lines carry session`
- [ ] **Step 2: Run.** Expected: FAIL. **Step 3: Implement. Step 4: Run again, then** `--case confirm` and `--case finish`. Expected: PASS and ok.
- [ ] **Step 5: Commit** `fix: keep held actions, recordings and diagnostics per session`

### Task 7: Lifetime and restore

**Files:**
- Modify: `extension/background/tab-isolation.js` (`persist`, `hydrate`, `sweepIdle`), `extension/background/service-worker.js` (`CLIENT_GONE` `:4347`, `:405-475`, `onStartup`, link hello), `server/index.js` (`notifyClientGone` `:1448`, shutdown `:2066`, `restartInPlace`, `_handleSessionReleased` `:5247`), `server/browser-registry.js`
- Test: `tests/tab-isolation.test.mjs`, `tests/browser-registry.test.mjs`, `server/test/test-isolation-lifecycle.cjs`, `server/test/test-self-restart.cjs`

**Interfaces:**
- Storage: `chrome.storage.local["__autodom_sessions"] = { v: 1, sessions: { [id]: { task, title, groupId, owned: [{id, url}], adopted: [[id, origin]], lastActivity, disconnectedAt } }, ended: [{id, reason, at}] }`
- Frames: `CLIENT_GONE { clientId, sessions: string[] }` (server → extension); `SESSIONS { ids: string[] }` (extension → server on every link), after which the broker calls `browsers.bindTo(id, instanceId)`
- Constants: `IDLE_MS = 1800000`, `DISCONNECT_MS = 120000`; `AUTODOM_ISOLATION_IDLE_MS` still overrides the first

- [ ] **Step 1: Write failing tests:**
  - `reload: a session is restored when its tab exists with the same group and site; the pin points to it again`
  - `reload: the tab now shows another site → restored, and the next call is TAB_NAVIGATED`
  - `reload: the tab id exists but group and site both differ → not attached; the session answers SESSION_UNKNOWN (could not be restored)`
  - `browser start clears the map; the old id answers SESSION_UNKNOWN (the browser was restarted)`
  - `CLIENT_GONE marks sessions disconnected; a call within 2 minutes revives, after that they are released`
  - `a lost browser link releases per session after 2 minutes, not all at 30 seconds`
  - `the sweep skips a session with a running call`
  - `two browsers: after a broker restart, a session goes back to the browser that announced it`
  - `a restart onto a newer server keeps every session, not only the process's own id`
- [ ] **Step 2: Run.** Expected: FAIL. **Step 3: Implement**; read the old `storage.session` map once so an update does not orphan open tabs. **Step 4: Run again, then** `--case ext-reload` and `--case server-exit`. Expected: PASS and ok.
- [ ] **Step 5: Commit** `feat: keep sessions across extension and server restarts`

### Task 8: Tell agents and people

**Files:**
- Modify: `server/index.js` (`_serverInstructions` `:9030`; descriptions of `navigate`, `open_new_tab`, `list_tabs`, `switch_tab`, `pin_tab`, `finish_session`, `run_code`, `use_tool`, `code_api`), `server/guide.js`, `skills/autodom/SKILL.md` (generated by `skillFile()`), `README.md` (Tab isolation, configuration table), `docs/CODE_MODE.md`, `CHANGELOG.md`
- Modify: map cards `objects/storage/tab-isolation.md`, `objects/bridge/tool-lanes.md`, `objects/bridge/bridge-roles.md`, `objects/bridge/active-browser.md`, `processes/tool-call.md`, `effects/CONTEXT.md`; new card `objects/bridge/sessions.md`
- Test: the existing guide and contract tests

- [ ] **Step 1: Put this sentence in the server instructions, the guide's `start` topic and the README:**

```text
Your first browser call: pass task:"2-4 words naming the work" (it names the tab group). The reply gives you a session id; pass session:"<id>" on every later call, including run_code and finish_session. Never use an id you were not given.
```

- [ ] **Step 2: README also gets** the error codes with what to do, the limits from section 3 of the spec, `AUTODOM_SESSIONS`, and the new idle default.
- [ ] **Step 3: Run** `node --test tests/*.test.mjs`, `python3 -I map/_tools/index.py objects/bridge`, `python3 -I map/_tools/index.py objects/storage`, `python3 -I map/_tools/links.py map`. Expected: no failures, no broken links.
- [ ] **Step 4: Commit** `docs: explain sessions to agents and users`

### Task 9: Verify with real runs and report

**Files:**
- Create: `docs/superpowers/specs/2026-12-30-session-isolation-report.md`

Ask the owner before installing the build in their browser and restarting the desktop app. In their browser, open only local test pages and the pages they name.

- [ ] **Step 1: Two real desktop conversations**, one on the dashboard and one on a report page, with the original script. Record both tab ids, both pages' address changes and both conversations' reads.
- [ ] **Step 2: Three or more sessions with mixed tools** (`--case mixed`): `run_code`, `use_tool`, `batch_actions`, screenshots, `switch_tab`, network capture, each page carrying a unique marker. No result contains another session's marker.
- [ ] **Step 3: Same address, same label** (`--case same-label`).
- [ ] **Step 4: Tab closed and tab navigated mid-script** (`--case tab-closed`, `--case foreign-nav`), then once by hand from the address bar, which no harness can type into.
- [ ] **Step 5: `finish_session` in one session** (`--case finish`).
- [ ] **Step 6: Extension reload and server restart with two active sessions** (`--case ext-reload`, `--case server-exit`).
- [ ] **Step 7: One normal session over every tool:** `node tests/e2e/run.mjs --browser chrome --compare tests/e2e/baseline-chrome.json`, and the same for Firefox. List every tool the suite does not cover as untested.
- [ ] **Step 8: All tests of `.github/workflows/build.yml`.**
- [ ] **Step 9: Write the report:** root cause, files changed, how sessions are identified, schema changes, and `scenario | expected | actual | result`. Anything not run says `untested`.
- [ ] **Step 10: Commit** `docs: session isolation report`

## Requirement → task

| Requirement | Task |
|---|---|
| Own id and group per conversation; id issued on first use; clear error; no guessing | 2, 3 |
| Isolation by ids, never by name; works without tab groups | 2 |
| Group named after the work, fallback, suffix | 2 |
| Every tool limited to its own tabs; opened tabs join | 2, 3, 4 |
| Explicit adoption, one holder, "tab in use" | 2, 4 |
| Parallel sessions, ordered calls, focus queue | 4 |
| Check before each action; stop the script; say what changed | 5 |
| `cancel_action` and `finish_session` affect one session | 6 |
| Close only created tabs; timeouts; tabs in use stay | 2, 7 |
| Restore after restart, or an error | 7 |
| README and tool descriptions | 8 |
| The seven real runs and the report | 9 |
