/**
 * AutoDOM — windows that the browser blocked
 *
 * A browser opens a window for a page only when the user did something there. AutoDOM's
 * click is made by script, so what a page wants to open on it is often blocked, and no
 * browser tells an extension. The page itself is told: window.open gives null. So an action
 * that may open one is watched from the page's own world while it runs, in every frame.
 *
 * A blocked link or form with target=_blank tells nobody, nor does window.open with
 * noopener, which gives null when it worked too. These come with sure:false, and whether a
 * tab has opened decides.
 *
 * Not seen: form.submit(), and a window that the page tries to open after the action's end.
 */
(function () {
  "use strict";

  // A page function whose frame does not answer (busy, or blocked by a dialog) holds up no action.
  const ANSWER_MS = 1000;
  // The page is itself again after this long, should the worker stop before it says so.
  const LONGEST_MS = 60000;

  function _pageWatchOpens(key, longestMs) {
    const open = window.open;
    if (typeof open !== "function") return;
    const tried = [];
    const asked = []; // { e, url }: whether the page prevented it is known only later
    const absolute = (url) => new URL(url, document.baseURI).href;
    const watched = new Proxy(open, {
      apply(target, self, args) {
        const opened = Reflect.apply(target, self, args);
        try {
          const [url, , features] = args;
          if (opened === null) tried.push({ url: url ? absolute(String(url)) : "about:blank", sure: !/noopener|noreferrer/i.test(features) });
        } catch (_) {}
        return opened;
      },
    });
    const onEvent = (e) => {
      try {
        const submit = e.type === "submit";
        const el = submit ? e.target : e.composedPath().find((n) => (n.localName === "a" || n.localName === "area") && typeof n.href === "string" && n.href);
        if (!el) return;
        const of = (name) => (submit && e.submitter?.getAttribute(`form${name}`)) || el.getAttribute(name);
        const target = of("target") ?? document.querySelector("base[target]")?.target;
        if (!/^_blank$/i.test(target)) return;
        if (submit ? /^dialog$/i.test(of("method")) : el.hasAttribute("download")) return;
        const url = absolute(submit ? of("action") || document.baseURI : el.href);
        if (/^(https?|blob):/.test(url)) asked.push({ e, url });
      } catch (_) {}
    };
    const stop = () => {
      clearTimeout(timer);
      if (window.open === watched) window.open = open;
      for (const type of ["click", "submit"]) window.removeEventListener(type, onEvent, true);
      delete window[key];
      return [...tried, ...asked.filter(({ e }) => !e.defaultPrevented).map(({ url }) => ({ url, sure: false }))];
    };
    const timer = setTimeout(stop, longestMs);
    window.open = watched;
    for (const type of ["click", "submit"]) window.addEventListener(type, onEvent, true);
    Object.defineProperty(window, key, { value: stop, configurable: true });
  }

  function _pageStopWatchingOpens(key) {
    return window[key]?.();
  }

  /**
   * Watches a tab's page. Resolves to a function that ends it and gives what the page tried
   * to open and may not have got: [{ url, sure }], the sure ones first.
   */
  async function watch(tabId) {
    const key = crypto.randomUUID(); // a fixed name would let a page recognise AutoDOM
    const inPage = (func, args) => {
      let timer;
      const late = new Promise((resolve) => (timer = setTimeout(resolve, ANSWER_MS)));
      const run = chrome.scripting.executeScript({ target: { tabId, allFrames: true }, world: "MAIN", injectImmediately: true, func, args });
      return Promise.race([run, late]).catch(() => null).finally(() => clearTimeout(timer));
    };
    await inPage(_pageWatchOpens, [key, LONGEST_MS]);
    let answer = null;
    const stop = async () => {
      const frames = (await inPage(_pageStopWatchingOpens, [key])) || [];
      const tried = frames.flatMap((frame) => (Array.isArray(frame?.result) ? frame.result : []));
      return [...tried.filter((t) => t.sure), ...tried.filter((t) => !t.sure)];
    };
    return () => (answer ??= stop());
  }

  globalThis.AutoDOMBlockedPopups = { watch };
})();
