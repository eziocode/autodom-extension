// Which session a tool call runs in.
//
// One server process can serve many conversations (the Claude desktop app
// starts one for all of them), and nothing in MCP says which one is calling. So
// the first call of a conversation is given a random session id, the agent
// passes it on every later call, and it goes to the browser as the frame's
// clientId: the extension keeps tabs, pins and queues per client id.
//
// The extension decides which sessions exist. This process only knows the ones
// it has seen, which is enough to tell a first call from one that forgot its
// id. A call that could belong to more than one session is refused, not guessed.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";

const SESSION_ID_RE = /^ses_[a-f0-9]{16}$/;
export const isSessionId = (id) => SESSION_ID_RE.test(id);
const DEFAULT_IDLE_MS = 30 * 60 * 1000;
const HANDOVER_MAX = 500; // it travels in an environment variable

// Neither text names a session: whoever has an id can act as that session.
const REQUIRED = Object.freeze({
  error:
    'SESSION_REQUIRED: this call has no session id. Pass session:"<the id AutoDOM gave you on your first call>". ' +
    'If this is your first call, or you no longer have the id, pass task:"<2-4 words naming the work>" to start your own session.',
  code: "SESSION_REQUIRED",
});
/** What a call without a session is told when it may not start one. */
export const sessionRequired = () => ({ ...REQUIRED });

// The extension has the same text, for the ids that only it can judge
// (sessionUnknown in extension/background/tab-isolation.js).
const NOT_AN_ID = Object.freeze({
  error:
    "SESSION_UNKNOWN: there is no such session in this browser (that is not a session id). Nothing was done. " +
    'Start a new one with task:"<2-4 words naming the work>".',
  code: "SESSION_UNKNOWN",
});

const textOf = (value) => (typeof value === "string" ? value.trim() : "");

/**
 * @param {object} options
 * @param {"strict"|"single"} options.mode  single: every call is the same
 *   session, whatever it says, and frames carry no `session` field
 * @param {number} [options.idleMs]  unused for this long, a session no longer counts as live; 0: never
 * @param {() => string} [options.newId]  in single mode, the one id
 * @param {(id: string) => boolean} [options.isIncognito]  see incognito.js, as isReader
 * @param {string} [options.handedOver]  what handOver() gave in the process this one replaces
 */
export function createSessionRegistry({
  mode,
  idleMs = DEFAULT_IDLE_MS,
  now = Date.now,
  newId = () => "ses_" + randomBytes(8).toString("hex"),
  handedOver = "",
  isIncognito = () => false,
  isReader = () => false,
}) {
  if (mode === "single") {
    const id = newId();
    const only = () => ({ id, start: false });
    return {
      resolve: only,
      find: only,
      confirmLive() {},
      end() {},
      liveIds: () => [id],
      waiting: () => [],
      taskOf: () => null,
      neverSent: () => false,
      markSent: () => false,
      markUnsent() {},
      frameFields: () => ({}),
      handOver: () => "",
    };
  }

  // id → { usedAt, start, task, conversationId }. `start` is how far its start
  // got: "unsent", "sent" to a browser that has not answered yet, or "done".
  const live = new Map(readHandover(handedOver));

  function forgetIdle() {
    if (!idleMs) return;
    for (const [id, s] of live) if (now() - s.usedAt >= idleMs) live.delete(id);
  }

  /**
   * The session a call is in, without starting one: { id, start: false },
   * { error, code }, or null when it names none and there is none it could mean.
   * A conversation id says which one while that conversation has just one: its
   * subagents share the id, and each may have a session.
   */
  function find({ session, conversationId } = {}) {
    forgetIdle();
    const given = textOf(session);
    if (given && !live.has(given) && !SESSION_ID_RE.test(given)) return { ...NOT_AN_ID };
    const candidates = [...live.keys()].filter((id) => !conversationId || live.get(id).conversationId === conversationId);
    const id = given || (conversationId && candidates.length === 1 && candidates[0]);
    if (id) {
      if (live.has(id)) live.get(id).usedAt = now();
      return { id, start: false };
    }
    return candidates.length ? { ...REQUIRED } : null;
  }

  /**
   * The same, but a call that may start a session does: { id, start: true, task? }.
   * A task always starts one, unless the call names a session.
   */
  function resolve(given = {}) {
    const task = textOf(given.task);
    const found = task && !textOf(given.session) ? null : find(given);
    if (found) return found;
    const id = newId();
    live.set(id, { usedAt: now(), start: "unsent", task, conversationId: given.conversationId || null });
    return { id, start: true, ...(task ? { task } : {}) };
  }

  /** The browser ran a call of this session, whichever process started it. */
  function confirmLive(id) {
    const s = live.get(id) || {};
    live.set(id, { ...s, usedAt: now(), start: "done" });
  }

  function end(id) {
    live.delete(id);
  }

  function liveIds() {
    forgetIdle();
    return [...live.keys()];
  }

  /** Started here and not yet answered by a browser, with the time each counts until. */
  function waiting() {
    forgetIdle();
    return [...live].filter(([, s]) => s.start !== "done").map(([id, s]) => ({ id, until: idleMs ? s.usedAt + idleMs : null }));
  }

  /** What the agent called its work, if this process knows. */
  const taskOf = (id) => live.get(id)?.task ?? null;

  /** Started here, and no browser has been told. */
  function neverSent(id) {
    return live.get(id)?.start === "unsent";
  }

  /** A frame of this session left. True when it is the one that carries the start. */
  function markSent(id) {
    if (!neverSent(id)) return false;
    live.get(id).start = "sent";
    return true;
  }

  /** The frame that carried the start was not passed on to a browser. */
  function markUnsent(id) {
    const s = live.get(id);
    if (s?.start === "sent") s.start = "unsent";
  }

  /**
   * What a frame of this session carries besides the id. `again`: the start went
   * out before and was not answered; see createStartLedger().
   */
  function frameFields(id) {
    const s = live.get(id);
    if (!s || s.start === "done") return { session: { start: false } };
    return {
      session: { start: true, ...(s.start === "sent" ? { again: true } : {}), ...(s.task ? { task: s.task } : {}) },
    };
  }

  /** The live sessions, for the process that takes this one's place. */
  function handOver() {
    forgetIdle();
    // Of an incognito session not what it is about.
    const kept = [...live].slice(-HANDOVER_MAX).map(([id, s]) => (isIncognito(id) ? [id, { ...s, task: "", incognito: true }] : [id, { ...s, ...(isReader(id) && { seen: true }) }]));
    return JSON.stringify(kept);
  }

  return { resolve, find, confirmLive, end, liveIds, waiting, taskOf, neverSent, markSent, markUnsent, frameFields, handOver };
}

