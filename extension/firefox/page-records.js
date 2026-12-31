/**
 * AutoDOM — what a page itself knows of its requests, for net-domain.js
 *
 * Firefox does not tell an add-on how a service worker answered, or that the page was
 * refused an answer of another site. The page's own records (Resource Timing) show both;
 * records-hook.js keeps them. They have no request IDs, so one is matched by address and start.
 *
 * Measured in Firefox 162: a record begins 1 to 31 ms before the add-on hears of the
 * request. Requests that failed or were cancelled have one too: with status 0, or with the
 * answer's when that had begun to arrive. Preflights have none.
 *
 *   AutoDOMFirefoxRecords = {
 *     began(tabId, details)            each request, as webRequest tells of it
 *     mark(tabId, details, what)       what is known of it by now: "preflight", "failed",
 *                                      "ended", or "worker": a service worker was asked, and
 *                                      nobody tells of its end. null: it is running
 *     find(tabId, details, { ms, isPage, documentId, asPage }) -> Promise
 *         { status, mimeType, bytes, ms }; null: none within `ms`, or not certain which;
 *         undefined: the page cannot be asked. isPage: the record of the page itself.
 *         asPage: with the status the page sees, 0 for an answer it was refused
 *     forget(tabId)
 *   }
 */
(function () {
  "use strict";

  const EARLY_MS = 100; // how long before the request its record can begin
  const LATE_MS = 5; // for clocks that count in whole milliseconds
  const SPAN_MS = 2 * EARLY_MS;
  const MAX_ASKED = 500;
  // An observer in a hidden tab can stay silent, so the records are also read again, at
  // growing intervals.
  const FIRST_LOOK_MS = 100;
  const LAST_LOOK_MS = 2000;

  const tabs = new Map(); // tabId -> { asked: details of the last requests, wake: Set of functions }
  const marks = new WeakMap(); // details -> see mark()

  function began(tabId, details) {
    if (!tabs.has(tabId)) tabs.set(tabId, { asked: [], wake: new Set() });
    const { asked } = tabs.get(tabId);
    asked.push(details);
    if (asked.length > MAX_ASKED) asked.shift();
  }

  function mark(tabId, details, what) {
    if (what) marks.set(details, what);
    else marks.delete(details);
    if (what === "failed") for (const wake of tabs.get(tabId)?.wake ?? []) wake();
  }

  // ─── In the page ────────────────────────────────────────────

  // The list's clock stands still while the computer sleeps; the request's does not.
  function _pageClock() {
    return Date.now() - performance.timeOrigin - performance.now();
  }

  // Records of requests to `url` that began near `at`; with `ms`, once there are more than
  // `seen` of them. pageStatus: what the page sees; undefined: not known.
  function _pageRecords(url, at, span, seen, isPage, ms) {
    const told = (e, pageStatus) => ({ at: performance.timeOrigin + e.startTime, status: e.responseStatus, pageStatus, mimeType: e.contentType || "", bytes: e.decodedBodySize, ms: e.duration });
    if (isPage) {
      const [own] = performance.getEntriesByType("navigation");
      return own?.responseEnd > 0 ? [told(own)] : []; // not all of it is known before
    }
    const hook = window.__autodomHooks?.records; // not there yet, perhaps
    const fits = (e) => e.name === url && Math.abs(performance.timeOrigin + e.startTime - at) <= span;
    const list = () => (hook?.all() ?? []).filter(fits).map((e) => told(e, hook.statusForPage(e)));
    const listed = list();
    if (listed.length > seen || !ms) return listed;
    return new Promise((resolve) => {
      const look = () => list().length > seen && end();
      const end = () => {
        clearTimeout(timer);
        hook?.heard.delete(look);
        resolve(list());
      };
      const timer = setTimeout(end, ms); // only tidies up: the page may have timers of its own
      hook?.heard.add(look);
    });
  }

  // ─── Whose record it is ─────────────────────────────────────

  const fits = ({ at }, { timeStamp }) => at >= timeStamp - EARLY_MS && at <= timeStamp + LATE_MS;
  const agree = (records) => records.length > 0 && records.every(({ status }) => status === records[0].status);
  const closest = (records, { timeStamp }) =>
    records.reduce((best, record) => (Math.abs(record.at - timeStamp) < Math.abs(best.at - timeStamp) ? record : best));

  // The record of `mine`, one of the requests, or null when that is not certain (yet). The
  // requests are in the order in which they were told of.
  function match(records, requests, mine) {
    // One that only a single request can have made is that request's.
    for (;;) {
      const ownerOf = (record) => {
        const makers = requests.filter((request) => fits(record, request));
        return makers.length === 1 ? makers[0] : null;
      };
      const owner = records.map(ownerOf).find(Boolean);
      if (!owner) break;
      const own = records.filter((record) => ownerOf(record) === owner);
      if (owner === mine) return agree(own) ? closest(own, mine) : null;
      records = records.filter((record) => !own.includes(record));
      requests = requests.filter((request) => request !== owner);
    }
    // Of the rest it is enough that all have the same status. One that failed has 0.
    const mineToo = records.filter((record) => fits(record, mine));
    const answered = mineToo.filter(({ status }) => status !== 0);
    const hasFailed = (request) => marks.get(request) === "failed";
    // One that was cancelled while its answer came has the answer's status.
    const canBeOfFailed = answered.some((record) => requests.some((request) => hasFailed(request) && fits(record, request)));
    const notFailed = requests.filter((request) => !hasFailed(request));
    if (agree(answered) && !canBeOfFailed && answered.length >= notFailed.length) return closest(answered, mine);
    if (agree(mineToo) && mineToo.length >= requests.length) return closest(mineToo, mine);
    // Or all are there: they are told of in the order in which the page began them. Only
    // records of the same millisecond have no order.
    if (records.length !== requests.length) return null;
    records = records.toSorted((a, b) => a.at - b.at);
    const place = requests.indexOf(mine);
    const isAlone = records.filter(({ at }) => Math.abs(at - records[place].at) < 0.5).length === 1;
    return isAlone && fits(records[place], mine) ? records[place] : null;
  }

  async function find(tabId, details, { ms, isPage = false, documentId = details.documentId, asPage = false }) {
    const { url, timeStamp, frameId } = details;
    const startedAt = Date.now();
    const tab = tabs.get(tabId);
    // Not the frame, if possible: it may show another page by now.
    const target = { tabId, ...(documentId ? { documentIds: [documentId] } : { frameIds: [frameId] }) };
    const run = (func, args) =>
      chrome.scripting.executeScript({ target, func, args, injectImmediately: true }).then(([frame]) => frame?.result, () => undefined);
    // Counted here: a page can stop its own timers.
    const isOver = Symbol();
    let timer;
    const limit = new Promise((resolve) => (timer = setTimeout(resolve, ms, isOver)));
    let wake;
    try {
      const behind = await Promise.race([run(_pageClock, []), limit]);
      if (behind === isOver) return null;
      if (typeof behind !== "number") return undefined;
      let listed = [];
      const page = { url: url.split("#")[0], at: timeStamp - behind };
      let watching = null;
      for (let pause = FIRST_LOOK_MS; ; pause = Math.min(2 * pause, LAST_LOOK_MS)) {
        const look = (wait) => run(_pageRecords, [page.url, page.at, SPAN_MS, listed.length, isPage, wait]);
        watching ??= look(ms).finally(() => (watching = null));
        const again = new Promise((resolve) => setTimeout(resolve, pause)).then(() => look(0));
        const woken = new Promise((resolve) => (wake = () => resolve(null)));
        tab?.wake.add(wake);
        const answer = await Promise.race([watching, again, limit, woken]);
        tab?.wake.delete(wake);
        if (answer === isOver) return null;
        if (answer === undefined) return undefined;
        if (answer) {
          if (!Array.isArray(answer)) return undefined;
          listed = asPage ? answer.map((record) => ({ ...record, status: record.pageStatus })) : answer;
          if (listed.some(({ status }) => status === undefined)) return undefined;
        }
        if (isPage) return listed[0] ?? null;
        // One that runs has no record. Its end can be told a little later than its record.
        const canHaveRecord = (other) => marks.get(other) !== "preflight" && (marks.has(other) || Date.now() - startedAt < FIRST_LOOK_MS);
        const records = listed.map((record) => ({ ...record, at: record.at + behind }));
        // As it is now: another request may have begun meanwhile.
        const isNear = (other) => other.url === url && other.documentId === details.documentId && Math.abs(other.timeStamp - timeStamp) <= SPAN_MS;
        const requests = (tab?.asked ?? []).filter((other) => other === details || (isNear(other) && canHaveRecord(other)));
        const found = match(records, requests.includes(details) ? requests : [details, ...requests], details);
        if (found) return found;
      }
    } finally {
      clearTimeout(timer);
      tab?.wake.delete(wake);
    }
  }

  globalThis.AutoDOMFirefoxRecords = { began, mark, find, forget: (tabId) => void tabs.delete(tabId) };
})();
