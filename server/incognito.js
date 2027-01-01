// What may be written to a file, now that sessions can work in incognito windows.
//
// Something is written only when it is known to be about normal windows. Not known yet, no
// session named, no answer from the browser, a server that has just started: then only the
// time and the tool are.
//
// The extension marks each reply with `__private`: false for a session in normal windows ("now":
// for this call only; "unknown": it cannot say; a list: the numbers of private tabs it named); true
// for a call on an incognito tab, or of a session that worked in one; "seen" when a normal
// session was shown the user's incognito tabs in a list. take() takes the mark off and
// remembers it, in memory only. Everything that writes about a call asks whyNot(): the audit
// log, the tool-error log, run_code records, scripts, step pictures, site memory, HAR and
// other exports.
//
// A session that was only shown such tabs goes on being a normal one. A run_code script that
// read them can hand on a part of what it read, in any form, so nothing is kept of that run.
// Of later calls, what names one of these tabs by its whole address, title, file name or its
// number is not kept. A part of one, or other words for it, is not recognised.

const TEXT_MIN = 4; // a shorter title would be found everywhere
const TEXTS_MAX = 2000; // per session
const NAMES = ["url", "title", "filename", "finalUrl"];
const IDS = /^(id|tabId|windowId)$/;

const SAYS_INCOGNITO = /incognito\\*["']?\s*:\s*true/; // script text included
const REPLY_SAYS = /incognito\\*"\s*:\s*true|__private\\*"\s*:\s*(?:true|\\*"seen|\[)/;
// What the server tells of itself: the lists of tools and prompts, the guide.
const OWN_TEXTS = ["tools", "instructions", "prompts", "resources", "resourceTemplates", "contents", "messages"];

/**
 * Is a raw message, one line of JSON, the first sign of an incognito window? The logs of whole
 * messages end there. Only what a call says and what is answered counts, not the server's own texts.
 */
export function showsIncognito(line) {
  if (!SAYS_INCOGNITO.test(line) && !REPLY_SAYS.test(line)) return false;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return true; // cannot be read, so it is not known
  }
  return [message].flat().some((m) => {
    if (!m || typeof m !== "object") return false;
    const { result, ...rest } = m;
    if (SAYS_INCOGNITO.test(JSON.stringify(rest))) return true;
    return result !== undefined && !OWN_TEXTS.some((name) => result?.[name] !== undefined) && REPLY_SAYS.test(JSON.stringify(result));
  });
}
export const LOG_ENDS = "An incognito window is in use: nothing more is logged until the next start.";

/** What a call says before anybody has answered it: does it ask for an incognito window? */
export function asksIncognito(params) {
  if (params?.incognito === true) return true;
  if (typeof params?.code === "string" && SAYS_INCOGNITO.test(params.code)) return true;
  if (params?.args && typeof params.args === "object" && asksIncognito(params.args)) return true; // use_tool
  return Array.isArray(params?.actions) && params.actions.some((step) => asksIncognito(step?.args || step?.params));
}

// Addresses, titles, file names and numbers in the entries that are marked `incognito: true`.
function namesOf(value, out = { texts: [], ids: [] }) {
  if (Array.isArray(value)) for (const item of value) namesOf(item, out);
  else if (value && typeof value === "object") {
    if (value.incognito === true) {
      for (const name of NAMES) if (typeof value[name] === "string") out.texts.push(value[name]);
      for (const [key, id] of Object.entries(value)) if (IDS.test(key) && Number.isInteger(id)) out.ids.push(id);
    }
    for (const item of Object.values(value)) if (item && typeof item === "object") namesOf(item, out);
  }
  return out;
}

// Is one of these numbers named as a tab or window: in a field, or in the words of an error?
function namesId(ids, value) {
  if (typeof value === "string") return [...value.matchAll(/\b(?:tab|window)s?\s+(\d+)/gi)].some(([, id]) => ids.has(Number(id)));
  if (Array.isArray(value)) return value.some((item) => namesId(ids, item));
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, item]) => (/(^id|tabIds?|windowId|Tab)$/.test(key) && [item].flat().some((id) => ids.has(id))) || namesId(ids, item));
}

const decoded = (text) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};
const formsOf = (text) => [text, text.split("#")[0], text.split(/[\\/]/).pop(), decoded(text), encodeURIComponent(text)];

/**
 * known, readers: ids of sessions that worked in incognito, or were shown incognito tabs, in the
 * process this one replaces. onNormal: called with a session once it is known to be normal. onFirst: called once, with the first of them or the first sign of one.
 */
