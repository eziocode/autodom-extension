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
import { AsyncLocalStorage } from "node:async_hooks";

// Longest time between the end of a script and the reply about it.
const COLLECT_MS = 1000;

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

// Whether one text of a reply shows the dialog: in page_changes, or beside an error such as
// DIALOG_OPEN, also inside a string. Its words alone, or an answer to it, do not show it.
function shows(text, { type, message }) {
  const same = (dialog) => dialog?.type === type && dialog.message === message;
  const inValue = (value) => {
    if (typeof value === "string") return inValue(parsed(value));
    if (!value || typeof value !== "object") return false;
    if (same(value.page_changes?.dialog) || (value.success !== true && same(value.dialog))) return true;
    return Object.values(value).some(inValue);
  };
  const reply = parsed(text);
  if (reply !== undefined) return inValue(reply);
  // JSON among other text, or cut.
  const json = [type, message].map((value) => literally(JSON.stringify(value)));
  const before = String.raw`(?:"page_changes"\s*:\s*\{|"error"\s*:\s*"(?:[^"\\]|\\.)*"\s*,)\s*"dialog"\s*:\s*\{\s*`;
  return new RegExp(String.raw`${before}"type"\s*:\s*${json[0]}\s*,\s*"message"\s*:\s*${json[1]}`).test(text);
}

const line = ({ dialog }) => `This native dialog opened and was not answered: ${JSON.stringify(dialog)}`;
const textOf = ({ type, message }) => JSON.stringify([type, message]);

class Notes {
  #dialogs = []; // not told yet: { key, dialog, closed, takeBack: [functions] }
  #keys = new Map(); // textOf() -> keys of all dialogs heard of with that text
  #answers = 0;
  #script = null; // the notes of the run_code script this call reports on
  #over = false;
  #texts = []; // the agent's, as last asked about
  #shared; // { live, told } of all notes
  client = null;
  tools = new Set(); // called so far

  constructor(shared) {
    this.#shared = shared;
  }

  /** A tool call begins. */
  calls(client, tool) {
    this.client = client;
    this.tools.add(tool);
    if (!this.#over) this.#shared.live.add(this);
  }

  /** A tool call has its result. takeBack: tells the extension that the agent did not get it. */
  heard(tool, result, takeBack, { dialogState } = {}) {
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
    this.#texts = [text].flat();
    // The page's next question often opens before the answer to the last one has its reply.
    if (this.tools.size === 1 && this.tools.has("handle_dialog")) return [];
    return this.#all().filter((known) => !known.closed && !this.#isShown(known)).map(line);
  }

  /** The agent has the text, with what was missing. */
  told() {
    const all = this.#all();
    for (const { takeBack } of all.filter((known) => known.closed && !this.#isShown(known))) takeBack.forEach((fn) => fn());
    // The extension does not know that the agent has these from a note.
    const byNote = all.filter((known) => !known.closed && !known.takeBack.length).map(({ key }) => key);
    const client = this.client ?? this.#script?.client;
    if (byNote.length) this.#shared.told.set(client, [...(this.#shared.told.get(client) || []), ...byNote]);
    this.#clear();
  }

  /** Nothing more goes to the agent from here. */
  end() {
    this.close();
    this.#shared.live.delete(this);
    for (const { takeBack } of this.#all()) takeBack.forEach((fn) => fn());
    this.#clear();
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

  // The text says nothing of which dialog it shows. With two of the same words it is not
  // clear, and one note too many does no harm.
  #isShown({ dialog }) {
    const keys = [this, this.#script].flatMap((notes) => [...(notes?.#keys.get(textOf(dialog)) || [])]);
    return new Set(keys).size <= 1 && this.#texts.some((text) => shows(text, dialog));
  }

  #all() {
    return [...this.#dialogs, ...(this.#script ? this.#script.#dialogs : [])];
  }

  #clear() {
    this.#dialogs = [];
    if (this.#script) this.#script.#dialogs = [];
  }
}

export function createDialogNotes({ collectMs = COLLECT_MS } = {}) {
  const context = new AsyncLocalStorage();
  const scripts = new Map(); // runId -> Notes
  const ended = new Map(); // the same, for those that ended a moment ago
  const shared = { live: new Set(), told: new Map() }; // told: client -> keys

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
    },
    /** Dialogs that only a note has named to this client's agent, for its next call. */
    toldKeys(client) {
      const keys = shared.told.get(client) || [];
      shared.told.delete(client);
      return keys;
    },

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
