/**
 * AutoDOM — alert, confirm and prompt of a page, in Firefox
 *
 * Firefox gives add-ons no way to see or answer a page's dialog. dialog-page.js
 * wraps the page's three functions, and they ask here, in the add-on's own world.
 * This stops the page as a dialog does, with a synchronous request that dialogs.js
 * holds. dialogs.js reads the dialog from here, leaves the answer here and cancels
 * the request, so nothing reaches the site. The address names only the call, never
 * its text.
 *
 * No answer: the browser's own dialog opens. The page must notice none of this.
 */
(function () {
  "use strict";

  const STATE = "__autodomDialogs"; // on the add-on's view of the window, which the page cannot see
  if (window[STATE]) return window[STATE].hook();

  const MAX_TEXT = 10000; // what dialogs.js is told; the browser's own dialog gets all of it
  const page = window.wrappedJSObject;
  const waiting = new Map(); // id -> { dialog, answer }
  const shown = []; // ids of the browser's own dialogs, the last on top; null: not reported
  let place = null; // of dialog-page.js
  let active = true;

  const report = (message) => {
    try {
      return chrome.runtime.sendMessage(message).catch(() => {});
    } catch (_) {} // the frame is already gone
  };
  const brief = ({ type, message, defaultPrompt }) => ({ type, message: message.slice(0, MAX_TEXT), defaultPrompt: defaultPrompt.slice(0, MAX_TEXT) });

  // While a page is being left, and in a frame sandboxed without allow-modals, the
  // browser opens no dialog and answers at once.
  const LEAVING = ["beforeunload", "pagehide", "unload"];
  function shownByBrowser() {
    if (LEAVING.includes(window.event?.type)) return false;
    try {
      for (let win = window; win; win = win.parent === win ? null : win.parent) {
        const frame = win.frameElement;
        if (frame?.hasAttribute("sandbox") && !frame.sandbox.contains("allow-modals")) return false;
      }
    } catch (_) {} // a parent of another site
    return true;
  }

  // Blocks until dialogs.js has decided. null: no answer from AutoDOM.
  function wait(id, dialog) {
    const { origin } = window; // about:blank and srcdoc frames have their parent's
    if (!/^https?:/.test(origin)) return null;
    const call = { dialog, answer: null };
    waiting.set(id, call);
    try {
      const request = new XMLHttpRequest();
      request.open("GET", `${origin}/__autodom_dialog__?${id}`, false);
      request.send();
    } catch (_) {} // always: it is cancelled, or the page's policy blocks it
    waiting.delete(id);
    return call.answer;
  }

  // Called by the page's functions. null: open the browser's own dialog, then call closed().
  function ask(type, message, defaultPrompt) {
    shown.push(null);
    if (!active || !shownByBrowser()) return null;
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const dialog = { type, message, defaultPrompt };
    const answer = wait(id, dialog);
    if (!answer) {
      shown[shown.length - 1] = id;
      report({ type: "AUTODOM_DIALOG_NATIVE", id, dialog: brief(dialog) });
      return null;
    }
    shown.pop();
    report({ type: "AUTODOM_DIALOG_CLOSED", id });
    const value = type === "alert" ? undefined : type === "confirm" ? answer.accept : answer.accept ? answer.text ?? defaultPrompt : null;
    return cloneInto([value], page);
  }

  function closed() {
    const id = shown.pop();
    if (id) report({ type: "AUTODOM_DIALOG_CLOSED", id });
  }

  // A page may have put its own function there; that one is left alone.
  const isBrowserOwn = (name) =>
    typeof page[name] === "function" && new RegExp(`^function ${name}\\(\\) \\{\\s*\\[native code\\]\\s*\\}$`).test(Function.prototype.toString.call(page[name]));

  // Runs again when dialogs.js starts to watch the tab. Returns whether the page's
  // functions ask here; null: dialog-page.js has not run yet.
  function hook() {
    active = true;
    // Only AutoDOM's tabs need this. Known a moment after the page starts.
    report({ type: "AUTODOM_DIALOG_HOOK" })?.then((keep) => {
      if (keep === false) unhook();
    });
    return place && place(true);
  }

  function unhook() {
    active = false; // for a function the page has saved
    place?.(false);
  }

  window[STATE] = {
    hook,
    unhook,
    read: (id) => (waiting.has(id) ? brief(waiting.get(id).dialog) : null),
    answer(id, answer) {
      const call = waiting.get(id);
      if (call) call.answer = answer;
      return Boolean(call);
    },
  };

  const link = (pagePlace) => {
    place = pagePlace;
    return cloneInto({ ask, closed, isBrowserOwn }, page, { cloneFunctions: true });
  };
  exportFunction(link, page, { defineAs: "__autodomDialogLink" });
  return hook();
})();
