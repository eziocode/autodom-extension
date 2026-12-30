// Native dialogs and whether the agent has heard of them.
//
// handle_dialog answers only a dialog that was named to the agent. The extension keeps
// that rule, and to it a dialog is named once a reply with it has left. This side knows
// what became of the reply: a script can keep it to itself, a long result is cut, a
// client gives up on a call. So each MCP call, run_code script and chat request keeps
// notes of the dialogs its tool calls named and did not answer. They are added to the
// text for the agent where it does not show them, or taken back in the extension.
//
// The extension says which dialog a reply names (dialogState: { key, open }), and when one
// opens (DIALOG_OPENED) or closes (DIALOG_CLOSED) in a tab of the client. So a dialog that
// opens by itself while a script runs is noted too. An older extension says none of this:
// a note may then be about a dialog that is gone, so its text does not say that it is open.
//
// They also look after what the extension says must be told: `__tell`, a text that is in the
// result's `note` as well. It is added to a reply that leaves it out.
import { AsyncLocalStorage } from "node:async_hooks";

// Longest time between the end of a script and the reply about it.
const COLLECT_MS = 1000;
// For a browser that went away without saying that its dialogs have closed.
const KEYS_KEPT = 20;

/** The native dialog a tool result names, or null. */
export function dialogIn(result) {
  const dialog = result?.page_changes?.dialog || result?.dialog;
  return typeof dialog?.type === "string" && typeof dialog.message === "string" ? dialog : null;
}

