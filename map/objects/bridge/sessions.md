---
type: object
cluster: bridge
universe: live
status: verified
verified: 2026-12-31 @ 5d57750
title: "Sessions"
description: "One ses_ id per conversation: which session a tool call runs in, who starts one, what is refused"
entity: ../../../server/sessions.js
---

# Sessions

One conversation of an agent, named by a random id (`ses_` + 16 hex). The id goes to the browser as
the frame's `clientId`, so everything the extension keeps per client is kept per conversation.

## Why this shape

The Claude desktop app runs one server process for all its conversations, and MCP does not say which
one is calling. So the agent has to: its first reply ends with `session: ses_…`, and it passes
`session` on every later call. A call that could belong to more than one session is refused, never
guessed. The extension decides which sessions exist and stores them
([tab-isolation](../storage/tab-isolation.md)); the server only knows the ones it has seen, so an id
outlives the process that gave it out.

## Shape

- `createSessionRegistry` (`server/sessions.js`): `resolve(given)` may start a session, `find(given)`
  never does, `confirmLive`, `end`, `liveIds`, `frameFields`, `markSent`. A session stops counting as
  live after `AUTODOM_ISOLATION_IDLE_MS` (default 30 min here) without a call, after `finish_session`,
  when the browser answers `SESSION_UNKNOWN`, and when its browser closed (`browser_closed`).

  | The call has | Result |
  |---|---|
  | `session` | runs in it; the extension refuses one it does not know |
  | `task` | always starts a session, with that name |
  | a conversation id in `_meta` (`conversationIdFrom`) | the session of that conversation if it has one; starts one if it has none; `SESSION_REQUIRED` if it has more (subagents share the id) |
  | nothing, none live | starts a session |
  | nothing, one or more live | `SESSION_REQUIRED` |

- How long one lasts: the extension ends it after `finish_session`, 30 min without a call, 2 min without
  its server or link, or a browser restart. A stopped worker, a reloaded extension and a restarted bridge
  do not end it. While its browser is not linked a call gets `browser_not_linked` and may be tried again;
  it is never sent to another browser ([active-browser](active-browser.md)).
- What the browser and the port's holder tell each other: `SESSIONS {ids, over}` on every new link (the
  sessions that browser has, and the ones that ended), `SESSION_RELEASED` when one ends; back come
  `CLIENT_GONE {clientId, sessions}` when their process is gone, and `SESSIONS_SERVED {ids}` once one
  serves them again ([bridge-roles](bridge-roles.md)).
- A process that restarts onto a newer version gives its live sessions to the next one (`handOver()`,
  `AUTODOM_SESSION_HANDOVER`, removed from the environment once read): that one still asks a call
  without an id for it, and still knows which conversation has which session.
- `sessionContext` (AsyncLocalStorage) holds the request: `given` and, once a call needed it,
  `resolved`. All calls of one request (`run_code`, `batch_actions`, `use_tool`) share it.
  `currentSessionId()` reads it.
- `frameClient(need)` (`server/index.js`) picks the client id: scheduled script, chat panel, then
  session. `_sessionNeed(tool)` says which calls start one: `finish_session` never does,
  `NO_SESSION_CALLS` (saved workflows, schedules, run reports) need none, `__diagnostics` always goes
  out as the process itself.
- Frame field `session: { start, task? }` on `TOOL_CALL` and `INTERNAL_PROXY_CALL`. `start` stays true
  until a browser has answered a call (`delivery: "answered"` on the relay's `TOOL_RESULT`): a call held
  for approval or made with no browser linked (`"undelivered"`) has started nothing yet. A start that
  was sent and not answered goes out again as `again: true`, and the process that holds the sockets
  passes it only to the browser that got the first one (`createStartLedger`, `server/sessions.js`);
  another gets `start: false`. The extension never sees `again`.
- Files (audit lines, run records, `waiting-sessions/`) name a session by `sessionTag(id)`, 16 hex
  digits of the id's SHA-256: whoever has the id can act in the session. Comparisons are between tags; a
  record from before may still have the id. The extension hashes its live ids to answer (`_isTagLive`).
- What one session may see of another: nothing while that one is live, only a count. `_sessionFilter`
  (`server/index.js`) decides it for script runs and audit lines; a session this process does not know
  is asked about with the frame `__session_live {tag}`: the process that holds the sockets asks the
  browser the session is bound to, else every browser (`_sessionIsLive`). No answer or no browser counts
  as live, so it stays hidden. A session no browser knows yet is in its process's
  `waiting-sessions/<pid>.json` in the AutoDOM home (`server/waiting-sessions.js`), from its start until
  a browser has answered or it is over; that file is read first. After a restart in place the new process
  takes the file over. `autodom_diagnostics` shows the
  caller's calls, errors, pin, tabs and lanes; it names the caller to the extension in `params.caller`.
  `workflow_save` without a workflow needs a session: the last draft is the session's.
- Parameters `session` and `task` on every tool except `code_api` and `recall` (`_withSessionParams`,
  `server/index.js`). They are taken off before the tool runs and are not in `autodom.*`.
- Extension gate: `_enterSession` (`extension/background/service-worker.js`), the first thing a call
  does in its turn (it has its place in the queue before that), and `assertLive` once more right before
  it runs.
- A server from before sessions that restarts in place onto this one hands nothing over
  (`AUTODOM_RESTARTED_FROM` without `AUTODOM_SESSION_HANDOVER`): its client's tool list has no `session`,
  so this process and its in-place successors are single (`SESSIONS_MODE`), unless the user set a mode.
  Test with released versions: `server/test/test-restart-from-older.cjs`.
- `AUTODOM_SESSIONS=single`, or isolation off: the process id (`mcp_…`) for every call, no `session`
  field, no id asked for.

## Connected to

- **owns:** the ids and the texts of `SESSION_REQUIRED` and, for what is not an id, `SESSION_UNKNOWN`
  (the extension has the same text in `sessionUnknown`).
- **joins:** [tab-isolation](../storage/tab-isolation.md) (the sessions themselves and their tabs);
  [tab-guard](../browser-runtime/tab-guard.md) (what a session is told about its tab);
  [tool-lanes](tool-lanes.md) and [active-browser](active-browser.md) (both keyed by client id);
  [step-trail](../storage/step-trail.md) (frames per session);
  [confirmation-hold](../permissions/confirmation-hold.md) (a hold keeps the request it was made in).
- **looks-like-but-is-not:** an MCP transport session; the session recording (`start_recording`); a
  client id `mcp_…`, which is a process.

## If you change this

- **Hits:** every tool's schema and the size of `tools/list`; error texts agents act on; the frame field
  on worker, relay and extension; the frames above, on both sides; `tests/sessions.test.mjs`,
  `tests/client-compat.test.mjs`, `tests/e2e/sessions.mjs`. Tests that make one conversation set
  `AUTODOM_SESSIONS=single`.
- **Does not hit:** chat-panel requests and scheduled scripts, which have ids of their own.
- An id is a key: whoever has it can act as that session. Never put one in an error, a log or a result
  another conversation sees.

## Surfaces

| Surface | Role |
|---|---|
| MCP clients | get an id in the first reply, pass it back |
| REST API (`AUTODOM_HTTP_PORT`) | `session` and `task` in the body, `session` in the answer |

## See

- Source: `server/sessions.js`
