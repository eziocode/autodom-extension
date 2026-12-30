/**
 * AutoDOM — the part of console-hook.js that runs as code of the page
 *
 * It wraps the console methods, so that console-hook.js hears of each call. When the
 * add-on is gone they only do what the browser's do (see dialog-page.js).
 */
(() => {
  "use strict";

  const LINK = "__autodomConsoleLink"; // left by console-hook.js, which runs first
  const link = window[LINK];
  if (!link) return;
  delete window[LINK];

  const { apply, set } = Reflect;
  const { console } = window;
  const own = { __proto__: null }; // name -> the function that was there
  const ours = { __proto__: null }; // name -> its wrapper

  // on: wrappers in place. What the page has put there since stays. Returns whether they are,
  // which they are not when the page has locked its console.
  function place(on) {
    const [from, to] = on ? [own, ours] : [ours, own];
    for (const name in ours) if (console[name] === from[name]) set(console, name, to[name]);
    return console.log === ours.log;
  }

  const said = link(place);
  for (const name in said) {
    if (typeof console[name] !== "function") continue;
    const tell = said[name];
    own[name] = console[name];
    ours[name] = new Proxy(own[name], {
      __proto__: null,
      apply(target, self, args) {
        try {
          apply(tell, undefined, args);
        } catch {} // the hook is dead
        return apply(target, self, args);
      },
    });
  }
  return place(true);
})();
//# sourceURL=console
