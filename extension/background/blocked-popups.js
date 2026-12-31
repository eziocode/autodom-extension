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
 * The page may go on to another address right after, so each try is told at once, through the
 * extension's own world.
 *
 * Not seen: what a page opens with a window.open of its own, whose null can mean anything,
 * form.submit(), a link with a target of its own name, and a window that the page
 * tries to open after the action's end.
 */
(function () {
  "use strict";

  // A page function whose frame does not answer (busy, or blocked by a dialog) holds up no action.
  const ANSWER_MS = 1000;
  // The page is itself again after this long, should the worker stop before it says so.
  const LONGEST_MS = 60000;

  function _pageWatchOpens(key, longestMs) {
    const open = window.open;
    const native = typeof open === "function" && open.name === "open" && /^function open\(\) \{\s*\[native code\]\s*\}$/.test(Function.prototype.toString.call(open));
    const doc = Math.random().toString(36).slice(2);
    const tried = [];
    const asked = []; // { e, url }: whether the page prevented it is known only later
    const all = () => [...tried, ...asked.filter(({ e }) => !e.defaultPrevented).map(({ url }) => ({ url, sure: false }))].slice(0, 100); // MOST_TRIES
    const tell = () => window.dispatchEvent(new CustomEvent(key, { detail: JSON.stringify({ doc, tried: all() }) }));
    const absolute = (url) => new URL(url, document.baseURI).href;
    const watched = native && new Proxy(open, {
      apply(target, self, args) {
        const opened = Reflect.apply(target, self, args);
        try {
          const [url, , features] = args;
          if (opened === null) {
            tried.push({ url: url ? absolute(String(url)) : "about:blank", sure: !/noopener|noreferrer/i.test(features) });
            tell();
          }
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
      if (native && window.open === watched) window.open = open;
      for (const type of ["click", "submit"]) window.removeEventListener(type, onEvent, true);
      window.removeEventListener("pagehide", leaves);
      window.dispatchEvent(new CustomEvent(key)); // it is over
      delete window[key];
      return { doc, tried: all() };
    };
    const leaves = () => asked.length && tell();
    const timer = setTimeout(stop, longestMs);
    if (native) window.open = watched;
    for (const type of ["click", "submit"]) window.addEventListener(type, onEvent, true);
    window.addEventListener("pagehide", leaves);
    Object.defineProperty(window, key, { value: stop, configurable: true });
  }

  // In the extension's own world, which can talk to the worker.
  function _pageTellOpens(key) {
    addEventListener(key, function tell(e) {
      if (!e.detail) return removeEventListener(key, tell);
      try {
        chrome.runtime.sendMessage({ type: "AUTODOM_BLOCKED_OPENS", key, told: String(e.detail) }).catch(() => {});
      } catch (_) {} // the extension was reloaded
    });
  }

  function _pageStopWatchingOpens(key) {
    return window[key]?.();
  }

  const told = new Map(); // key -> { tabId, byDocument: Map(document -> what it tried) }, of the watches that go on

  const MOST_TRIES = 100; // of one document, and documents of one watch
  const LONGEST_URL = 8192;

  // The page can find the key and send what it likes: only a proper list counts.
  function note(byDocument, { doc, tried } = {}) {
    const proper = (t) => typeof t?.url === "string" && t.url.length <= LONGEST_URL && typeof t.sure === "boolean";
    if (typeof doc !== "string" || !Array.isArray(tried) || tried.length > MOST_TRIES || !tried.every(proper)) return;
    if (byDocument.has(doc) || byDocument.size < MOST_TRIES) byDocument.set(doc, tried.map(({ url, sure }) => ({ url, sure })));
  }

  // Only from a script of ours in a page of the tab that is watched (senders.js).
  const isFromPage = (sender) => AutoDOMSenders.senderKind(sender, { extensionId: chrome.runtime.id, root: chrome.runtime.getURL("") }) === "page";
  chrome.runtime.onMessage.addListener((message, sender) => {
    if (message?.type !== AutoDOMSenders.OPENS || !isFromPage(sender)) return;
    const watched = told.get(message.key);
    if (watched?.tabId !== sender.tab.id) return;
    try {
      note(watched.byDocument, JSON.parse(message.told) ?? undefined);
    } catch (_) {} // not from us
  });

  const live = new Map(); // tabId -> the promise that its last watch() gave

  /**
   * Watches a tab's page, and ends the last watch there first: taken off in another order, one
   * would put back the other's window.open. Resolves to a function that ends it and gives what the page tried
   * to open and may not have got: [{ url, sure }], the sure ones first.
   */
  function watch(tabId) {
    const before = live.get(tabId);
    const mine = begin(tabId, before);
    live.set(tabId, mine);
    mine.catch(() => live.get(tabId) === mine && live.delete(tabId));
    return mine;
  }

  async function begin(tabId, before) {
    try {
      if (before) await (await before)();
    } catch (_) {} // the last one failed: nothing of it is left to end
    const key = crypto.randomUUID(); // a fixed name would let a page recognise AutoDOM
    const byDocument = new Map();
    told.set(key, { tabId, byDocument });
    const inPage = (func, args, world = "MAIN") => {
      let timer;
      const late = new Promise((resolve) => (timer = setTimeout(resolve, ANSWER_MS)));
      const run = chrome.scripting.executeScript({ target: { tabId, allFrames: true }, world, injectImmediately: true, func, args });
      return Promise.race([run, late]).catch(() => null).finally(() => clearTimeout(timer));
    };
    await Promise.all([inPage(_pageTellOpens, [key], "ISOLATED"), inPage(_pageWatchOpens, [key, LONGEST_MS])]);
    let answer = null;
    const stop = async () => {
      const frames = (await inPage(_pageStopWatchingOpens, [key])) || [];
      told.delete(key);
      for (const { result } of frames) note(byDocument, result ?? undefined);
      const tried = [...byDocument.values()].flat();
      return [...tried.filter((t) => t.sure), ...tried.filter((t) => !t.sure)];
    };
    return () => (answer ??= stop());
  }

  chrome.tabs?.onRemoved?.addListener((tabId) => live.delete(tabId));

  globalThis.AutoDOMBlockedPopups = { watch };
})();
