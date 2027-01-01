// Code Mode: instead of one MCP tool call per browser step, the model writes
// a script against a typed `autodom.*` API and AutoDOM runs it in a QuickJS
// sandbox (sandbox.js). Only the script's return value and console output go
// back to the model; intermediate tool results stay in the sandbox.
//
// Every `autodom.<tool>(params)` is the same tool the MCP client could call
// directly: params are validated by its zod schema and it runs through its
// own execute(), so domain guardrails, confirm mode, approval rules and the
// audit log apply per call exactly as they do today.
//
// A call that is held for approval pauses the script: its promise stays
// pending inside the sandbox, run_code answers with the hold (confirmRequired
// first, so inline elicitation and confirm_action both see it), and the run
// waits in `suspended`. Approving runs that one call and feeds its result to
// the script, which carries on; declining makes the call throw ApprovalDenied
// inside the script. Either way the caller gets the script's next outcome:
// its result, or the next hold.
//
// Every run also keeps a run record (runId, code, status, one entry per
// tool call with its redacted params, outcome and timing, logs, result
// preview). It is handed to onRunUpdate when the run starts, pauses,
// resumes and ends, so the server can keep it for run_list / run_get.
//
// Replay. While a run is paused it also hands over its replay state: the
// script, its input and the outcome (value or error) of every call so far.
// A paused run whose live sandbox is gone (approval expired, bridge
// restarted) can then be resumed with replay(): the script runs again from
// the top, calls that already finished get their recorded outcome instead
// of running again, and the call that was waiting for approval runs for
// real, so it is held and asks for approval again through the normal path.
// Every call must match the recorded tool and arguments at its position;
// otherwise the replay stops (diverged). Nondeterministic values belong in
// step(name, fn), which records fn's result once and replays it.
import { createHash } from "node:crypto";
import { AtkOutput } from "../atk/index.js";
import { redactParams, redactToolCall } from "../redact.js";
import { unknownNavigation } from "../unknown-navigation.js";
import { buildApi, tierAllows } from "./api-gen.js";
import { runInSandbox, StopRun } from "./sandbox.js";
import { sessionTag } from "../sessions.js";

// Never bound inside a script: meta tools, tools that would let a script
// approve or reconfigure its own gating, deprecated duplicates of page.eval,
// and output plumbing that only makes sense at the MCP boundary.
export const CODE_MODE_EXCLUDED = new Set([
  "run_code",
  "code_api",
  "use_tool",
  "batch_actions",
  "confirm_action",
  "cancel_action",
  "approval_rules",
  "get_tool_tiers",
  "evaluate_script",
  "execute_async_script",
  "recall",
  "token_stats",
  "respond_to_chat",
  "get_pending_chat_requests",
  "script_save",
  "script_list",
  "script_get",
  "script_delete",
]);

export const CODE_MODE_TOOL_NAMES = new Set(["run_code", "code_api", "script_save", "script_list", "script_get", "script_delete"]);

// AUTODOM_CODE_MODE=only lists just these: the two Code Mode tools plus what
// a client needs around them (approvals, recalling shrunk output, cleanup).
// Every other tool stays callable by name.
export const CODE_ONLY_LISTED = new Set([
  ...CODE_MODE_TOOL_NAMES,
  "confirm_action",
  "cancel_action",
  "recall",
  "finish_session",
  // Saved scripts can be scheduled; the schedules live in the extension.
  "schedule_create",
  "schedule_list",
  "schedule_update",
  "schedule_delete",
]);

const SNAPSHOT_SEPARATOR = "\n--- snapshot ---\n";

const MAX_IMAGES_PER_RUN = 10;
const MAX_EMITTED_IMAGES = 4;
const MAX_CALL_LOG = 60;
// Each paused run keeps a QuickJS runtime (up to its heap limit) alive.
const MAX_SUSPENDED_RUNS = 8;
// Matches the lifetime of a held confirmation.
const SUSPEND_TTL_MS = 300000;
// Run record limits. The sandbox caps host calls at 200, so the call list
// normally holds every call.
const MAX_RECORD_CALLS = 500;
const MAX_RECORD_CODE = 100000;
const MAX_RECORD_RESULT = 2000;
// Replay state limits (serialized characters).
const MAX_REPLAY_VALUE = 1000000;
const MAX_REPLAY_TOTAL = 8000000;
// page.eval (the execute_code tool) runs arbitrary JS in the page with its
// full network and cookie access, which the sandbox itself never has. Its
// policy is separate from the tier ceiling: allow | ask | deny.
const PAGE_EVAL_TOOL = "execute_code";
const PAGE_EVAL_RANK = { allow: 0, ask: 1, deny: 2 };
const PAGE_EVAL_MODES = Object.keys(PAGE_EVAL_RANK);
// The stricter of two policies. An unknown value is treated as deny.
export function stricterPageEval(a, b) {
  const norm = (v) => (v === undefined || v === null || v === "" ? "allow" : PAGE_EVAL_RANK[v] === undefined ? "deny" : v);
  const x = norm(a);
  const y = norm(b);
  return PAGE_EVAL_RANK[y] > PAGE_EVAL_RANK[x] ? y : x;
}
// codemode.search / describe limits.
const MAX_SEARCH_RESULTS = 25;
const MAX_DESCRIBE_NAMES = 40;
const MAX_DESCRIBE_CHARS = 120000;

