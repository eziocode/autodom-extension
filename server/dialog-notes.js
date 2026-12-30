// Native dialogs and whether the agent has heard of them.
//
// handle_dialog answers only a dialog that was named to the agent. The extension keeps
// that rule, and to it a dialog is named once a reply with it has left. This side knows
// what became of the reply: a script can keep it to itself, a long result is cut, a
// client gives up on a call. So each MCP call, run_code script and chat request keeps
// notes of the dialogs its tool calls named and did not answer. They are added to the
// text for the agent where it does not show them, or taken back in the extension.
//
// The same way they look after what the extension says must be told: `__tell`, a text that
// is also in the result's `note`.
import { AsyncLocalStorage } from "node:async_hooks";

// Longest time between the end of a script and the reply about it.
const COLLECT_MS = 1000;

/** The native dialog a tool result names, or null. */
export function dialogIn(result) {
  const dialog = result?.page_changes?.dialog || result?.dialog;
  return typeof dialog?.type === "string" && typeof dialog.message === "string" ? dialog : null;
}

const dense = (text) => String(text).replace(/\s+/g, "");
const line = ({ dialog }) => `This native dialog opened and was not answered: ${JSON.stringify(dialog)}`;

class Notes {
  #open = []; // { dialog, takeBack: [functions] }
  #told = new Set(); // texts that must be in the reply
  #script = null; // the notes of the run_code script this call reports on
  #over = false;

  /** A tool call has its result. takeBack: tells the extension that the agent did not get it. */
  heard(tool, result, takeBack) {
    if (typeof result?.__tell === "string" && !this.#over) this.#told.add(result.__tell);
    const dialog = dialogIn(result);
    if (!dialog) return;
    const at = this.#open.findIndex((note) => note.dialog.type === dialog.type && note.dialog.message === dialog.message);
    if (tool === "handle_dialog" && result.success) {
      if (at >= 0) this.#open.splice(at, 1);
    } else if (this.#over) takeBack();
    else if (at >= 0) this.#open[at].takeBack.push(takeBack);
    else this.#open.push({ dialog, takeBack: [takeBack] });
  }

  reportsOn(script) {
    this.#script = script;
  }

  /** What the agent's text has to say in addition. */
  missingFrom(text) {
    const shown = dense(text);
    const texts = [...this.#told, ...(this.#script ? this.#script.#told : [])];
    const dialogs = this.#all()
      .filter(({ dialog: { type, message } }) => !shown.includes(dense(JSON.stringify({ type, message }).slice(1, -1))))
      .map(line);
    return [...dialogs, ...new Set(texts.filter((note) => !shown.includes(dense(note)) && !shown.includes(dense(JSON.stringify(note).slice(1, -1)))))];
  }

  /** The agent has the text. */
  told() {
    this.#open = [];
    this.#told.clear();
    if (!this.#script) return;
    this.#script.#open = [];
    this.#script.#told.clear();
  }

  /** Nothing more goes to the agent from here. */
  end() {
    this.close();
    for (const { takeBack } of this.#all()) takeBack.forEach((fn) => fn());
    this.told();
  }

  /** From now on nobody hears of a new one. */
  close() {
    this.#over = true;
  }

  #all() {
    return [...this.#open, ...(this.#script ? this.#script.#open : [])];
  }
}

export function createDialogNotes({ collectMs = COLLECT_MS } = {}) {
  const context = new AsyncLocalStorage();
  const scripts = new Map(); // runId -> Notes
  const ended = new Map(); // the same, for those that ended a moment ago

  return {
    start: () => new Notes(),
    current: () => context.getStore() || null,
    run: (notes, fn) => context.run(notes, fn),

    /** The notes of a run_code script. */
    script(runId) {
      if (!scripts.has(runId)) scripts.set(runId, new Notes());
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
