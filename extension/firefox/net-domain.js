/**
 * AutoDOM — a tab's requests as protocol events, for Firefox (cdp-shim.js)
 *
 * debug-capture.js and har-recorder.js read Network.* and Page.* events; here they are
 * made from chrome.webRequest and webNavigation. Bodies are copied while they pass
 * (filterResponseData), and only for a recording: each piece goes to the page first.
 *
 * What Firefox does not tell: the time for DNS, connecting and TLS; what caused a request;
 * whether it was fetch or XMLHttpRequest (both are "XHR"); the parts of a multipart form.
 *
 *   AutoDOMFirefoxNet = {
 *     isOwnRequest(url)                 one that AutoDOM makes itself (dialogs.js)
 *     isStartingHar(tabId)              har-recorder.js is in its start(), where it sends
 *                                       Page.enable for the page's load events only
 *     typeOf(details)                   the protocol's resource type
 *     blocked(requestId)                a rule is about to cancel it
 *     mocked(tabId, id, request, answer)   a call answered in the page, without a request
 *   }
 */
(function () {
  "use strict";

  const { registerDomain, emit, onDetach } = AutoDOMFirefoxCdp;

  const MAX_REQUESTS = 2000; // open ones per tab
  // The largest body har-recorder.js can keep, and some more, so that it sees the cut.
  const MAX_BODY_BYTES = 1024 * 1024 + 16;
  const MAX_BODIES_BYTES = 64 * 1024 * 1024; // of all tabs
  const BODY_KEPT_MS = 10000; // har-recorder.js asks at once
  const BODY_WAIT_MS = 5000; // its end can come after that of the request
  const TEXT_MIME = /^text\/|json|xml|javascript|ecmascript|graphql|x-www-form-urlencoded/i; // no other body is asked for

  const TYPES = {
    main_frame: "Document", sub_frame: "Document", stylesheet: "Stylesheet", script: "Script", image: "Image", imageset: "Image",
    font: "Font", media: "Media", xmlhttprequest: "XHR", ping: "Ping", beacon: "Ping", csp_report: "CSPViolationReport", web_manifest: "Manifest",
  };
  // The protocol tells of sockets in other events, and nobody listens to them.
  const NOT_TOLD = new Set(["websocket", "webtransport", "speculative"]);
  const ERRORS = {
    NS_BINDING_ABORTED: "net::ERR_ABORTED",
    NS_ERROR_ABORT: "net::ERR_ABORTED",
    NS_ERROR_CONNECTION_REFUSED: "net::ERR_CONNECTION_REFUSED",
    NS_ERROR_NET_INTERRUPT: "net::ERR_CONNECTION_CLOSED",
    NS_ERROR_NET_RESET: "net::ERR_CONNECTION_RESET",
    NS_ERROR_NET_TIMEOUT: "net::ERR_TIMED_OUT",
    NS_ERROR_OFFLINE: "net::ERR_INTERNET_DISCONNECTED",
    NS_ERROR_PROXY_CONNECTION_REFUSED: "net::ERR_PROXY_CONNECTION_FAILED",
    NS_ERROR_REDIRECT_LOOP: "net::ERR_TOO_MANY_REDIRECTS",
    NS_ERROR_UNKNOWN_HOST: "net::ERR_NAME_NOT_RESOLVED",
  };
  const ABORTED = new Set(["NS_BINDING_ABORTED", "NS_ERROR_ABORT"]);

  // tabId -> { open: Map(requestId -> request), maxPost, startingHar, loaderId, stop }
  const tabs = new Map();
  const bodies = new Map(); // requestId -> { tabId, chunks, bytes, seen, charset, done, finish, drop }
  let bodiesBytes = 0;
  const byRule = new Set(); // requestIds

  const isOwnRequest = (url) => url.includes("/__autodom_dialog__?");
  const headerOf = (headers, name) => headers?.find((h) => h.name.toLowerCase() === name)?.value;
  const typeOf = ({ type, requestHeaders }) =>
    type === "xmlhttprequest" && headerOf(requestHeaders, "accept") === "text/event-stream" ? "EventSource" : TYPES[type] || "Other";
  const seconds = (ms) => ms / 1000;

  // The protocol joins headers of one name with a line break.
  function toObject(headers) {
    const out = {};
    for (const { name, value = "" } of headers || []) out[name] = name in out ? `${out[name]}\n${value}` : value;
    return out;
  }

  // ─── What a request sends ───────────────────────────────────

  // { postData } or, when it is too large or no text, { hasPostData: true }.
  function postOf({ requestBody }, headers, max) {
    if (!requestBody) return {};
    const unread = { hasPostData: true };
    const { raw, formData } = requestBody;
    let text;
    if (formData) {
      // Of a multipart form Firefox gives only names and values.
      if (!/x-www-form-urlencoded/i.test(headerOf(headers, "content-type") || "")) return unread;
      text = String(new URLSearchParams(Object.entries(formData).flatMap(([name, values]) => values.map((value) => [name, value]))));
    } else {
      if (!raw?.length || raw.some((part) => !part.bytes)) return unread;
      if (raw.reduce((sum, { bytes }) => sum + bytes.byteLength, 0) > max) return unread;
      try {
        const decoder = new TextDecoder("utf-8", { fatal: true });
        text = raw.map(({ bytes }) => decoder.decode(bytes, { stream: true })).join("") + decoder.decode();
      } catch (_) {
        return unread;
      }
    }
    return text.length > max ? unread : { postData: text, hasPostData: true };
  }

  // Told once its headers are known: without its content type a recording would keep
  // passwords in the body.
  function tellStart(tabId, tab, request) {
    if (request.told) return;
    request.told = true;
    const { details: d, headers } = request;
    const post = headers ? postOf(d, headers, tab.maxPost) : d.requestBody ? { hasPostData: true } : {};
    emit(tabId, "Network.requestWillBeSent", {
      requestId: d.requestId,
      loaderId: d.type === "main_frame" ? d.requestId : tab.loaderId,
      frameId: String(d.frameId),
      documentURL: d.documentUrl || d.url,
      type: request.type,
      timestamp: seconds(d.timeStamp),
      wallTime: seconds(d.timeStamp),
      initiator: { type: "other" },
      request: { url: d.url, method: d.method, headers: toObject(headers), ...post },
      ...(request.redirectResponse && { redirectResponse: request.redirectResponse }),
    });
  }

  // ─── What comes back ────────────────────────────────────────

  function responseOf(request, d) {
    const [, protocol = "", statusText = ""] = /^(\S+) \d+ ?(.*)$/.exec(d.statusLine || "") || [];
    const start = request.details.timeStamp;
    const sent = Math.max(0, (request.sentAt ?? start) - start);
    return {
      url: d.url,
      status: d.statusCode,
      statusText,
      protocol: { "HTTP/2": "h2", "HTTP/2.0": "h2", "HTTP/3": "h3", "HTTP/3.0": "h3" }[protocol] || protocol.toLowerCase(),
      headers: toObject(d.responseHeaders),
      mimeType: (headerOf(d.responseHeaders, "content-type") || "").split(";")[0].trim(),
      ...(d.fromCache && { fromDiskCache: true }),
      ...(d.ip && { remoteIPAddress: d.ip }),
      timing: {
        requestTime: seconds(start), dnsStart: -1, dnsEnd: -1, connectStart: -1, connectEnd: -1, sslStart: -1, sslEnd: -1,
        sendStart: sent, sendEnd: sent, receiveHeadersEnd: Math.max(sent, d.timeStamp - start),
      },
    };
  }

  // Firefox reports success although the page gets an error. Only the two common reasons;
  // whether the page sent its cookies is not known here.
  function corsError(request, d) {
    const sent = (name) => headerOf(request.headers, name);
    if (sent("sec-fetch-mode") !== "cors" || !sent("origin") || new URL(d.url).origin === sent("origin")) return null;
    const allowed = headerOf(d.responseHeaders, "access-control-allow-origin");
    if (!allowed) return "MissingAllowOriginHeader";
    return allowed === "*" || allowed === sent("origin") ? null : "AllowOriginMismatch";
  }

  const logFailure = (tabId, url, reason) =>
    emit(tabId, "Log.entryAdded", { entry: { source: "network", level: "error", text: `Failed to load resource: ${reason}`, timestamp: Date.now(), url } });

  function fail(tabId, { type, details }, { timeStamp }, error) {
    emit(tabId, "Network.loadingFailed", { requestId: details.requestId, timestamp: seconds(timeStamp), type, ...error });
    if (!error.canceled) logFailure(tabId, details.url, error.errorText);
  }

  // A service worker of the page answers it, and Firefox says no more about it. The page's
  // own list of finished requests does.
  function _pageAnswerFromWorker(url, since) {
    const entry = performance.getEntriesByName(url, "resource").findLast((e) => performance.timeOrigin + e.startTime >= since - 50);
    return entry && { status: entry.responseStatus, mimeType: entry.contentType || "", bytes: entry.decodedBodySize, ms: entry.duration };
  }
  async function fromWorker(tabId, tab, request) {
    const { requestId, url, frameId, timeStamp } = request.details;
    for (const pause of [50, 100, 200, 500, 1000, 2000, 4000]) {
      await new Promise((resolve) => setTimeout(resolve, pause));
      if (tabs.get(tabId) !== tab || tab.open.get(requestId) !== request) return;
      const [frame] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, func: _pageAnswerFromWorker, args: [url, timeStamp], injectImmediately: true }).catch(() => []);
      if (!frame?.result) continue;
      const { status, mimeType, bytes, ms } = frame.result;
      tab.open.delete(requestId);
      tellStart(tabId, tab, request);
      emit(tabId, "Network.responseReceived", { requestId, type: request.type, response: { url, status, statusText: "", headers: {}, mimeType, fromServiceWorker: true } });
      emit(tabId, "Network.loadingFinished", { requestId, timestamp: seconds(timeStamp + ms), encodedDataLength: bytes });
      return;
    }
  }

  // ─── Bodies ─────────────────────────────────────────────────

  function addBody(tabId, requestId, charset) {
    bodies.get(requestId)?.drop();
    const body = { tabId, chunks: [], bytes: 0, seen: 0, charset };
    body.max = /utf-?16/i.test(charset) ? 2 * MAX_BODY_BYTES : MAX_BODY_BYTES;
    body.done = new Promise((resolve) => (body.finish = resolve));
    body.drop = () => {
      body.finish();
      body.release?.();
      bodiesBytes -= body.bytes;
      body.bytes = 0;
      body.chunks = [];
      if (bodies.get(requestId) === body) bodies.delete(requestId);
    };
    bodies.set(requestId, body);
    return body;
  }

  // Returns whether there is room for more. A body cut by the limit of all bodies is not
  // given out: nobody could see that it is cut.
  function keep(body, data) {
    const part = new Uint8Array(data).slice(0, body.max - body.bytes);
    body.seen += data.byteLength;
    body.chunks.push(part);
    body.bytes += part.length;
    bodiesBytes += part.length;
    body.lost ||= body.bytes < body.max && bodiesBytes >= MAX_BODIES_BYTES;
    return body.bytes < body.max && !body.lost;
  }

  function copyBody(tabId, { requestId, statusCode, responseHeaders }) {
    const type = headerOf(responseHeaders, "content-type") || "";
    if (!TEXT_MIME.test(type) || (statusCode >= 300 && statusCode < 400) || bodiesBytes >= MAX_BODIES_BYTES) return;
    const body = addBody(tabId, requestId, /charset="?([^";\s]+)/i.exec(type)?.[1] || "utf-8");
    const filter = chrome.webRequest.filterResponseData(requestId);
    body.release = () => {
      body.release = null;
      try {
        filter.disconnect(); // the rest goes straight to the page
      } catch (_) {} // it has ended
    };
    filter.ondata = ({ data }) => {
      filter.write(data);
      if (!body.release || keep(body, data)) return;
      body.release();
      body.finish();
    };
    filter.onstop = () => {
      body.release = null;
      filter.close();
      body.finish();
    };
    filter.onerror = () => {
      body.release = null;
      body.lost = true;
      body.finish();
    };
  }

  async function getResponseBody(_tabId, { requestId }) {
    const body = bodies.get(requestId);
    if (!body) throw new Error("No resource with given identifier found");
    let timer;
    const late = new Promise((resolve) => (timer = setTimeout(resolve, BODY_WAIT_MS, true)));
    const isLate = await Promise.race([body.done, late]);
    clearTimeout(timer);
    if (isLate || body.lost) throw new Error("No data found for resource with given identifier");
    let decoder;
    try {
      decoder = new TextDecoder(body.charset);
    } catch (_) {
      decoder = new TextDecoder();
    }
    // Not finished: half a character at the cut is left out.
    return { body: body.chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join(""), base64Encoded: false };
  }

  // ─── The events of a tab ────────────────────────────────────

  function watch(tabId, tab) {
    const { open } = tab;
    // Only for what began after the watch, and is not AutoDOM's.
    const known = (handle) => (d) => {
      const request = open.get(d.requestId);
      if (request) return handle(request, d);
    };
    const begin = (details) => {
      if (NOT_TOLD.has(details.type) || isOwnRequest(details.url)) return;
      const redirectResponse = open.get(details.requestId)?.redirectResponse;
      if (open.size >= MAX_REQUESTS) open.delete(open.keys().next().value);
      open.set(details.requestId, { details, type: typeOf(details), ...(redirectResponse && { redirectResponse }) });
    };
    const end = ({ requestId }) => {
      open.delete(requestId);
      byRule.delete(requestId);
      const body = bodies.get(requestId);
      if (body) setTimeout(body.drop, BODY_KEPT_MS);
      return body;
    };

    const listeners = {
      onBeforeRequest: [begin, ["requestBody"]],
      onBeforeSendHeaders: [known((request, d) => {
        request.headers = d.requestHeaders;
        request.type = typeOf(d);
        tellStart(tabId, tab, request);
      }), ["requestHeaders"]],
      onSendHeaders: [known((request, d) => {
        request.sentAt = d.timeStamp;
        const headers = toObject(d.requestHeaders);
        // Changed since by a rule, or by another add-on.
        if (request.headers && JSON.stringify(headers) !== JSON.stringify(toObject(request.headers))) {
          emit(tabId, "Network.requestWillBeSentExtraInfo", { requestId: d.requestId, headers });
        }
        request.headers = d.requestHeaders;
        tellStart(tabId, tab, request);
      }), ["requestHeaders"]],
      onBeforeRedirect: [known((request, d) => {
        if (!d.statusCode && d.redirectUrl === d.url) return void fromWorker(tabId, tab, request);
        tellStart(tabId, tab, request);
        request.redirectResponse = responseOf(request, d);
      }), ["responseHeaders"]],
      onResponseStarted: [known((request, d) => {
        tellStart(tabId, tab, request);
        if (d.type === "main_frame") tab.loaderId = d.requestId;
        request.corsError = corsError(request, d);
        if (request.corsError) return;
        emit(tabId, "Network.responseReceived", { requestId: d.requestId, type: request.type, timestamp: seconds(d.timeStamp), response: responseOf(request, d) });
      }), ["responseHeaders"]],
      onCompleted: [known((request, d) => {
        const body = end(d);
        if (request.corsError) return fail(tabId, request, d, { errorText: "net::ERR_FAILED", corsErrorStatus: { corsError: request.corsError } });
        // Often not told; then the server's own number, or what was copied. HAR writes -1 for unknown.
        const known = d.responseSize || Number(headerOf(d.responseHeaders, "content-length") ?? NaN);
        const encodedDataLength = d.fromCache ? 0 : Number.isNaN(known) ? body?.seen ?? (tab.maxPost > 0 ? -1 : undefined) : known;
        emit(tabId, "Network.loadingFinished", { requestId: d.requestId, timestamp: seconds(d.timeStamp), encodedDataLength });
        if (d.statusCode >= 400) logFailure(tabId, d.url, `the server responded with a status of ${d.statusCode} (${responseOf(request, d).statusText})`);
      }), ["responseHeaders"]],
      onErrorOccurred: [known((request, d) => {
        const blocked = byRule.has(d.requestId);
        end(d);
        tellStart(tabId, tab, request);
        if (blocked) return fail(tabId, request, d, { errorText: "net::ERR_BLOCKED_BY_CLIENT", blockedReason: "inspector" });
        fail(tabId, request, d, { errorText: ERRORS[d.error] || d.error, ...(ABORTED.has(d.error) && { canceled: true }) });
      })],
      ...(tab.maxPost > 0 && { onHeadersReceived: [known((_, d) => copyBody(tabId, d)), ["blocking", "responseHeaders"]] }),
    };
    tab.stop = AutoDOMRequests.listen(tabId, listeners);
  }

  // As with a real one, for the listeners and for the recording.
  function mocked(tabId, requestId, { kind, url, method, headers, body, frameId }, answer) {
    const tab = tabs.get(tabId);
    if (!tab) return;
    const now = Date.now();
    const details = { url, timeStamp: now };
    const request = { details, type: kind, headers };
    const post = body == null ? {} : body.length > tab.maxPost ? { hasPostData: true } : { postData: body, hasPostData: true };
    emit(tabId, "Network.requestWillBeSent", {
      requestId, loaderId: tab.loaderId, frameId: String(frameId), type: kind, timestamp: seconds(now), wallTime: seconds(now), initiator: { type: "script" },
      request: { url, method, headers: toObject(headers), ...post },
    });
    const responseHeaders = answer.headers.map(([name, value]) => ({ name, value }));
    const response = responseOf(request, { url, statusCode: answer.status, responseHeaders, timeStamp: now });
    emit(tabId, "Network.responseReceived", { requestId, type: kind, timestamp: seconds(now), response: { ...response, statusText: answer.statusText } });
    const bytes = Uint8Array.fromBase64(answer.body);
    if (tab.maxPost > 0) {
      const kept = addBody(tabId, requestId, /charset="?([^";\s]+)/i.exec(headerOf(responseHeaders, "content-type") || "")?.[1] || "utf-8");
      keep(kept, bytes.buffer);
      kept.finish();
      setTimeout(kept.drop, BODY_KEPT_MS);
    }
    emit(tabId, "Network.loadingFinished", { requestId, timestamp: seconds(now), encodedDataLength: bytes.length });
    if (answer.status >= 400) logFailure(tabId, url, `the server responded with a status of ${answer.status} (${answer.statusText})`);
  }

  function disable(tabId) {
    const tab = tabs.get(tabId);
    if (!tabs.delete(tabId)) return;
    tab.stop();
    for (const body of [...bodies.values()]) if (body.tabId === tabId) body.drop();
  }

  // maxPostDataSize above 0: a recording, which wants bodies. Left out: as it is.
  async function enable(tabId, { maxPostDataSize }) {
    const before = tabs.get(tabId);
    before?.stop();
    const tab = before || { open: new Map(), loaderId: "" };
    tab.maxPost = maxPostDataSize ?? before?.maxPost ?? 0;
    tab.startingHar = maxPostDataSize > 0;
    tabs.set(tabId, tab);
    watch(tabId, tab);
  }

  registerDomain("Network", { enable, disable: async (tabId) => disable(tabId), getResponseBody });
  onDetach.addListener(({ tabId }) => disable(tabId));

  // ─── The page ───────────────────────────────────────────────

  registerDomain("Page", {
    async getFrameTree(tabId) {
      if (tabs.has(tabId)) tabs.get(tabId).startingHar = false;
      const { url } = await chrome.tabs.get(tabId);
      return { frameTree: { frame: { id: "0", url } } };
    },
  });

  const onPage = (event, method, params) =>
    chrome.webNavigation[event].addListener((d) => {
      if (d.frameId === 0 && tabs.has(d.tabId)) emit(d.tabId, method, params(d));
    });
  onPage("onCommitted", "Page.frameNavigated", ({ url }) => ({ frame: { id: "0", url } }));
  onPage("onDOMContentLoaded", "Page.domContentEventFired", ({ timeStamp }) => ({ timestamp: seconds(timeStamp) }));
  onPage("onCompleted", "Page.loadEventFired", ({ timeStamp }) => ({ timestamp: seconds(timeStamp) }));

  globalThis.AutoDOMFirefoxNet = {
    isOwnRequest,
    isStartingHar: (tabId) => Boolean(tabs.get(tabId)?.startingHar),
    typeOf,
    blocked: (requestId) => void byRule.add(requestId),
    mocked,
  };
})();