// Sorted keys, so equal arguments always hash the same.
function stableStringify(value) {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

const hashArgs = (args) => createHash("sha256").update(stableStringify(args ?? null)).digest("hex").slice(0, 32);

function newRunId() {
  // Sortable by start time, unique within the millisecond.
  const rand = Math.random().toString(36).slice(2, 8).padEnd(6, "0");
  return `code_${Date.now().toString(36).padStart(9, "0")}_${rand}`;
}

function preview(value) {
  if (value === undefined) return undefined;
  let text;
  try {
    text = JSON.stringify(value);
  } catch (_) {
    text = String(value);
  }
  if (text === undefined) return undefined;
  return text.length > MAX_RECORD_RESULT ? `${text.slice(0, MAX_RECORD_RESULT)}…` : text;
}

class ToolCallError extends Error {
  constructor(name, message, details) {
    super(message);
    this.name = name;
    if (details !== undefined) this.details = details;
  }
}

function tryParseJson(text) {
  if (typeof text !== "string") return text;
  const t = text.trimStart();
  if (!t.startsWith("{") && !t.startsWith("[")) return text;
  try {
    return JSON.parse(text);
  } catch (_) {
    return text;
  }
}

function zodIssues(error) {
  const issues = error?.issues || [];
  if (!issues.length) return String(error?.message || error);
  return issues
    .slice(0, 5)
    .map((i) => `${(i.path || []).join(".") || "(params)"}: ${i.message}`)
    .join("; ");
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * @param {object} deps
 * @param {() => object[]} deps.getDefinitions       server tool definitions
 * @param {(parameters: any) => object} deps.jsonSchemaFor
 * @param {(name: string, params?: object) => string} deps.tierOf
 * @param {(def: object, params: object, ctx: {signal?: AbortSignal, context?: any}) => Promise<any>} deps.invoke
 *        Runs one tool exactly as the MCP layer would (its execute()).
 * @param {(value: any) => object|null} deps.parseHeld  held-for-approval detector
 * @param {Set<string>} [deps.hidden]                 extra names to leave unbound (e.g. Playwright aliases)
 * @param {number} [deps.suspendTtlMs]
 * @param {(runId: string) => Promise<void>} [deps.beforeGoingOn]  a paused run is about to go on; throws when it may not
 * @param {(confirmId: number) => void} [deps.onHoldDiscarded]  a paused run ended with this hold undecided
 * @param {() => string} [deps.pageEvalPolicy]  server-wide page.eval policy: allow | ask | deny
 * @param {(def: object, params: object, context: object) => object} [deps.holdPageEval]  hold a page.eval call for approval
 *        (returns the confirmRequired object); without it, "ask" behaves like "deny"
 * @param {(info: object) => void} [deps.onPageEvalDenied]  a page.eval call was refused by policy
 * @param {(record: object, replay?: object|null) => void} [deps.onRunUpdate]  a run started,
 *        paused, resumed or ended; gets a snapshot of its run record, plus its replay state
 *        (an object to keep while it is paused, null once it can no longer be resumed,
 *        undefined when unchanged)
 */
export function createCodeMode({
  pageEvalPolicy = () => "allow",
  holdPageEval,
  onPageEvalDenied,
  getDefinitions,
  jsonSchemaFor,
  tierOf,
  invoke,
  parseHeld,
  hidden = new Set(),
  suspendTtlMs = SUSPEND_TTL_MS,
  beforeGoingOn,
  onHoldDiscarded,
  onRunUpdate,
}) {
  let api = null;
  let defsByName = null;
  let prelude = null;
  const suspended = new Map(); // confirmId -> run state
  const live = new Map(); // runId -> run state, until the run ends
  let runSeq = 0;
  const resuming = new Set(); // runIds

  // Why this run could not be rebuilt by replay, or null when it can.
  function unresumableReason(state) {
    if (state.unattended) return "unattended runs stop at approvals";
    if (state.unresumable) return state.unresumable;
    if (state.record.callsTruncated) return "too many calls to record";
    if (state.record.calls.some((c) => c.state === "running")) return "a call was still running when the run paused";
    return null;
  }

  function replayState(state) {
    return {
      runId: state.record.runId,
      code: state.source,
      input: state.input ?? {},
      allow: state.allow,
      ...(state.pageEval !== "allow" ? { pageEval: state.pageEval } : {}),
      ...(state.timeoutMs ? { timeoutMs: state.timeoutMs } : {}),
      outcomes: Object.fromEntries(state.outcomes),
    };
  }

  // Resolves once the record is where it is kept: to null, or to the error when it is not.
  function emitRecord(state) {
    if (!onRunUpdate) return;
    const r = state.record;
    if (state.goingOn && r.status === "paused") return;
    r.updatedAt = new Date().toISOString();
    const session = state.sessionOf();
    if (session) r.session = sessionTag(session);
    let replay;
    if (r.status === "paused") {
      const reason = unresumableReason(state);
      r.resumable = !reason;
      if (reason) r.unresumableReason = reason;
      else delete r.unresumableReason;
      replay = reason ? null : replayState(state);
    } else if (r.status !== "running") {
      delete r.resumable;
      replay = null;
    }
    try {
      // A copy: the record keeps changing while the run goes on.
      return onRunUpdate(JSON.parse(JSON.stringify(r)), replay);
    } catch (_) {
      // Keeping the record must never break the run.
    }
  }

  // Keep a finished call's outcome for replay ({v} value or {e} error).
  function saveOutcome(state, seq, outcome) {
    let size;
    try {
      size = JSON.stringify(outcome).length;
    } catch (_) {
      state.unresumable = `the outcome of call ${seq + 1} cannot be recorded`;
      return;
    }
    if (size > MAX_REPLAY_VALUE || state.outcomeBytes + size > MAX_REPLAY_TOTAL) {
      state.unresumable = `the outcome of call ${seq + 1} is too large to keep for a resume`;
      return;
    }
    state.outcomeBytes += size;
    state.outcomes.set(seq, outcome);
    // A parallel call that finishes while the run is paused.
    if (state.record.status === "paused") emitRecord(state);
  }

  // One structured entry per tool call (the string callLog stays as the
  // compact form the model sees).
  function recordCall(state, entry) {
    const calls = state.record.calls;
    if (calls.length >= MAX_RECORD_CALLS) {
      state.record.callsTruncated = true;
      return { ...entry };
    }
    const e = { seq: calls.length, ...entry, at: new Date().toISOString() };
    calls.push(e);
    return e;
  }

  function applyUndoInfo(entry, u) {
    if (!u || typeof u !== "object") return;
    if (Array.isArray(u.undoable) && u.undoable.length) entry.undoable = u.undoable.map(String).slice(0, 10);
    if (u.irreversible) entry.irreversible = String(u.irreversible).slice(0, 300);
  }

  const include = (def) =>
    def && typeof def.execute === "function" && !def._meta && !CODE_MODE_EXCLUDED.has(def.name) && !hidden.has(def.name);

  function ensureApi() {
    if (api) return api;
    const defs = getDefinitions().filter(include);
    defsByName = new Map(defs.map((d) => [d.name, d]));
    api = buildApi(defs, { jsonSchemaFor, tierOf: (n) => tierOf(n, {}), include: () => true });
    prelude = buildPrelude(api.names);
    return api;
  }

  /**
   * @param {object} opts
   * @param {object} [opts.input]       exposed to the script as the frozen global `input`
   * @param {boolean} [opts.unattended] nobody can approve (a scheduled run): a held
   *        call stops the run and its confirmation is dropped instead of pausing
   * @param {() => string|null} [opts.sessionOf]  whose run it is; asked again each
   *        time, because the script's first call may be what starts the session
   */
  async function run({ code, allow = "destructive", timeoutMs, signal, context, meta, input, unattended = false, pageEval, sessionOf } = {}) {
    return start({ code, allow, timeoutMs, signal, context, meta, input, unattended, pageEval, sessionOf });
  }

  /**
   * Rebuild a paused run whose live sandbox is gone, from its run record and
   * replay state (see the replay note at the top). Resolves like run(): the
   * script's next hold (normally the call that was waiting) or its end.
   * Returns { error } when the run cannot be resumed.
   */
  async function replay({ record, replay: saved, signal, context, meta, sessionOf } = {}) {
    if (!record || !saved || saved.runId !== record.runId) return { error: "No replay state for that run." };
    if (live.has(record.runId)) return { error: "That run is still live in this bridge; answer its hold with confirm_action or cancel_action." };
    if (record.status !== "paused" || !record.resumable) {
      return { error: `That run is ${record.status}${record.unresumableReason ? ` (${record.unresumableReason})` : ""}; only a resumable paused run can be resumed.` };
    }
    if (record.calls.some((c) => c.state === "running")) return { error: "A call was still running when the run paused, so it cannot be replayed safely." };
    // A second resume that comes while the record is written must not start it too.
    if (resuming.has(record.runId)) return { error: "That run is being resumed already." };
    resuming.add(record.runId);
    const why = await goOn(record.runId).finally(() => resuming.delete(record.runId));
    if (why) return { error: `Not resumed. ${why}` };
    const outcomes = new Map(Object.entries(saved.outcomes || {}).map(([k, v]) => [Number(k), v]));
    return start(
      {
        code: saved.code,
        allow: saved.allow || record.allow,
        pageEval: saved.pageEval || record.pageEval,
        timeoutMs: saved.timeoutMs || record.timeoutMs,
        input: saved.input,
        signal,
        context,
        meta: { ...meta, ...(record.scriptId ? { scriptId: record.scriptId } : {}), trigger: record.trigger },
        sessionOf,
      },
      { record, calls: record.calls, outcomes },
    );
  }

  // A paused run goes on. First the record on disk must no longer say that it can be resumed: after
  // a crash a resume would do again what has been done by then. Returns why it may not go on, or null.
  // From here to its next hold nothing says "paused" again: not a call beside it that ends, nor
  // the end of the time to approve it.
  async function goOn(runId) {
    const state = live.get(runId);
    if (state) {
      state.goingOn = true;
      clearTimeout(state.ttl);
    }
    const marking = Promise.resolve(beforeGoingOn?.(runId)).then(() => null, (err) => err || "unknown error");
    if (state) state.marking = marking;
    const failed = await marking;
    return failed && `Its record could not be updated (${failed.message || failed}), so after a crash it could run twice.`;
  }

  async function start({ code, allow, timeoutMs, signal, context, meta, input, unattended = false, pageEval, sessionOf = () => null }, resumeFrom = null) {
    ensureApi();
    // Never looser than the server's policy, whatever the run asks for.
    const serverPolicy = stricterPageEval("allow", pageEvalPolicy());
    const effectivePageEval = stricterPageEval(serverPolicy, pageEval);
    const state = {
      pageEval: effectivePageEval,
      pageEvalFromServer: serverPolicy !== "allow" && serverPolicy === effectivePageEval,
      id: ++runSeq,
      allow,
      unattended,
      meta,
      context,
      images: new Map(), // imageRef -> { data, mimeType }
      emitted: [],
      callLog: [],
      reportedCalls: 0,
      reportedLogs: 0,
      reports: 0,
      imageSeq: 0,
      queue: [], // holds waiting for a decision, oldest first
      active: null, // the hold last reported to the caller
      ctl: null,
      abort: new AbortController(),
      outcome: null,
      wake: null,
      ttl: null,
      input,
      timeoutMs,
      sessionOf,
      outcomes: new Map(), // seq -> {v} | {e}, for replay
      outcomeBytes: 0,
      unresumable: null,
      expired: false,
      goingOn: false, // from the decision about one hold to the next hold
      marking: null, // the last write of goOn(): null, or its error
      // When resuming: the recorded calls and their outcomes to replay.
      replay: resumeFrom ? { calls: resumeFrom.calls, outcomes: resumeFrom.outcomes } : null,
      replayed: 0,
    };
    const source = String(code || "");
    state.source = source;
    const prior = resumeFrom?.record;
    state.record = {
      runId: prior ? prior.runId : newRunId(),
      kind: "code",
      status: "running",
      trigger: meta?.trigger || (unattended ? "unattended" : "mcp"),
      ...(meta?.scriptId ? { scriptId: meta.scriptId } : {}),
      allow,
      ...(effectivePageEval !== "allow" ? { pageEval: effectivePageEval } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
      startedAt: prior ? prior.startedAt : new Date().toISOString(),
      ...(prior ? { resumes: (prior.resumes || 0) + 1, resumedAt: new Date().toISOString() } : {}),
      code: source.length > MAX_RECORD_CODE ? `${source.slice(0, MAX_RECORD_CODE)}…` : source,
      ...(source.length > MAX_RECORD_CODE ? { codeTruncated: true } : {}),
      ...(input && Object.keys(input).length ? { input: redactParams(input) } : {}),
      calls: [],
    };
    live.set(state.record.runId, state);
    emitRecord(state);

    runInSandbox({
      code: source,
      // Double-encoded so the value is parsed as data, never evaluated as code.
      prelude: `${prelude}\nglobalThis.input = Object.freeze(JSON.parse(${JSON.stringify(JSON.stringify(input ?? {}))}));`,
      call: (op, args) => hostCall(state, op, args),
      signal: state.abort.signal,
      timeoutMs,
      onControl: (ctl) => (state.ctl = ctl),
    }).then(
      (out) => settleRun(state, out),
      (err) =>
        settleRun(state, {
          ok: false,
          error: { name: "InternalError", message: String(err?.message || err) },
          logs: [],
          logsTruncated: false,
          calls: 0,
          ms: 0,
        }),
    );
    return nextOutcome(state, signal);
  }

  function settleRun(state, out) {
    state.outcome = out;
    clearTimeout(state.ttl);
    // Calls the script sent along with the one that ended it. Only now: aborting
    // earlier would make "cancelled" the reason.
    if (state.halted) state.abort.abort();
    // Holds of a script that is gone must not stay approvable on their own.
    for (const hold of [...state.queue, ...(state.active ? [state.active] : [])]) {
      suspended.delete(hold.confirmId);
      onHoldDiscarded?.(hold.confirmId);
    }
    state.queue = [];
    state.active = null;

    const r = state.record;
    if (state.expired && !unresumableReason(state)) {
      // The live sandbox is gone but the run can be rebuilt by replay.
      if (r.pending) {
        delete r.pending.confirmId;
        r.pending.expired = true;
      }
      r.status = "paused";
      r.expiredAt = new Date().toISOString();
      if (out.logs?.length) r.logs = out.logs;
      live.delete(r.runId);
      emitRecord(state);
      state.wake?.();
      return;
    }
    // A call still waiting for approval never ran.
    for (const c of r.calls) if (c.state === "pending") c.state = "discarded";
    r.status = out.ok ? "completed" : out.stopped ? (/^Cancelled/.test(out.stopped.reason || "") ? "cancelled" : "stopped") : "error";
    r.endedAt = new Date().toISOString();
    r.durationMs = out.ms;
    if (out.pausedMs) r.pausedMs = out.pausedMs;
    delete r.pending;
    if (out.ok) {
      const p = preview(out.result);
      if (p !== undefined) r.result = p;
    }
    if (out.error) r.error = { name: out.error.name, message: String(out.error.message || "").slice(0, 2000) };
    if (out.stopped) r.stopped = { reason: out.stopped.reason, ...(out.stopped.info ? { info: out.stopped.info } : {}) };
    if (out.logs?.length) r.logs = out.logs;
    if (out.logsTruncated) r.logsTruncated = true;
    live.delete(r.runId);
    emitRecord(state);

    state.wake?.();
  }

  // Wait for the run's next reportable event: a hold, or its end. The
  // caller's signal cancels the run only while someone is waiting on it.
  async function nextOutcome(state, signal) {
    const onAbort = () => state.abort.abort();
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      for (;;) {
        if (state.outcome) return finalOutput(state);
        if (state.queue.length) return holdOutput(state, state.queue.shift());
        await new Promise((res) => (state.wake = res));
        state.wake = null;
      }
    } finally {
      signal?.removeEventListener?.("abort", onAbort);
    }
  }

  function freshActivity(state) {
    const snap = state.ctl?.snapshot() || { logs: [], logsTruncated: false };
    const calls = state.callLog.slice(state.reportedCalls);
    const logs = (state.outcome?.logs || snap.logs).slice(state.reportedLogs);
    state.reportedCalls = state.callLog.length;
    state.reportedLogs += logs.length;
    const out = {};
    // Calls and logs are only the ones since the previous report.
    if (state.reports++ > 0) out.resumed = true;
    out.calls = calls.length > MAX_CALL_LOG ? [...calls.slice(0, MAX_CALL_LOG), `... +${calls.length - MAX_CALL_LOG} more`] : calls;
    if (logs.length) out.logs = logs;
    if (state.outcome?.logsTruncated || snap.logsTruncated) out.logsTruncated = true;
    return out;
  }

  function holdOutput(state, hold) {
    state.active = hold;
    suspended.set(hold.confirmId, state);
    clearTimeout(state.ttl);
    state.ttl = setTimeout(() => {
      state.expired = true;
      state.ctl?.stop(
        unresumableReason(state)
          ? "Approval expired; the script was discarded"
          : `Approval expired; resume the script with run_code {resume:"${state.record.runId}"}`,
      );
    }, suspendTtlMs);
    state.ttl.unref?.();
    const { held } = hold;
    state.record.status = "paused";
    state.goingOn = false;
    state.record.pending = { confirmId: hold.confirmId, tool: hold.tool, seq: hold.entry?.seq };
    emitRecord(state);
    const report = {
      // Field order matters: the MCP layer recognises a hold by this prefix.
      confirmRequired: true,
      confirmId: hold.confirmId,
      tool: held.tool || hold.tool,
      tier: held.tier || hold.tier,
      ...(held.domain ? { domain: held.domain } : {}),
      ...(held.rule ? { rule: held.rule } : {}),
      params: held.params,
      message:
        `${held.message || `${hold.tool} needs approval.`} ` +
        "The run_code script is paused at this call: confirm_action waits for the user's approval, runs it and resumes the script (you get the script's result), " +
        "cancel_action makes the call throw ApprovalDenied inside the script." +
        (state.unattended ? "" : ` If the approval expires or the bridge restarts, run_code {resume:"${state.record.runId}"} rebuilds the script (finished calls are not run again).`),
      suspended: true,
      runId: state.record.runId,
      ...(state.replayed ? { replayed: state.replayed } : {}),
      ...freshActivity(state),
    };
    return { suspended: true, report, images: [], meta: state.meta };
  }

  function finalOutput(state) {
    const out = state.outcome;
    const report = { ok: out.ok };
    if (out.ok) report.result = out.result;
    if (out.error) report.error = out.error;
    if (out.stopped) report.stopped = out.stopped;
    Object.assign(report, freshActivity(state));
    report.runId = state.record.runId;
    if (state.replayed) report.replayed = state.replayed;
    if (state.record.status === "paused" && state.expired) report.resumable = true;
    report.ms = out.ms;
    if (out.pausedMs) report.pausedMs = out.pausedMs;
    const images = state.emitted.map((ref) => {
      const img = state.images.get(ref);
      return { type: "image", data: img.data, mimeType: img.mimeType };
    });
    return { suspended: false, report, images, meta: state.meta };
  }

  function takeSuspended(confirmId) {
    const state = suspended.get(confirmId);
    if (!state || state.active?.confirmId !== confirmId) return null;
    suspended.delete(confirmId);
    clearTimeout(state.ttl);
    const hold = state.active;
    state.active = null;
    if (!state.queue.length) state.ctl?.resume();
    state.record.status = "running";
    delete state.record.pending;
    return { state, hold };
  }

  /**
   * Feed the approved call's result to its paused script and wait for the
   * script's next outcome. Pass `error` instead when running the call threw.
   * Returns null when confirmId does not belong to a paused run.
   */
  async function resume(confirmId, { value, error, signal, context, undo } = {}) {
    const taken = takeSuspended(confirmId);
    if (!taken) return null;
    const { state, hold } = taken;
    if (context) state.context = context;
    if (hold.entry) hold.entry.state = "approved";
    if (hold.entry && undo) applyUndoInfo(hold.entry, undo);
    emitRecord(state);
    if (error) hold.waiter.reject(new ToolCallError("ToolError", `${hold.tool}: ${error?.message || error}`));
    else hold.waiter.resolve({ approvedValue: value });
    return nextOutcome(state, signal);
  }

  /** The held call was declined: it throws ApprovalDenied in the script. */
  async function deny(confirmId, { signal, reason } = {}) {
    const taken = takeSuspended(confirmId);
    if (!taken) return null;
    const { state, hold } = taken;
    state.callLog.push(`${hold.tool} declined`);
    if (hold.entry) hold.entry.state = "declined";
    const why = await goOn(state.record.runId);
    if (why) state.ctl?.stop(why);
    emitRecord(state);
    hold.waiter.reject(
      new ToolCallError("ApprovalDenied", reason || `${hold.tool} was not approved; it did not run.`, { confirmId }),
    );
    return nextOutcome(state, signal);
  }

  const storeImage = (state, data, mimeType) => {
    if (state.images.size >= MAX_IMAGES_PER_RUN) return null;
    const ref = `img${++state.imageSeq}`;
    state.images.set(ref, { data, mimeType });
    return ref;
  };

  // Turn whatever a tool's execute() returned into plain JSON for the
  // guest: unwrap ATK output and MCP content, parse JSON text, and swap
  // image bytes for a ref (base64 inside a script is pure cost).
  function normalize(state, value) {
    if (value instanceof AtkOutput) value = value.text;
    if (value && typeof value === "object" && Array.isArray(value.content)) {
      const texts = [];
      const refs = [];
      for (const block of value.content) {
        if (block?.type === "text") texts.push(block.text || "");
        else if (block?.type === "image" && block.data) {
          const ref = storeImage(state, block.data, block.mimeType || "image/png");
          refs.push(ref ? { imageRef: ref, mimeType: block.mimeType || "image/png" } : { omitted: "image limit reached" });
        }
      }
      let parsed = texts.length === 1 ? tryParseJson(texts[0]) : texts.join("\n");
      if (refs.length) {
        const base = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : parsed ? { text: parsed } : {};
        parsed = { ...base, images: refs, ...(refs[0].imageRef ? { imageRef: refs[0].imageRef } : {}) };
      }
      value = parsed;
    }
    // Actions called with snapshot:"diff"|"full" return their JSON with the
    // snapshot text appended; give the script both halves.
    if (typeof value === "string" && value.includes(SNAPSHOT_SEPARATOR)) {
      const at = value.indexOf(SNAPSHOT_SEPARATOR);
      const head = tryParseJson(value.slice(0, at));
      const snapshot = value.slice(at + SNAPSHOT_SEPARATOR.length);
      value = head && typeof head === "object" && !Array.isArray(head) ? { ...head, snapshot } : value;
    }
    value = tryParseJson(value);
    if (value && typeof value === "object" && typeof value.screenshot === "string" && value.screenshot.startsWith("data:")) {
      const m = /^data:([^;,]+);base64,(.*)$/s.exec(value.screenshot);
      const { screenshot, ...rest } = value;
      const ref = m ? storeImage(state, m[2], m[1]) : null;
      value = { ...rest, ...(ref ? { imageRef: ref } : { screenshot: "<omitted>" }) };
    }
    return value;
  }

  async function hostCall(state, op, args) {
    if (op === "__search" || op === "__describe" || op === "__index") return discover(op, args);
    if (op === "__step") return stepDecide(state, args);
    if (op === "__stepRecord") return stepRecord(state, args);
    if (op === "__emitImage") return callTool(state, op, args);

    const seq = state.record.calls.length;
    const old = state.replay?.calls[seq];
    // A recorded call that finished: hand back its outcome, do not run it.
    // A recorded call that was waiting for approval runs for real (and is
    // held again).
    if (old && old.state !== "pending") return replayCall(state, seq, op, args, old);

    const argsHash = hashArgs(args);
    if (old && (old.tool !== op || old.argsHash !== argsHash)) diverge(state, seq, op, old);
    try {
      const value = await callTool(state, op, args, argsHash);
      saveOutcome(state, seq, { v: value === undefined ? null : value });
      return value;
    } catch (err) {
      if (err instanceof StopRun) state.halted = true;
      if (err instanceof ToolCallError) {
        saveOutcome(state, seq, { e: { name: err.name, message: err.message, ...(err.details !== undefined ? { details: err.details } : {}) } });
      }
      throw err;
    }
  }

  function diverge(state, seq, op, old) {
    state.unresumable = "replay diverged";
    throw new StopRun(
      `Replay diverged at call ${seq + 1}: the run recorded ${old.tool}${old.name ? `("${old.name}")` : ""} there, ` +
        `the script now called ${op} with different arguments. Something nondeterministic (time, random, page state read with page.eval?) ` +
        "changed the script's path; wrap such values in step(name, fn). Calls before this one were not run again.",
      { seq, recorded: old.tool, called: op },
    );
  }

  function replayCall(state, seq, op, args, old) {
    if (old.tool !== op || old.argsHash !== hashArgs(args)) diverge(state, seq, op, old);
    const outcome = state.replay.outcomes.get(seq);
    if (!outcome) {
      state.unresumable = "replay state is incomplete";
      throw new StopRun(`Cannot replay call ${seq + 1} (${op}): its outcome was not recorded.`);
    }
    state.record.calls.push({ ...old, replayed: true });
    state.callLog.push(`${op} replayed`);
    state.replayed++;
    state.outcomes.set(seq, outcome);
    state.outcomeBytes += JSON.stringify(outcome).length;
    if (outcome.e) throw new ToolCallError(outcome.e.name, outcome.e.message, outcome.e.details);
    return outcome.v;
  }

  // codemode.search / describe / index: look up the API from inside a script.
  // Pure metadata: not a tool call, so it takes no call number and is not
  // recorded or replayed (a resumed script gets the same answers while the
  // tool set is unchanged; if it changed and the script took another path,
  // the replay stops as diverged).
  function discover(op, args) {
    const a = ensureApi();
    const bad = (message) => {
      throw new ToolCallError("InvalidParams", message);
    };
    const bare = (n) => String(n).replace(/^autodom\./, "");
    const capped = (text) =>
      text.length > MAX_DESCRIBE_CHARS ? `${text.slice(0, MAX_DESCRIBE_CHARS)}\n// ... cut at ${MAX_DESCRIBE_CHARS} characters; describe fewer tools` : text;
    if (op === "__search") {
      const query = typeof args?.query === "string" ? args.query : "";
      const area = args?.area === undefined || args.area === null ? undefined : String(args.area);
      if (area && !a.areas().includes(area)) bad(`Unknown area ${JSON.stringify(area)}. Areas: ${a.areas().join(", ")}`);
      const limit = Math.max(1, Math.min(MAX_SEARCH_RESULTS, Math.trunc(Number(args?.limit) || 8)));
      const { total, hits } = a.find(query, { limit, area });
      return {
        total,
        results: hits.map(({ entry: e }) => ({ name: e.name, tier: e.tier, area: e.area, summary: e.summary, returnsAny: !e.typed })),
      };
    }
    if (op === "__index") {
      const area = args?.area === undefined || args.area === null ? undefined : String(args.area);
      if (area && !a.areas().includes(area)) bad(`Unknown area ${JSON.stringify(area)}. Areas: ${a.areas().join(", ")}`);
      return capped(a.index(area));
    }
    // __describe
    const t = args?.target;
    if (typeof t === "string" || Array.isArray(t)) {
      const names = (Array.isArray(t) ? t : [t]).map(bare);
      if (!names.length || names.some((n) => !n)) bad("describe(target): give a tool name, an array of names, { area } or { query }");
      if (names.length > MAX_DESCRIBE_NAMES) bad(`describe: at most ${MAX_DESCRIBE_NAMES} tools at a time (use { area } for a whole area)`);
      return capped(describe({ tools: names }));
    }
    if (t && typeof t === "object") {
      if (typeof t.area === "string") {
        if (!a.areas().includes(t.area)) bad(`Unknown area ${JSON.stringify(t.area)}. Areas: ${a.areas().join(", ")}`);
        return capped(describe({ area: t.area }));
      }
      if (typeof t.query === "string" && t.query.trim()) return capped(describe({ query: t.query }));
    }
    return bad("describe(target): give a tool name, an array of names, { area } or { query }");
  }

  // step(name, fn): fn runs once; its result is recorded and replayed.
  function stepDecide(state, args) {
    const name = String(args?.name ?? "");
    const seq = state.record.calls.length;
    const old = state.replay?.calls[seq];
    if (old) {
      if (old.tool !== "__step" || old.name !== name) diverge(state, seq, `step("${name}")`, old);
      const outcome = state.replay.outcomes.get(seq);
      if (outcome && "v" in outcome) {
        state.record.calls.push({ ...old, replayed: true });
        state.replayed++;
        state.outcomes.set(seq, outcome);
        return { replay: true, value: outcome.v };
      }
      // Recorded but never finished: run it again.
      state.record.calls.push({ seq, tool: "__step", name, state: "running", at: new Date().toISOString() });
      return { replay: false, seq };
    }
    const entry = recordCall(state, { tool: "__step", name, state: "running" });
    return { replay: false, seq: entry.seq };
  }

  function stepRecord(state, args) {
    const seq = Number(args?.seq);
    const entry = state.record.calls[seq];
    if (!entry || entry.tool !== "__step") throw new ToolCallError("ToolError", "step: unknown step");
    entry.state = "applied";
    saveOutcome(state, seq, { v: args?.value ?? null });
    return null;
  }

  async function callTool(state, op, args, argsHash) {
    if (op === "__emitImage") {
      const ref = args?.ref;
      if (!state.images.has(ref)) throw new ToolCallError("ToolError", `Unknown image ref ${JSON.stringify(ref)}`);
      if (state.emitted.length < MAX_EMITTED_IMAGES && !state.emitted.includes(ref)) state.emitted.push(ref);
      return null;
    }
    const def = defsByName.get(op);
    if (!def) {
      recordCall(state, { tool: String(op), argsHash, state: "unknown" });
      throw new ToolCallError("UnknownTool", `No tool "${op}" in the Code Mode API. Call code_api to list tools.`);
    }

    const tier = tierOf(op, args || {});
    if (!tierAllows(state.allow, tier)) {
      state.callLog.push(`${op} denied(${tier})`);
      recordCall(state, { tool: op, tier, argsHash, state: "denied" });
      throw new ToolCallError(
        "TierDenied",
        `${op} is a ${tier} tool and this run was started with allow:"${state.allow}". Re-run with a higher allow if intended.`,
      );
    }

    let params = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    if (def.parameters?.safeParse) {
      const parsed = def.parameters.safeParse(params);
      if (!parsed.success) {
        state.callLog.push(`${op} invalid`);
        const message = `${op}: ${zodIssues(parsed.error)}`;
        recordCall(state, { tool: op, tier, argsHash, params: redactToolCall(op, params).params, state: "invalid", error: message });
        throw new ToolCallError("InvalidParams", message);
      }
      params = parsed.data;
    }
    // Scripts filter results themselves, so skip ATK compaction.
    if (def.parameters?.shape && "verbose" in def.parameters.shape && params.verbose === undefined) {
      params = { ...params, verbose: true };
    }

    // page.eval gate: separate from the tier ceiling (see PAGE_EVAL_TOOL).
    let askForPageEval = false;
    if (op === PAGE_EVAL_TOOL && state.pageEval !== "allow") {
      if (state.pageEval === "ask" && holdPageEval) {
        askForPageEval = true;
      } else {
        const why = state.pageEvalFromServer ? "the server policy (AUTODOM_CODE_PAGE_EVAL)" : "this run's pageEval option";
        state.callLog.push(`${op} denied(pageEval)`);
        recordCall(state, { tool: op, tier, argsHash, params: redactToolCall(op, params).params, state: "denied", error: "page.eval is not allowed" });
        try {
          onPageEvalDenied?.({ tool: op, params, tier, runId: state.record.runId, why });
        } catch (_) {}
        throw new ToolCallError(
          "PageEvalDenied",
          `page.eval / execute_code runs JavaScript in the page with its full network and cookie access, and ${why} does not allow it. ` +
            "Use the autodom.* tools instead (get_html, extract_text, click, type_text, ...).",
        );
      }
    }

    const entry = recordCall(state, { tool: op, tier, argsHash, params: redactToolCall(op, params).params, state: "running" });
    // Another branch waits for approval, so the record says that the run can be resumed. It must
    // know of this call before the call is made: after a crash a resume would make it again.
    // While the run goes on from there, the write that says so must have ended.
    if (state.marking || state.record.status === "paused") {
      const failed = (await state.marking) || (state.record.status === "paused" && (await emitRecord(state)));
      if (failed) {
        const error = `${op} was not run: the record of this script could not be written (${failed.message || failed}), so after a crash it could run twice.`;
        state.callLog.push(`${op} not run`);
        Object.assign(entry, { state: "error", error });
        throw new ToolCallError("ToolError", error);
      }
      if (state.outcome) throw new StopRun(`${op} was not run: the script has ended.`);
    }
    const t0 = Date.now();
    let raw;
    try {
      raw = askForPageEval ? await holdPageEval(def, params, state.context) : await invoke(def, params, {
        signal: state.abort.signal,
        context: state.context,
        // What the extension can reverse for this call (run_undo).
        undo: { runId: state.record.runId, seq: entry.seq, report: (u) => applyUndoInfo(entry, u) },
      });
    } catch (err) {
      state.callLog.push(`${op} threw ${Date.now() - t0}ms`);
      Object.assign(entry, { state: "threw", ms: Date.now() - t0, error: String(err?.message || err).slice(0, 500) });
      throw new ToolCallError("ToolError", `${op}: ${err?.message || err}`);
    }
    let ms = Date.now() - t0;

    const heldIn = (value) => parseHeld(value) || parseHeld(tryParseJson(value instanceof AtkOutput ? value.text : value));
    let held = null;
    // More than once when the page changed before the user's answer was used.
    for (let next = heldIn(raw); next; next = heldIn(raw)) {
      held = next;
      if (state.unattended) {
        // Nobody to ask. The hold must not outlive the run either.
        state.callLog.push(`${op} held ${ms}ms`);
        Object.assign(entry, { state: "held", ms });
        if (held.confirmId) onHoldDiscarded?.(held.confirmId);
        throw new StopRun(`${op} needs approval`, {
          tool: held.tool || op,
          tier: held.tier || tier,
          ...(held.domain ? { domain: held.domain } : {}),
          message:
            `${held.tool || op} needs approval, so this unattended run stopped there (steps before it already ran). ` +
            "Run the script from your MCP client to approve it, or relax the approval rule for this site.",
        });
      }
      if (!held.confirmId || suspended.size >= MAX_SUSPENDED_RUNS) {
        state.callLog.push(`${op} held ${ms}ms`);
        Object.assign(entry, { state: "held", ms });
        throw new StopRun(`${op} needs approval`, {
          confirmId: held.confirmId,
          tool: held.tool || op,
          tier: held.tier || tier,
          ...(held.domain ? { domain: held.domain } : {}),
          message: `${held.message || ""} Too many paused scripts; this one stopped instead. Steps before it already ran.`.trim(),
        });
      }
      state.callLog.push(`${op} held`);
      Object.assign(entry, { state: "pending", confirmId: held.confirmId });
      const hold = { confirmId: held.confirmId, tool: op, tier, held, waiter: deferred(), entry };
      state.queue.push(hold);
      if (!state.active) state.ctl?.pause();
      // One more beside the hold the script is paused at: it has done nothing, so a resume is safe again.
      if (state.record.status === "paused") emitRecord(state);
      state.wake?.();
      let decided;
      try {
        decided = await hold.waiter.promise; // rejects on decline / failure
      } catch (err) {
        if (entry.state === "approved") Object.assign(entry, { state: "threw", error: String(err?.message || err).slice(0, 500) });
        throw err;
      }
      raw = decided.approvedValue;
      ms = 0;
      // Approved calls are logged as their own entry when they come back.
      state.callLog.push(heldIn(raw) ? `${op} approved for another page` : `${op} approved`);
    }

    const value = normalize(state, raw);
    if (value && typeof value === "object" && !Array.isArray(value) && typeof value.error === "string" && value.success !== true) {
      state.callLog.push(`${op} error ${ms}ms`);
      const { error, ...details } = value;
      Object.assign(entry, { state: "error", ...(held ? {} : { ms }), error: String(error).slice(0, 500) });
      // The tab or the session the script works with is gone or changed: it ends
      // here, also when it catches errors. A run's report (runId) may say the same
      // of the session it was in.
      if (value.stop === true || (value.code === "SESSION_UNKNOWN" && !value.runId)) {
        const { code, from, to } = value;
        throw new StopRun(String(error), { tool: op, code, ...(from && { from }), ...(to && { to }) });
      }
      throw new ToolCallError("ToolError", `${op}: ${error}`, Object.keys(details).length ? details : undefined);
    }
    const unknown = unknownNavigation(value);
    if (unknown) {
      state.callLog.push(`${op} not known ${ms}ms`);
      Object.assign(entry, { state: "error", ...(held ? {} : { ms }), error: unknown.slice(0, 500) });
      throw new ToolCallError("ToolError", `${op}: ${unknown}`, value);
    }
    if (!held) state.callLog.push(`${op} ${ms}ms`);
    entry.state = "applied";
    if (!held) entry.ms = ms;
    return value;
  }

  /** Body of the code_api tool. */
  function describe({ query, tools, area } = {}) {
    const a = ensureApi();
    if (area) {
      if (!a.areas().includes(area)) return `// Unknown area ${JSON.stringify(area)}. Areas: ${a.areas().join(", ")}`;
      return a.declare(a.names.filter((n) => a.entry(n).area === area)).text;
    }
    if (Array.isArray(tools) && tools.length) {
      const { text, missing } = a.declare(tools);
      return [text, missing.length ? `// Unknown: ${missing.join(", ")}` : ""].filter(Boolean).join("\n");
    }
    if (query) {
      const names = a.search(query);
      if (!names.length) return `// No tools match ${JSON.stringify(query)}. Call code_api with no arguments for the index.`;
      return a.declare(names).text;
    }
    return (
      `${GLOBALS_HINT}\n\n// ${a.names.length} tools as autodom.<name>(params), grouped by area. ` +
      "Exact param and result types: code_api {tools:[...]}, {area} or {query}.\n" +
      a.index()
    );
  }

  return {
    run,
    replay,
    resume,
    goOn,
    deny,
    /** True when confirmId is the hold a paused script is waiting on. */
    isSuspended: (confirmId) => suspended.get(confirmId)?.active?.confirmId === confirmId,
    /** The run and call a paused script's hold belongs to, or null. */
    holdCall: (confirmId) => {
      const state = suspended.get(confirmId);
      const hold = state?.active?.confirmId === confirmId ? state.active : null;
      return hold?.entry ? { runId: state.record.runId, seq: hold.entry.seq } : null;
    },
    suspendedCount: () => new Set(suspended.values()).size,
    /** True while the run with this runId is running or paused. */
    isLive: (runId) => live.has(runId),
    /** The whole script of a live run: a record can hold a part of it. Null when it is not live. */
    sourceOf: (runId) => live.get(runId)?.source ?? null,
    /** The session of a live run, null when it has none. */
    sessionOf: (runId) => live.get(runId)?.sessionOf() ?? null,
    /** Stop a running or paused run. False when it is not live. */
    cancel: (runId) => {
      const state = live.get(runId);
      if (!state) return false;
      state.ctl?.stop("Cancelled with run_cancel");
      return true;
    },
    /** Stop a finished session's runs, also the call each is waiting for; not the run that finishes it. */
    cancelSession: (session, { except } = {}) => {
      for (const [runId, state] of live) {
        if (runId === except || state.sessionOf() !== session) continue;
        state.ctl?.stop("Cancelled: its session was finished");
        state.abort.abort();
      }
    },
    describe,
    /** Full TypeScript declaration (globals + every bound tool). */
    dts: () => ensureApi().dts(),
    boundNames: () => ensureApi().names,
    /** Forget the generated API (tool definitions changed). */
    reset: () => {
      api = null;
      defsByName = null;
      prelude = null;
    },
  };
}

const GLOBALS_HINT =
  "// run_code globals: autodom.<tool>(params) | page.eval(fn, ...args) runs fn in the active tab | " +
  "codemode.search(words) / codemode.describe(names | {area} | {query}) / codemode.index(area?) look up this API from inside a script | emitImage(ref) attaches a screenshot | input (run_code {input}) | sleep(ms) | step(name, fn) records fn's result once (use it for Date.now()/Math.random() so a resumed run replays the same value) | console.log. A failed call throws (name ToolError/InvalidParams/TierDenied/PageEvalDenied/ApprovalDenied). " +
  "No fetch/require/timers. Return only what you need.";

function buildPrelude(names) {
  const bindings = names.map((n) => `  ${JSON.stringify(n)}: (p) => __invoke(${JSON.stringify(n)}, p),`).join("\n");
  return String.raw`
globalThis.autodom = Object.freeze({
${bindings}
});
globalThis.page = Object.freeze({
  eval: async (fn, ...args) => {
    const src = typeof fn === "function"
      ? "return (" + fn.toString() + ").apply(null, " + JSON.stringify(args) + ");"
      : String(fn);
    const r = await __invoke("execute_code", { code: src });
    return r && typeof r === "object" && r.success === true ? r.result : r;
  },
});
globalThis.codemode = Object.freeze({
  search: (query, opts) => __invoke("__search", { query: String(query ?? ""), ...(opts && typeof opts === "object" ? { limit: opts.limit, area: opts.area } : {}) }),
  describe: (target) => __invoke("__describe", { target }),
  index: (area) => __invoke("__index", { area }),
});
globalThis.step = async (name, fn) => {
  if (typeof fn !== "function") throw new TypeError("step(name, fn): fn must be a function");
  const d = await __invoke("__step", { name: String(name) });
  if (d.replay) return d.value;
  const v = await fn();
  const stored = v === undefined ? null : JSON.parse(JSON.stringify(v));
  await __invoke("__stepRecord", { seq: d.seq, value: stored });
  return stored;
};
globalThis.emitImage = (ref) => {
  __invoke("__emitImage", { ref: typeof ref === "string" ? ref : ref && ref.imageRef }).catch(() => {});
};
`;
}
