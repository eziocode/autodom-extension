/**
 * AutoDOM — the part of dialog-hook.js that runs as code of the page
 *
 * It wraps the page's alert, confirm and prompt. Firefox kills everything in the
 * add-on's own world when the add-on is updated, turned off or removed, and the page
 * keeps calling these three. So they live here: when the hook is dead, they are the
 * browser's own again, also where the page saved one of them.
 */
(() => {
  "use strict";

  const LINK = "__autodomDialogLink"; // left by dialog-hook.js, which runs first
  const link = window[LINK];
  if (!link) return;
  delete window[LINK];

  // Kept now: the page may replace them later.
  const { apply } = Reflect;
  const { concat } = "";
  const own = { __proto__: null }; // name -> the browser's function
  const ours = { __proto__: null }; // name -> its wrapper

  // on: wrappers in place. What the page has put there itself stays.
  function place(on) {
    const [from, to] = on ? [own, ours] : [ours, own];
    let placed = false;
    for (const name in ours) {
      if (window[name] === from[name]) window[name] = to[name];
      placed ||= window[name] === ours[name];
    }
    return placed;
  }

  function isThisTab(target) {
    if (target == null || target === window) return true;
    try {
      return target.window === target && target.top === window.top && Boolean(target.document);
    } catch {
      return false; // a window of another site
    }
  }

  // As the browser takes a text from the page: missing or undefined is "", but
  // alert(undefined) says "undefined". Runs the page's own toString, and throws what
  // the browser would throw.
  const textOf = (name, args, i) => (i >= args.length || (args[i] === undefined && name !== "alert") ? "" : apply(concat, "", [args[i]]));

  const hook = link(place);
  for (const name of ["alert", "confirm", "prompt"]) {
    if (!hook.isBrowserOwn(name)) continue;
    own[name] = window[name];
    // A Proxy has the name, length and other properties of the browser's function.
    ours[name] = new Proxy(own[name], {
      __proto__: null,
      apply(target, self, args) {
        // Not for this tab, or an error: the browser's function knows what to do.
        if (!isThisTab(self)) return apply(target, self, args);
        const message = textOf(name, args, 0);
        const defaultPrompt = name === "prompt" ? textOf(name, args, 1) : "";
        // No page code runs in the hook, so an error means that it is dead.
        try {
          const answer = hook.ask(name, message, defaultPrompt);
          if (answer) return answer[0];
        } catch {}
        try {
          return apply(target, self, name === "prompt" ? [message, defaultPrompt] : [message]);
        } finally {
          try {
            hook.closed();
          } catch {}
        }
      },
    });
  }
  place(true);
})();
// Without this the page could read the add-on's address, which is unique to this
// browser, in the stack of an error.
//# sourceURL=dialog
