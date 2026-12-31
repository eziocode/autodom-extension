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
 * The same script in the extension's own world listens for the user's input, when asked to
 * (user-input.js says what for). That goes on for a moment after the action.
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

  function _pageWatchOpens(key, longestMs, input) {
    const open = window.open;
    const native = typeof open === "function" && open.name === "open" && /^function open\(\) \{\s*\[native code\]\s*\}$/.test(Function.prototype.toString.call(open));
    const doc = Math.random().toString(36).slice(2);
    const tried = [];
    const asked = []; // { e, url }: whether the page prevented it is known only later
    const all = () => [...tried, ...asked.filter(({ e }) => !e.defaultPrevented).map(({ url }) => ({ url, sure: false }))].slice(0, 100); // MOST_TRIES
    const tell = (more) => window.dispatchEvent(new CustomEvent(key, { detail: JSON.stringify({ doc, tried: all(), ...more }) }));
    const absolute = (url) => new URL(url, document.baseURI).href;
    const watched = native && new Proxy(open, {
      apply(target, self, args) {
        // When the page was in use; a window that opens uses that up.
        const activeAt = input && navigator.userActivation?.isActive ? Date.now() : 0;
        const opened = Reflect.apply(target, self, args);
        try {
          if (activeAt) tell({ activeAt });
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

  // In the extension's own world, which the page does not see and which can talk to the worker.
  // key: of the watch whose words it passes on, or null. inputMs: how long to listen for input
  // at most, 0 for not at all.
  function _pageTellOpens(key, inputMs) {
    const say = (message) => {
      try {
        chrome.runtime.sendMessage(message).catch(() => {});
      } catch (_) {} // the extension was reloaded
    };
    if (key) {
      addEventListener(key, function tell(e) {
        if (e.detail) {
          try {
            const { activeAt } = JSON.parse(e.detail);
            if (activeAt > 0) globalThis.__autodomInput?.saw({ at: activeAt, kind: "active" });
          } catch (_) {} // not from us
          return say({ type: "AUTODOM_BLOCKED_OPENS", key, told: String(e.detail) });
        }
        removeEventListener(key, tell);
        globalThis.__autodomInput?.end();
      });
    }
    if (!inputMs) return;
    if (globalThis.__autodomInput) return void globalThis.__autodomInput.goOn(inputMs);
    const TYPES = ["pointerdown", "pointerup", "click", "keydown"];
    const since = Date.now();
    const inputs = []; // the last ones: when, of what kind, and where, but not what was typed
    let until = since + inputMs;
    let timer;
    const saw = (what) => {
      const input = { id: Math.random(), ...what };
      inputs.push(input);
      if (inputs.length > 100) inputs.shift();
      say({ type: "AUTODOM_PAGE_INPUT", ...input });
    };
    const tellInput = (e) => {
      if (!e.isTrusted) return;
      const place = e.type !== "keydown" && window.top === window ? { x: e.clientX, y: e.clientY } : {};
      saw({ at: Date.now(), kind: e.type, ...place });
    };
    const stop = () => {
      for (const type of TYPES) removeEventListener(type, tellInput, true);
      delete globalThis.__autodomInput;
    };
    const wait = () => {
      clearTimeout(timer);
      const left = until - Date.now();
      if (left > 0) timer = setTimeout(wait, left);
      else stop();
    };
    globalThis.__autodomInput = {
      saw,
      list: () => ({ began: performance.timeOrigin, since, inputs }),
      goOn(ms) {
        until = Math.max(until, Date.now() + ms);
        wait();
      },
      // Longer than the worker counts on it: USER_CLICK_MS from when it sent this (user-input.js).
      end() {
        until = Date.now() + 5500;
        wait();
      },
    };
    for (const type of TYPES) addEventListener(type, tellInput, { capture: true, passive: true });
    if (navigator.userActivation?.isActive) saw({ at: since, kind: "before" });
    wait();
  }

  // null: nobody listens in this document.
  function _pageLastInputs() {
    return globalThis.__autodomInput?.list() ?? null;
  }

  function _pageEndInput() {
    globalThis.__autodomInput?.end();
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
    if (message?.type === AutoDOMSenders.INPUT && isFromPage(sender)) AutoDOMUserInput.seen(sender.tab.id, message);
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
   * to open and may not have got: [{ url, sure }], the sure ones first. input: also listen for
   * the user's input.
   */
  function watch(tabId, { input = false } = {}) {
    const before = live.get(tabId);
    const mine = begin(tabId, before, input);
    live.set(tabId, mine);
    mine.catch(() => live.get(tabId) === mine && live.delete(tabId));
    return mine;
  }

  // In every frame. null when they do not all answer in time.
  function inPage(tabId, func, args, world = "MAIN") {
    let timer;
    const late = new Promise((resolve) => (timer = setTimeout(resolve, ANSWER_MS, null)));
    const run = chrome.scripting.executeScript({ target: { tabId, allFrames: true }, world, injectImmediately: true, func, args });
    return Promise.race([run, late]).catch(() => null).finally(() => clearTimeout(timer));
  }

  // key: of a watch for blocked windows that goes on beside it, or null.
  async function listen(tabId, key, input) {
    const askedAt = Date.now();
    await inPage(tabId, _pageTellOpens, [key, input ? LONGEST_MS : 0], "ISOLATED");
    if (input) AutoDOMUserInput.begun(tabId, askedAt, LONGEST_MS);
  }

  const joiners = new Set(); // tabs where a document came while they were watched
  function endInput(tabId, inEveryFrame, toldAt = Date.now()) {
    AutoDOMUserInput.ended(tabId, toldAt);
    if (joiners.delete(tabId) || inEveryFrame) void inPage(tabId, _pageEndInput, [], "ISOLATED");
  }

  /** What each document saw, { frameId, result: { began, since, inputs } or null }; null when they do not all answer. */
  const lastInputs = (tabId) => inPage(tabId, _pageLastInputs, [], "ISOLATED");

  /** Only listens for the user's input. Resolves to how to end that. */
  async function watchInput(tabId) {
    await listen(tabId, null, true);
    return () => endInput(tabId, true);
  }

  // The user can click in a document that came since the watch began, too.
  chrome.webNavigation?.onCommitted?.addListener(({ tabId, frameId }) => {
    const ms = Math.min(AutoDOMUserInput.left(tabId), LONGEST_MS);
    if (!ms) return;
    joiners.add(tabId);
    chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, world: "ISOLATED", injectImmediately: true, func: _pageTellOpens, args: [null, ms] })
      .catch(() => {}); // it says that nobody listens there
  });

  async function begin(tabId, before, input) {
    try {
      if (before) await (await before)();
    } catch (_) {} // the last one failed: nothing of it is left to end
    const key = crypto.randomUUID(); // a fixed name would let a page recognise AutoDOM
    const byDocument = new Map();
    told.set(key, { tabId, byDocument });
    await Promise.all([listen(tabId, key, input), inPage(tabId, _pageWatchOpens, [key, LONGEST_MS, input])]);
    let answer = null;
    const stop = async () => {
      const toldAt = Date.now();
      const frames = (await inPage(tabId, _pageStopWatchingOpens, [key])) || [];
      if (input) endInput(tabId, false, toldAt);
      told.delete(key);
      for (const { result } of frames) note(byDocument, result ?? undefined);
      const tried = [...byDocument.values()].flat();
      return [...tried.filter((t) => t.sure), ...tried.filter((t) => !t.sure)];
    };
    return () => (answer ??= stop());
  }

  chrome.tabs?.onRemoved?.addListener((tabId) => {
    live.delete(tabId);
    joiners.delete(tabId);
  });

  globalThis.AutoDOMBlockedPopups = { watch, watchInput, lastInputs };
})();
