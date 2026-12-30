// Native dialogs and whether the agent has heard of them.
//
// handle_dialog answers only a dialog that was named to the agent. The extension keeps
// that rule, and to it a dialog is named once a reply with it has left. This side knows
// what became of the reply: a script can keep it to itself, a long result is cut, a
// client gives up on a call. So each MCP call, run_code script and chat request keeps
// notes of the dialogs its tool calls named and did not answer. They are added to the
// text for the agent where it does not show them, or taken back in the extension.
//
// The extension says with each reply whether its dialog is still open (dialogState), and
// later when it has closed (DIALOG_CLOSED). An older one says neither: a note may then be
// about a dialog that is gone, so its text does not say that the dialog is open.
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

class Notes {
  #open = []; // { dialog, calls: call id -> takeBack }
  #byCall; // call id -> the Notes that heard it, for all
  #script = null; // the notes of the run_code script this call reports on
  #over = false;

  constructor(byCall = new Map()) {
    this.#byCall = byCall;
  }

  /** A tool call has its result. takeBack: tells the extension that the agent did not get it. */
  heard(tool, result, takeBack, { callId = Symbol("call"), dialogState } = {}) {
    const dialog = dialogIn(result);
    if (!dialog || dialogState === "closed") return;
    const at = this.#open.findIndex((note) => note.dialog.type === dialog.type && note.dialog.message === dialog.message);
    if (tool === "handle_dialog" && result.success) {
      // From an older extension; it does not say which one of the same text.
      if (at >= 0) for (const id of [...this.#open[at].calls.keys()]) this.closed(id);
    } else if (this.#over) takeBack();
    else {
      if (at < 0) this.#open.push({ dialog, calls: new Map() });
      this.#open.at(at).calls.set(callId, takeBack);
      this.#byCall.set(callId, this);
    }
  }

  /** The dialog that the reply to this call named has closed. */
  closed(callId) {
    this.#byCall.delete(callId);
    this.#open = this.#open.filter(({ calls }) => !calls.delete(callId) || calls.size);
  }

  reportsOn(script) {
    this.#script = script;
  }

  /** What the agent's text, or its texts, have to say in addition. */
  missingFrom(text) {
    const texts = [text].flat();
    return this.#all()
      .filter(({ dialog }) => !texts.some((one) => shows(one, dialog)))
      .map(line);
  }

  /** The agent has the text. */
  told() {
    for (const { calls } of this.#all()) for (const id of calls.keys()) this.#byCall.delete(id);
    this.#open = [];
    if (this.#script) this.#script.#open = [];
  }

  /** Nothing more goes to the agent from here. */
  end() {
    this.close();
    for (const { calls } of this.#all()) for (const takeBack of calls.values()) takeBack();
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
  const byCall = new Map(); // call id -> Notes with its dialog

  return {
    start: () => new Notes(byCall),
    current: () => context.getStore() || null,
    run: (notes, fn) => context.run(notes, fn),

    /** The dialogs that the replies to these calls named have closed. */
    closed: (callIds) => callIds.forEach((id) => byCall.get(id)?.closed(id)),

    /** The notes of a run_code script. */
    script(runId) {
      if (!scripts.has(runId)) scripts.set(runId, new Notes(byCall));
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
