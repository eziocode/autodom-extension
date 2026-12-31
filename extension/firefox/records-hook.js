/**
 * AutoDOM — keeps a page's records of its requests, in Firefox (Resource Timing)
 *
 * The browser's own list stops at 250 per page and drops what comes later; only an observer
 * that is already there hears of it. So this one listens from the start of a capture, for
 * page-records.js. It runs in the add-on's own world: the page sees nothing of it.
 *
 * An answer of another site that the page may not read has its real status here, and 0 for
 * the page. What the page sees is read with the page's own getter, taken before the page's
 * first script. In a page that was open already it can have been replaced; then its text is
 * not the browser's, and the page's view is unknown.
 *
 * After a restart of the background page it leaves with console-hook.js, which hears of that at
 * the page's next word to the console. On a page that says nothing there it stays until the page
 * goes: it keeps no more than MAX_KEPT records, sends nothing, and the page cannot see it.
 */
(function () {
  "use strict";

  const hooks = (window.__autodomHooks ??= {}); // on the add-on's view of the window
  if (hooks.records) return;

  const MAX_KEPT = 2000; // as many as net-domain.js has requests open
  const kept = new Set(); // an observer that starts again is told of the same objects
  const heard = new Set(); // functions to call when there are more
  let observer = null;

  const getterOf = (view) => Object.getOwnPropertyDescriptor(view.PerformanceResourceTiming.prototype, "responseStatus").get;
  const textOf = (fn) => Function.prototype.toString.call(fn);
  let pageGetter = null;
  try {
    const getter = getterOf(window.wrappedJSObject);
    if (textOf(getter) === textOf(getterOf(window))) pageGetter = getter;
  } catch (_) {} // the page has removed it

  function keep(records) {
    for (const record of records) kept.add(record);
    for (const record of kept) {
      if (kept.size <= MAX_KEPT) break;
      kept.delete(record);
    }
  }

  function disconnect() {
    keep(observer?.takeRecords() ?? []);
    observer?.disconnect();
    observer = null;
  }

  hooks.records = {
    start() {
      if (observer) return;
      observer = new PerformanceObserver((list) => {
        keep(list.getEntries());
        for (const tell of [...heard]) tell();
      });
      observer.observe({ type: "resource", buffered: true });
      // The browser may keep the page for the way back, where nothing reaches it to stop this.
      addEventListener("pagehide", disconnect, true);
    },
    stop() {
      disconnect();
      kept.clear();
      removeEventListener("pagehide", disconnect, true);
    },
    heard,
    // Also those that a hidden tab has not told its observers of yet.
    all() {
      keep(observer?.takeRecords() ?? []);
      return [...kept];
    },
    // undefined: not known.
    statusForPage: (record) => (pageGetter ? Reflect.apply(pageGetter, record.wrappedJSObject, []) : undefined),
  };
})();
