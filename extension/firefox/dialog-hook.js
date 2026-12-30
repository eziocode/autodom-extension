/**
 * AutoDOM — alert, confirm and prompt of a page, in Firefox
 *
 * Firefox gives add-ons no way to see or answer a page's dialog. This content
 * script puts its own functions in place of the page's three. They stop the page
 * as a dialog does, with a synchronous request that dialogs.js holds. dialogs.js
 * reads the dialog from here, leaves the answer here and cancels the request, so
 * nothing reaches the site. The address names only the call, never its text.
 *
 * No answer: the browser's own dialog opens. The page must notice none of this.
 */
(function () {
  "use strict";

  const STATE = "__autodomDialogs"; // on the add-on's view of the window, which the page cannot see
  if (window[STATE]) {
    window[STATE].hook();
    return;
  }

  const page = window.wrappedJSObject;
  const waiting = new Map(); // id -> { dialog, answer }
  const MAX_TEXT = 10000; // what dialogs.js is told; the browser's own dialog gets all of it
  const browserOwn = {}; // name -> the browser's function
  const replacements = {}; // name -> ours

  const report = (message) => {
    try {
      return chrome.runtime.sendMessage(message).catch(() => {});
    } catch (_) {} // the frame is already gone
  };

  // A page may have put its own function there; that one is left alone.
  const isBrowserOwn = (name, fn) =>
    typeof fn === "function" && new RegExp(`^function ${name}\\(\\) \\{\\s*\\[native code\\]\\s*\\}$`).test(Function.prototype.toString.call(fn));

  // As the browser takes a text from the page: missing or undefined is "", but
  // alert(undefined) says "undefined".
  function textOf(name, args, i) {
    const value = args[i];
    if (i >= args.length || (value === undefined && name !== "alert")) return "";
    return `${value?.wrappedJSObject ?? value}`; // runs the page's own toString
  }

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
  function ask(id, dialog) {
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

  function isThisTab(target) {
    if (target === window || target === undefined) return true;
    try {
      return target.window === target && target.top === window.top && Boolean(target.document);
    } catch (_) {
      return false; // a window of another site
    }
  }

  function call(name, self, args) {
    const own = browserOwn[name];
    // Not for this tab, or an error: the browser's function knows what to do.
    if (!isThisTab(self)) return Reflect.apply(own, self, args);
    const given = args.slice(0, name === "prompt" ? 2 : 1);
    let texts;
    try {
      texts = given.map((_, i) => textOf(name, given, i));
    } catch (error) {
      // An error of the page's goes on. One made here (for a symbol, say) would look foreign to it.
      if (error instanceof TypeError) return Reflect.apply(own, self, args);
      throw error;
    }
    if (!shownByBrowser()) return Reflect.apply(own, self, texts);

    const [message = "", defaultPrompt = ""] = texts;
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const dialog = { type: name, message, defaultPrompt };
    const answer = ask(id, dialog);
    if (answer) {
      if (name === "alert") return undefined;
      if (name === "confirm") return answer.accept;
      return answer.accept ? answer.text ?? defaultPrompt : null;
    }
    report({ type: "AUTODOM_DIALOG_NATIVE", id, dialog: brief(dialog) });
    try {
      return Reflect.apply(own, self, texts);
    } finally {
      report({ type: "AUTODOM_DIALOG_CLOSED", id });
    }
  }

  const brief = ({ type, message, defaultPrompt }) => ({ type, message: message.slice(0, MAX_TEXT), defaultPrompt: defaultPrompt.slice(0, MAX_TEXT) });

  for (const name of ["alert", "confirm", "prompt"]) {
    // A method, because `new alert()` is an error.
    const { [name]: fn } = {
      [name](...args) {
        return call(name, this, args);
      },
    };
    const exported = exportFunction(fn, page);
    Object.defineProperty(exported.wrappedJSObject ?? exported, "length", { value: 0, configurable: true });
    replacements[name] = exported;
  }

  // Also run again by dialogs.js, in a tab it starts to watch.
  function hook() {
    for (const [name, replacement] of Object.entries(replacements)) {
      if (!isBrowserOwn(name, page[name]) || page[name] === replacement) continue;
      browserOwn[name] = page[name];
      page[name] = replacement;
    }
    // Only AutoDOM's tabs need this. Known a moment after the page starts.
    report({ type: "AUTODOM_DIALOG_HOOK" })?.then((keep) => {
      if (keep === false) unhook();
    });
  }

  function unhook() {
    for (const [name, replacement] of Object.entries(replacements)) {
      if (page[name] === replacement) page[name] = browserOwn[name];
    }
  }

  window[STATE] = {
    hook,
    read: (id) => (waiting.has(id) ? brief(waiting.get(id).dialog) : null),
    answer(id, answer) {
      const call = waiting.get(id);
      if (call) call.answer = answer;
      return Boolean(call);
    },
  };
  hook();
})();
