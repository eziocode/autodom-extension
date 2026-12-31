// What may be written to a file, now that sessions can work in incognito windows.
//
// The extension marks a reply with `__private`: true for a call on an incognito tab, or of a
// session that worked in one; "seen" when a normal session was shown the user's incognito
// tabs in a list. take() takes the mark off and remembers it, in memory only. Everything that
// writes about a call then asks mayWrite(): the audit log, the tool-error log, run_code
// records, scripts, step pictures, site memory, HAR and other exports.
//
// A session that was only shown such tabs goes on being a normal one. A run_code script that
// read them can hand on a part of what it read, in any form, so nothing is kept of that run.
// Of later calls, what names one of these tabs by its whole address, title or file name is
// not kept. A part of one, or other words for it, is not recognised.

const TEXT_MIN = 4; // a shorter title would be found everywhere
const TEXTS_MAX = 2000; // per session
const NAMES = ["url", "title", "filename", "finalUrl"];

/** The first sign of an incognito window in a raw message. The logs of whole messages end there. */
export const SAYS_INCOGNITO = /incognito\\*"\s*:\s*true/;
export const LOG_ENDS = "An incognito window is in use: nothing more is logged until the next start.";

/** What a call says before anybody has answered it: does it ask for an incognito window? */
export function asksIncognito(params) {
  if (params?.incognito === true) return true;
  return Array.isArray(params?.actions) && params.actions.some((step) => (step?.args || step?.params)?.incognito === true);
}

// Addresses, titles and file names in the entries that are marked `incognito: true`.
function textsOf(value, out = []) {
  if (Array.isArray(value)) for (const item of value) textsOf(item, out);
  else if (value && typeof value === "object") {
    if (value.incognito === true) for (const name of NAMES) if (typeof value[name] === "string") out.push(value[name]);
    for (const item of Object.values(value)) if (item && typeof item === "object") textsOf(item, out);
  }
  return out;
}

const decoded = (text) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

/**
 * known: ids of sessions that are incognito ones already, from the process this one replaces.
 * onFirst: called once, when the first mark or wish is seen.
 */
export function createIncognito({ known = [], onFirst = () => {}, max = 1000 } = {}) {
  const sessions = new Set(known);
  const runs = new Set();
  const texts = new Map(); // session → Set of texts
  let any = false;

  function cap(set) {
    if (set.size > max) set.delete(set.keys().next().value);
  }
  function first() {
    if (any) return;
    any = true;
    onFirst();
  }

  /** The session works in incognito: from now on nothing of it is written. */
  function mark(clientId, runId = null) {
    first();
    if (clientId) sessions.add(clientId);
    if (runId) runs.add(runId);
    cap(sessions);
    cap(runs);
  }

  function saw(clientId, runId, result) {
    first();
    if (runId) runs.add(runId);
    cap(runs);
    const mine = texts.get(clientId) || new Set();
    texts.delete(clientId);
    texts.set(clientId, mine); // to the end
    cap(texts);
    for (const text of textsOf(result)) {
      for (const form of [text, text.split("#")[0], decoded(text), encodeURIComponent(text)]) if (form.length >= TEXT_MIN) mine.add(form);
      while (mine.size > TEXTS_MAX) mine.delete(mine.values().next().value);
    }
  }

  /** The reply without the extension's mark, which is noted for the session and the script. */
  function take(result, { clientId = null, runId = null } = {}) {
    if (!result || typeof result !== "object" || !("__private" in result)) return result;
    const { __private: is, ...rest } = result;
    if (is === "seen") saw(clientId, runId, rest);
    else if (is) mark(clientId, runId);
    return rest;
  }

  /** May this be written down? `data`: all that would be, before anything is cut or masked. */
  function mayWrite({ clientId = null, runId = null, params, data } = {}) {
    if ((clientId && sessions.has(clientId)) || (runId && runs.has(runId)) || asksIncognito(params)) return false;
    const mine = texts.get(clientId);
    if (!mine?.size) return true;
    const text = JSON.stringify([params, data]);
    for (const part of mine) if (text.includes(part) || text.includes(JSON.stringify(part).slice(1, -1))) return false;
    return true;
  }

  /** A client that has no session ids has finished: its next work begins anew. */
  function forget(clientId) {
    sessions.delete(clientId);
    texts.delete(clientId);
  }

  return { take, mark, forget, mayWrite, isIncognito: (clientId) => sessions.has(clientId) };
}

/** The error of a tool that would write to a folder of its own choice. */
export const NOT_NAMED = (how) =>
  `INCOGNITO_NOT_SAVED: this session worked in an incognito window, and AutoDOM writes nothing of that to a file by itself. ${how}`;
