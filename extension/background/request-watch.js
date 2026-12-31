/**
 * AutoDOM — which requests a tab has open
 *
 * wait_for_network_idle needs to know of a request that began before it was called, and
 * a page tells only about finished ones. So the tabs AutoDOM works in are watched from the
 * moment it takes them (tab-isolation.js) or first uses them, with chrome.webRequest.
 *
 * Some connections never end. These are not waited for:
 *   - event streams (text/event-stream) and pictures that keep coming (multipart/...)
 *   - video and audio, whose requests stay open while the player is paused
 *   - WebSockets
 *   - anything open for longer than `endlessAfterMs`
 *   - long polling: a GET by script that has had no answer for longer than `unansweredAfterMs`,
 *     which is less when the caller has little time. A save, a script or a download that has
 *     begun is not taken for one.
 *
 * Not seen: what a page's service worker fetches, and what began before the watch.
 */
(function () {
  "use strict";

  const MAX_TABS = 20; // the tab unused for longest goes first, but none that is waited for
  const NOT_COUNTED = new Set(["websocket", "webtransport", "ping", "beacon", "csp_report", "speculative"]);
  const ENDLESS_TYPES = /^(text\/event-stream|multipart\/x-mixed-replace)\b/i;

  const tabs = new Map(); // tabId -> { open: Map(requestId -> request), changedAt, waiters, holds, stop }

  // Listens to a tab's requests: { event: [listener, extraInfoSpec] }. Returns what ends it.
  function listen(tabId, listeners) {
    const filter = { urls: ["<all_urls>"], tabId };
    for (const [event, [listener, ...extra]] of Object.entries(listeners)) chrome.webRequest[event].addListener(listener, filter, ...extra);
    return () => {
      for (const [event, [listener]] of Object.entries(listeners)) chrome.webRequest[event].removeListener(listener);
    };
  }

  function track(tabId) {
    if (tabId == null || !chrome.webRequest?.onResponseStarted) return;
    const known = tabs.get(tabId);
    if (known) {
      tabs.delete(tabId);
      tabs.set(tabId, known); // now the last used
      return;
    }
    if (tabs.size >= MAX_TABS) {
      const oldest = [...tabs].find(([, tab]) => !tab.holds);
      if (oldest) untrack(oldest[0]);
    }

    const open = new Map();
    const tab = { open, changedAt: 0, waiters: new Set(), holds: 0 };
    const changed = () => {
      tab.changedAt = Date.now();
      for (const wake of [...tab.waiters]) wake();
    };
    const onStart = (d) => {
      if (NOT_COUNTED.has(d.type)) return;
      open.set(d.requestId, { url: d.url, method: d.method, startedAt: Date.now(), endless: d.type === "media", mayPoll: d.type === "xmlhttprequest" && d.method === "GET" });
      if (d.type !== "media") changed();
    };
    const onResponse = (d) => {
      const request = open.get(d.requestId);
      const type = d.responseHeaders?.find((h) => h.name.toLowerCase() === "content-type")?.value;
      if (!request) return;
      request.mayPoll = false;
      if (request.endless || !ENDLESS_TYPES.test(type || "")) return;
      request.endless = true;
      changed();
    };
    const onEnd = (d) => {
      const request = open.get(d.requestId);
      if (open.delete(d.requestId) && !request.endless) changed();
    };
    const stop = listen(tabId, {
      onBeforeRequest: [onStart],
      onResponseStarted: [onResponse, ["responseHeaders"]],
      // The redirected request begins anew, with the same ID. Firefox also reports one, and then
      // nothing more, for a request that the page's service worker answers.
      onBeforeRedirect: [onEnd],
      onCompleted: [onEnd],
      onErrorOccurred: [onEnd],
    });
    tab.stop = () => {
      stop();
      changed();
    };
    tabs.set(tabId, tab);
  }

  function untrack(tabId) {
    const tab = tabs.get(tabId);
    if (!tabs.delete(tabId)) return;
    tab.open.clear();
    tab.stop();
  }

  // Keeps the tab watched, until the function it returns is called.
  function hold(tabId) {
    track(tabId);
    const tab = tabs.get(tabId);
    if (tab) tab.holds++;
    return () => {
      if (tab) tab.holds--;
    };
  }

  // { running, endless }: lists of { url, method, ms }. quietMs: since the last request that
  // counts began or ended. nextMs: until the first running one counts as endless.
  // watched: false when nothing is known of the tab.
  function look(tabId, { endlessAfterMs, unansweredAfterMs = endlessAfterMs }) {
    const tab = tabs.get(tabId);
    const now = Date.now();
    const result = { watched: Boolean(tab), running: [], endless: [], quietMs: tab ? now - tab.changedAt : 0, nextMs: Infinity };
    for (const { url, method, startedAt, endless, mayPoll } of tab?.open.values() || []) {
      const ms = now - startedAt;
      const left = endless ? 0 : (mayPoll ? Math.min(unansweredAfterMs, endlessAfterMs) : endlessAfterMs) - ms;
      result[left > 0 ? "running" : "endless"].push({ url, method, ms });
      if (left > 0) result.nextMs = Math.min(result.nextMs, left);
    }
    return result;
  }

  // Resolves when a request of the tab begins or ends, at the latest after `ms`.
  function change(tabId, ms) {
    const tab = tabs.get(tabId);
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        tab?.waiters.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      tab?.waiters.add(wake);
    });
  }

  chrome.tabs.onRemoved.addListener(untrack);

  globalThis.AutoDOMRequests = { listen, track, untrack, hold, look, change };
})();