export function createIncognito({ known = [], readers = [], onFirst = () => {}, onNormal = () => {}, max = 1000 } = {}) {
  const sessions = new Set(known);
  const normal = new Set(); // sessions the browser has said it of
  const marking = new Set(); // browsers that have sent a mark
  const once = new Set(); // those of them it said it of for one call only
  const runs = new Set();
  const seen = new Map(); // session → { texts, ids } it was shown
  const blind = new Set(readers); // it was shown some, and which is not known any more
  let any = false;
  if (sessions.size || blind.size) first();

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
    if (clientId) {
      sessions.add(clientId);
      normal.delete(clientId);
    }
    if (runId) runs.add(runId);
    cap(sessions);
    cap(runs);
  }

  function saw(clientId, runId, result) {
    first();
    if (runId) runs.add(runId);
    cap(runs);
    named(clientId, namesOf(result));
  }

  function named(clientId, { texts = [], ids = [] }) {
    first();
    const mine = seen.get(clientId) || { texts: new Set(), ids: new Set() };
    seen.delete(clientId);
    seen.set(clientId, mine); // to the end
    cap(seen);
    for (const id of ids) mine.ids.add(id);
    for (const text of texts) {
      // Not "page" for https://site/page: only a file's name is known without its path.
      for (const form of formsOf(text)) if (form.length >= TEXT_MIN && (form !== text.split(/[\\/]/).pop() || !/^\w+:\/\//.test(text))) mine.texts.add(form);
      while (mine.texts.size > TEXTS_MAX) mine.texts.delete(mine.texts.values().next().value);
    }
  }

  /**
   * The reply without the extension's mark, which is noted for the session and the script.
   * answered: it is the browser's, `from` its id. An extension from before the mark existed sends
   * none for a normal tab; from any other a reply without one says nothing. ends: the call finished
   * the client's work, so "normal" tells nothing of what was not known before.
   */
  function take(result, { clientId = null, runId = null, answered = false, from = "", ends = false } = {}) {
    const has = !!result && typeof result === "object" && "__private" in result;
    if (has) marking.add(from);
    if (marking.has(from)) answered = false;
    const { __private: is = false, ...rest } = has ? result : {};
    if (is === true) mark(clientId, runId);
    else if (is !== "unknown") {
      if (is === "now" && clientId && !normal.has(clientId)) once.add(clientId);
      const isNews = (has || answered) && !ends && clientId && !sessions.has(clientId) && !normal.has(clientId);
      if (isNews) normal.add(clientId);
      cap(normal);
      if (is === "seen") saw(clientId, runId, rest);
      if (Array.isArray(is)) named(clientId, { ids: is });
      if (isNews) onNormal(clientId);
    }
    return has ? rest : result;
  }

  /**
   * Why this may not be written down: "incognito", "unknown", or null when it may. `data`: all that
   * would be, before anything is cut or masked.
   */
  function whyNot({ clientId = null, runId = null, params, data } = {}) {
    if ((clientId && sessions.has(clientId)) || (runId && runs.has(runId)) || asksIncognito(params)) return "incognito";
    if (!clientId || !normal.has(clientId)) return "unknown";
    if (blind.has(clientId)) return "incognito";
    const mine = seen.get(clientId);
    if (!mine) return null;
    const text = JSON.stringify([params, data]);
    for (const part of mine.texts) if (text.includes(part) || text.includes(JSON.stringify(part).slice(1, -1))) return "incognito";
    return namesId(mine.ids, [params, data].flat()) ? "incognito" : null;
  }

  /** Its next call begins. */
  function begin(clientId) {
    if (once.delete(clientId)) normal.delete(clientId);
  }

  /** A client that has no session ids has finished: its next work begins anew. */
  function forget(clientId) {
    for (const ids of [sessions, normal, seen, blind]) ids.delete(clientId);
  }

  return {
    take,
    mark,
    forget,
    begin,
    whyNot,
    mayWrite: (about) => whyNot(about) === null,
    isIncognito: (clientId) => sessions.has(clientId),
    isReader: (clientId) => seen.has(clientId) || blind.has(clientId),
  };
}

/** The error of a tool that would write to a folder of its own choice. */
export const NOT_NAMED = (how) =>
  `INCOGNITO_NOT_SAVED: this session worked in an incognito window or was shown one of its tabs, and AutoDOM writes nothing of that to a file by itself. ${how}`;