/** The sessions among these that worked in incognito. */
export const incognitoIn = (handedOver, field = "incognito") => readHandover(handedOver).filter(([, s]) => s[field] === true).map(([id]) => id);

function readHandover(text) {
  try {
    return JSON.parse(text).filter(([id, s]) => SESSION_ID_RE.test(id) && Number.isFinite(s?.usedAt));
  } catch {
    return [];
  }
}

/**
 * What files say instead of an id: an id is all it takes to act in its session, and
 * audit lines and run records are read by others. A record from before may have the id.
 */
export const sessionTag = (session) => (/^[0-9a-f]{16}$/.test(session) ? session : createHash("sha256").update(String(session)).digest("hex").slice(0, 16));

/** From a frame's `session` field: has no browser been told of the session? */
export const isFreshStart = (session) => session?.start === true && session.again !== true;

/**
 * For the process that holds the browsers' sockets: which browser each
 * unanswered start went to. The same one may be asked again; in another the id
 * would begin a second session, without the tabs the agent thinks it has.
 */
export function createStartLedger(max = 500) {
  const askedIn = new Map(); // session id → browser
  return {
    /** The `session` field as the browser gets it. */
    fields(id, { start, again, task } = {}, browser) {
      if (start === true && !again) {
        askedIn.delete(id);
        askedIn.set(id, browser);
        if (askedIn.size > max) askedIn.delete(askedIn.keys().next().value);
      }
      if (start !== true || askedIn.get(id) !== browser) return { start: false };
      return { start: true, ...(typeof task === "string" ? { task } : {}) };
    },
    answered(id) {
      askedIn.delete(id);
    },
  };
}

/**
 * The request being served: { given: { session?, task?, conversationId? },
 * resolved? }. `resolved` is filled by the first call that needs a session, so
 * everything one request does happens in one session.
 */
export const sessionContext = new AsyncLocalStorage();

export function sessionRequest({ session, task, conversationId } = {}) {
  return { given: { session: textOf(session), task: textOf(task), conversationId: conversationId || null } };
}

/** The session of the running request, or null when none is resolved. */
export function currentSessionId() {
  return sessionContext.getStore()?.resolved?.id ?? null;
}

/** The block that ends the reply of a call that started a session. */
export function sessionLine(id) {
  return `session: ${id} (pass session:"${id}" on every later call)`;
}