const parsed = (text) => {
  if (!/^\s*[[{"]/.test(text)) return undefined;
  try {
    return JSON.parse(text);
  } catch (_) {
    return undefined;
  }
};
const literally = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The most values, and characters of text, that are looked through for one result or reply.
const MOST_VALUES = 200_000;
const MOST_TEXT = 8_000_000;

// Whether something in the value, or in the JSON of its strings, is a match. A page can
// decide how deep that goes, so this keeps a list and does not call itself. undefined: it
// is too much, or cannot be read.
function has(value, isMatch, isMatchingText = () => false) {
  const list = [value];
  let values = MOST_VALUES;
  let text = MOST_TEXT;
  try {
    while (list.length) {
      const one = list.pop();
      if (typeof one === "string") {
        if ((text -= one.length) < 0) return undefined;
        const inner = parsed(one);
        if (inner !== undefined) list.push(inner);
        else if (isMatchingText(one)) return true;
      } else if (one && typeof one === "object") {
        if (isMatch(one)) return true;
        const inside = Object.values(one);
        if ((values -= inside.length) < 0) return undefined;
        for (const next of inside) list.push(next);
      }
    }
    return false;
  } catch (_) {
    return undefined;
  }
}

// Whether one text of a reply shows the dialog: in page_changes, or beside an error such as
// DIALOG_OPEN, also inside a string. Its words alone, or an answer to it, do not show it.
function shows(text, { type, message }) {
  const same = (dialog) => dialog?.type === type && dialog.message === message;
  const reply = parsed(text);
  if (reply !== undefined) {
    return has(reply, (value) => same(value.page_changes?.dialog) || (value.success !== true && same(value.dialog))) === true;
  }
  // JSON among other text, or cut.
  const json = [type, message].map((value) => literally(JSON.stringify(value)));
  const before = String.raw`(?:"page_changes"\s*:\s*\{|"error"\s*:\s*"(?:[^"\\]|\\.)*"\s*,)\s*"dialog"\s*:\s*\{\s*`;
  const inText = new RegExp(String.raw`${before}"type"\s*:\s*${json[0]}\s*,\s*"message"\s*:\s*${json[1]}`);
  return has([text], () => false, (one) => inText.test(one)) === true;
}

// Whether a result has a dialog anywhere but where the tool itself puts one. That comes
// from the page, which could copy its own dialog there. Yes also when nobody can say.
function hasCopy(result) {
  const { dialog, page_changes: changes, ...rest } = result && typeof result === "object" ? result : { result };
  const elsewhere = [...Object.values(rest), ...Object.values({ ...changes, dialog: undefined })];
  return has(elsewhere, (value) => dialogIn(value) !== null, (text) => /"dialog\\*"\s*:/.test(text)) !== false;
}

const line = ({ dialog }) => `This native dialog opened and was not answered: ${JSON.stringify(dialog)}`;
const textOf = ({ type, message }) => JSON.stringify([type, message]);

class Notes {
  #dialogs = []; // not told yet: { key, dialog, closed, takeBack: [functions] }
  #keys = new Map(); // textOf() -> keys of all dialogs heard of with that text
  #answers = 0;
  #script = null; // the notes of the run_code script this call reports on
  #over = false;
  #copied = false; // a page has said something that looks like a dialog's result
  #tells = new Set(); // texts that must be in the reply
  #inText = null; // as last asked about: { noted, shown }, sets of #dialogs, and { tells }
  #shared; // { live, tell } of all notes
  client = null;

  constructor(shared) {
    this.#shared = shared;
  }

  /** A tool call begins. */
  calls(client) {
    this.client = client;
    if (!this.#over) this.#shared.live.add(this);
  }

  /** A tool call has its result. takeBack: tells the extension that the agent did not get it. */
  heard(tool, result, takeBack, { dialogState } = {}) {
    if (typeof result?.__tell === "string" && !this.#over) this.#tells.add(result.__tell);
    this.#copied ||= hasCopy(result);
    const dialog = dialogIn(result);
    if (!dialog) return;
    // From an older extension two results with the same text may be about one dialog or two.
    const key = dialogState?.key ?? `${this.#answers}:${textOf(dialog)}`;
    this.#remember(dialog, dialogState?.key ?? Symbol("unknown"));
    if (tool === "handle_dialog" && result.success) {
      this.#dialogs = this.#dialogs.filter((known) => known.key !== key);
      this.#answers++;
    } else if (this.#over) takeBack();
    else {
      const known = this.#add(key, dialog);
      known.takeBack.push(takeBack);
      if (dialogState?.open === false) known.closed = true;
    }
  }

  /** A dialog has opened in a tab of the client. */
  opened(key, dialog) {
    this.#remember(dialog, key);
    this.#add(key, dialog);
  }

  closed(key) {
    for (const known of this.#dialogs) if (known.key === key) known.closed = true;
    // One that no result has named is nobody's business any more.
    this.#dialogs = this.#dialogs.filter((known) => !known.closed || known.takeBack.length);
  }

  reportsOn(script) {
    this.#script = script;
  }

  /** What the agent's text, or its texts, have to say in addition. */
  missingFrom(text) {
    const texts = [text].flat();
    const all = this.#all();
    const shown = new Set(all.filter((known) => this.#isShown(known, texts)));
    const noted = new Set(all.filter((known) => !known.closed && !shown.has(known)));
    const tells = new Set([...this.#tells, ...(this.#script?.#tells ?? [])]);
    this.#inText = { shown, noted, tells };
    // As text, or as a string in JSON, where a quote has a backslash before it.
    const isLeftOut = (tell) => !texts.some((one) => one.includes(tell) || one.includes(JSON.stringify(tell).slice(1, -1)));
    return [...[...noted].map(line), ...[...tells].filter(isLeftOut)];
  }

  /** The agent has the text of the last missingFrom(), with what that returned. It knows of
   *  those dialogs and no others: one that has opened since is for the next text. */
  told() {
    const { shown = new Set(), noted = new Set(), tells = [] } = this.#inText || {};
    this.#inText = null;
    const client = this.client ?? this.#script?.client;
    // The extension knows what it has named in a result, but not what a note has.
    for (const known of noted) if (!known.closed && !known.takeBack.length) this.#shared.tell(client, known.key);
    const isLeft = (known) => {
      if (shown.has(known) || noted.has(known)) return false;
      if (known.closed) known.takeBack.forEach((fn) => fn());
      return !known.closed;
    };
    for (const notes of [this, this.#script]) {
      if (!notes) continue;
      notes.#dialogs = notes.#dialogs.filter(isLeft);
      for (const tell of tells) notes.#tells.delete(tell);
    }
  }

  /** Nothing more goes to the agent from here. */
  end() {
    this.close();
    this.#shared.live.delete(this);
    for (const { takeBack } of this.#all()) takeBack.forEach((fn) => fn());
    for (const notes of [this, this.#script]) if (notes) notes.#dialogs = [];
  }

  /** No call of it runs any more: a late result does not count. */
  close() {
    this.#over = true;
  }

  #add(key, dialog) {
    let known = this.#dialogs.find((one) => one.key === key);
    if (!known) this.#dialogs.push((known = { key, dialog, closed: false, takeBack: [] }));
    return known;
  }

  #remember(dialog, key) {
    const text = textOf(dialog);
    this.#keys.set(text, (this.#keys.get(text) || new Set()).add(key));
  }

  // Only a result can have put it there, and the text does not say which dialog it shows.
  // With two of the same words, or a copy by the page, it is not clear, and one note too
  // many does no harm.
  #isShown({ dialog, takeBack }, texts) {
    const both = [this, this.#script].filter(Boolean);
    const keys = new Set(both.flatMap((notes) => [...(notes.#keys.get(textOf(dialog)) || [])]));
    return takeBack.length > 0 && keys.size === 1 && !both.some((notes) => notes.#copied) && texts.some((text) => shows(text, dialog));
  }

  #all() {
    return [...this.#dialogs, ...(this.#script ? this.#script.#dialogs : [])];
  }
}

export function createDialogNotes({ collectMs = COLLECT_MS } = {}) {
  const context = new AsyncLocalStorage();
  const scripts = new Map(); // runId -> Notes
  const ended = new Map(); // the same, for those that ended a moment ago
  // client -> keys of open dialogs that only a note has named. Filled by told() alone.
  const byNote = new Map();
  const shared = {
    live: new Set(),
    tell(client, key) {
      if (!byNote.has(client)) byNote.set(client, new Set());
      const keys = byNote.get(client).add(key);
      if (keys.size > KEYS_KEPT) keys.delete(keys.values().next().value);
    },
  };

  return {
    start: () => new Notes(shared),
    current: () => context.getStore() || null,
    run: (notes, fn) => context.run(notes, fn),

    /** From the extension. */
    opened(key, dialog, clients) {
      for (const notes of shared.live) if (clients.includes(notes.client)) notes.opened(key, dialog);
    },
    closed(key) {
      for (const notes of shared.live) notes.closed(key);
      for (const [client, keys] of byNote) if (keys.delete(key) && !keys.size) byNote.delete(client);
    },
    /** Dialogs that only a note has named to this client's agent. They go with each of its
     *  calls until they close: a call may go to another browser, or not go at all. */
    toldKeys: (client) => [...(byNote.get(client) || [])],

    /** The notes of a run_code script. */
    script(runId) {
      if (!scripts.has(runId)) scripts.set(runId, new Notes(shared));
      return scripts.get(runId);
    },
    /** The current call waits for that script, or returns what it has come to. */
    report(runId) {
      const notes = scripts.get(runId) ?? ended.get(runId);
      if (notes) context.getStore()?.reportsOn(notes);
    },
    /** The script is over. A call that waits for it reports on it at once; without one nobody does. */
    scriptEnded(runId) {
      const notes = scripts.get(runId);
      if (!notes) return;
      notes.close();
      scripts.delete(runId); // it can be resumed at once, with the same ID
      ended.set(runId, notes);
      setTimeout(() => {
        if (ended.get(runId) === notes) ended.delete(runId);
        notes.end();
      }, collectMs).unref?.();
    },
  };
}
