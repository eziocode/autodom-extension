/**
 * AutoDOM — requests paused for network_rules, in Firefox (cdp-shim.js)
 *
 * A request that a rule could match waits in chrome.webRequest until the worker has
 * answered Fetch.requestPaused. Block, delay and modify work on every request. A mocked
 * answer can be given only to the page's own fetch and XMLHttpRequest calls, which
 * mock-hook.js stops before there is a request; any other mocked request is cancelled,
 * so it does not reach the server, and the rule says so.
 *
 *   AutoDOMFirefoxFetch = {
 *     setRules(tabId, rules) -> { error } | { note } | null      see networkRules in browser-adapter.js
 *     whyNotType(resourceType) -> string | null       why requests cannot be told apart by it
 *   }
 */
(function () {
  "use strict";

  const { registerDomain, emit, isAttached, onDetach } = AutoDOMFirefoxCdp;

  const ONLY_CALLS = "add-ons can answer only the fetch and asynchronous XMLHttpRequest calls of a page, and this request was cancelled";
  const NOT_MOCKED = "not mocked: Firefox add-ons can answer only the fetch and asynchronous XMLHttpRequest calls of a page";
  const MOCK_NOTE =
    "In Firefox a mock answers only the page's own fetch and asynchronous XMLHttpRequest calls. Any other request it matches is cancelled, and the rule then shows notDelivered.";
  const REDIRECTS = [301, 302, 303, 307, 308];
  const STATUS_TEXT = {
    200: "OK", 201: "Created", 202: "Accepted", 204: "No Content", 206: "Partial Content", 304: "Not Modified", 400: "Bad Request", 401: "Unauthorized", 402: "Payment Required",
    403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 406: "Not Acceptable", 408: "Request Timeout", 409: "Conflict", 410: "Gone",
    412: "Precondition Failed", 413: "Payload Too Large", 415: "Unsupported Media Type", 418: "I'm a teapot", 422: "Unprocessable Content",
    423: "Locked", 425: "Too Early", 429: "Too Many Requests", 431: "Request Header Fields Too Large", 451: "Unavailable For Legal Reasons",
    500: "Internal Server Error", 501: "Not Implemented", 502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout",
  };

  const tabs = new Map(); // tabId -> { patterns, stop }
  const mocks = new Map(); // tabId -> the urlPatterns of its mock rules
  const paused = new Map(); // requestId -> { tabId, networkId, request, settle }; `request` only for a call of the page
  let last = 0;

  const notPossible = (what, reason) => AutoDOMBrowser.notPossible(`network_rules ${what}`, reason);

  // A protocol pattern ("*" and "?") as the text of a RegExp. A /regex/ rule is matched by
  // the worker, so here it is every address.
  const globOf = (urlPattern) => `^${[...urlPattern].map((c) => (c === "*" ? ".*" : c === "?" ? "." : c.replace(/[.+^${}()|[\]\\]/g, "\\$&"))).join("")}$`;
  const ruleGlob = (urlPattern) => (/^\/.+\/[a-z]*$/.test(urlPattern) ? ".*" : globOf(urlPattern.includes("*") ? urlPattern : `*${urlPattern}*`));

  // ─── What cannot be done ────────────────────────────────────

  const whyNotType = (type) => (type === "XHR" || type === "Fetch" ? "add-ons cannot tell fetch from XMLHttpRequest; both have the type XHR" : null);

  function whyNotRule({ do: what, resourceType, status, headers }) {
    if (resourceType && whyNotType(resourceType)) return [`resourceType ${resourceType}`, whyNotType(resourceType)];
    if (what !== "mock") return null;
    if (resourceType) return [`mock of ${resourceType}`, "add-ons can answer only the fetch and XMLHttpRequest calls of a page"];
    if (!Number.isInteger(status) || status < 200 || status > 599) return [`mock with status ${status}`, "a page can make answers only with 200 to 599"];
    if (REDIRECTS.includes(status)) return [`mock with status ${status}`, "the answer is made in the page, where nothing follows a redirect; mock the address it leads to"];
    if (Object.keys(headers).some((name) => /^set-cookie2?$/i.test(name))) return ["mock with Set-Cookie", "the answer is made in the page, which cannot set cookies this way"];
    return null;
  }

  function setRules(tabId, rules) {
    for (const rule of rules) {
      const why = whyNotRule(rule);
      if (why) return notPossible(...why);
    }
    const patterns = rules.filter((rule) => rule.do === "mock").map((rule) => ruleGlob(rule.urlPattern));
    if (patterns.length) mocks.set(tabId, patterns);
    else mocks.delete(tabId);
    return patterns.length ? { note: MOCK_NOTE } : null;
  }

  // ─── Pausing ────────────────────────────────────────────────

  // Resolves with what `settle` is given. null: go on.
  function pause(tabId, networkId, params, request = null) {
    const requestId = `paused-${++last}`;
    return new Promise((resolve) => {
      const settle = (value) => {
        if (paused.delete(requestId)) resolve(value);
      };
      paused.set(requestId, { tabId, networkId, type: params.resourceType, request, settle });
      emit(tabId, "Fetch.requestPaused", { requestId, networkId, ...params });
    });
  }

  function onRequest(tabId, d) {
    const { patterns } = tabs.get(tabId) ?? {};
    if (!patterns?.some((pattern) => pattern.test(d.url)) || AutoDOMFirefoxNet.isOwnRequest(d.url)) return;
    if (d.type === "websocket" || d.type === "webtransport") return; // as in Chromium
    const headers = {};
    for (const { name, value = "" } of d.requestHeaders) headers[name] = name in headers ? `${headers[name]}, ${value}` : value;
    const params = { frameId: String(d.frameId), resourceType: AutoDOMFirefoxNet.typeOf(d), request: { url: d.url, method: d.method, headers } };
    return pause(tabId, d.requestId, params);
  }

  // A call that mock-page.js holds. Any rule but a mock is for the request it then makes.
  // Taken only from a script of ours in a web page (background/senders.js, which loads after this file).
  const isFromPage = (sender) => AutoDOMSenders.senderKind(sender, { extensionId: chrome.runtime.id, root: chrome.runtime.getURL("") }) === "page";
  chrome.runtime.onMessage.addListener((message, sender) => {
    if (message?.type !== AutoDOMSenders.HOOKS.mock || !isFromPage(sender)) return;
    if (!mocks.has(sender.tab.id)) return Promise.resolve(false); // from before a restart
    return askRules(sender, message.request);
  });

  async function askRules({ tab, origin, frameId }, { kind, url, method, headers, body, hasBody }) {
    const request = { kind, url, method, body, hasBody, frameId, headers: headers.map(([name, value]) => ({ name, value })) };
    if (new URL(url).origin !== origin) request.headers.push({ name: "Origin", value: origin });
    const params = { frameId: String(frameId), resourceType: kind, onlyMock: true, request: { url, method, headers: Object.fromEntries(request.headers.map((h) => [h.name, h.value])) } };
    return pause(tab.id, `mock-${last + 1}`, params, request);
  }

  // ─── The protocol ───────────────────────────────────────────

  function take(tabId, requestId) {
    const entry = paused.get(requestId);
    if (entry?.tabId !== tabId) throw new Error("Invalid InterceptionId.");
    return entry;
  }

  // Of two listeners that change a header Firefox takes the last one's. That is the rule's, as in
  // Chromium, so emulation-domain.js calls this once it listens too.
  function listenLast(tabId) {
    const tab = tabs.get(tabId);
    if (!tab) return;
    tab.stop?.();
    tab.stop = AutoDOMRequests.listen(tabId, { onBeforeSendHeaders: [(d) => onRequest(tabId, d), ["blocking", "requestHeaders"]] });
  }

  async function enable(tabId, { patterns }) {
    // First, because it can fail; what was there before then stays.
    const wanted = mocks.get(tabId);
    if (wanted) {
      await AutoDOMFirefoxHooks.install(tabId, "mock", wanted).catch((err) => {
        throw new Error(`A mock needs a script in the page, and this page takes no scripts (${err.message}). Nothing was applied.`);
      });
    } else await AutoDOMFirefoxHooks.remove(tabId, "mock");
    if (!isAttached(tabId)) {
      await disable(tabId);
      throw new Error("The session of the tab ended meanwhile.");
    }
    const tab = tabs.get(tabId) ?? {};
    tab.patterns = patterns.map(({ urlPattern }) => new RegExp(globOf(urlPattern)));
    tabs.set(tabId, tab);
    if (!tab.stop) listenLast(tabId);
  }

  async function disable(tabId) {
    const tab = tabs.get(tabId);
    mocks.delete(tabId);
    // First, so that the tab can go on and be left also when its page is stuck.
    if (tabs.delete(tabId)) tab.stop();
    for (const entry of [...paused.values()]) if (entry.tabId === tabId) entry.settle(null);
    await AutoDOMFirefoxHooks.remove(tabId, "mock");
  }

  registerDomain("Fetch", {
    enable,
    disable,

    async continueRequest(tabId, { requestId, headers }) {
      take(tabId, requestId).settle(headers ? { requestHeaders: headers } : null);
    },

    async failRequest(tabId, { requestId }) {
      const { networkId, settle } = take(tabId, requestId);
      AutoDOMFirefoxNet.blocked(tabId, networkId, "inspector"); // Chromium's word for it
      settle({ cancel: true });
    },

    // notDelivered: the page did not get the answer, and why.
    async fulfillRequest(tabId, { requestId, responseCode, responseHeaders, body }) {
      const { networkId, type, request, settle } = take(tabId, requestId);
      if (!request) {
        AutoDOMFirefoxNet.blocked(tabId, networkId, NOT_MOCKED);
        settle({ cancel: true });
        return { notDelivered: notPossible(`mock of ${type}`, ONLY_CALLS).error };
      }
      const answer = { status: responseCode, statusText: STATUS_TEXT[responseCode] || "", headers: responseHeaders.map(({ name, value }) => [name, value]), body };
      settle(answer);
      AutoDOMFirefoxNet.mocked(tabId, networkId, request, answer);
    },
  });

  onDetach.addListener(({ tabId }) => disable(tabId));

  globalThis.AutoDOMFirefoxFetch = { setRules, whyNotType, listenLast };
})();
