/**
 * AutoDOM — a tab's requests as protocol events, for Firefox (cdp-shim.js)
 *
 * debug-capture.js and har-recorder.js read Network.* and Page.* events; here they are
 * made from chrome.webRequest and webNavigation. Bodies are copied while they pass
 * (filterResponseData), and only for a recording: each piece goes to the page first. Without
 * one, only a cross-site answer is looked at that Firefox may have refused the page.
 *
 * What Firefox does not tell: the time for DNS, connecting and TLS; what caused a request;
 * whether it was fetch or XMLHttpRequest (both are "XHR"); the parts of a multipart form.
 *
 *   AutoDOMFirefoxNet = {
 *     isOwnRequest(url)                 one that AutoDOM makes itself (dialogs.js)
 *     takeHarStart(tabId)               whether this Page.enable is the one that
 *                                       har-recorder.js sends in its start(), for the page's
 *                                       load events only. True once
 *     typeOf(details)                   the protocol's resource type
 *     blocked(requestId, reason)        a rule is about to cancel it
 *     offline(tabId, requestId)         the same, because the tab is emulated offline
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
  // A service worker may take its time. After that the request is told as unknown.
  const WORKER_MS = 60000;
  const WORKER_ASKED_MS = 100;
  const RETRIES = 20; // of a page that is not ready to say, or cannot be asked
  const RETRY_MS = 250;
  const PAGE_ANSWER_MS = 1000;
  const CONTENT_MS = 15000; // it can come after the end of the request, as with an emulated speed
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
    NS_ERROR_DOM_BAD_URI: "net::ERR_FAILED", // the other site refused, before the request itself
    NS_ERROR_DOM_CORP_FAILED: "net::ERR_BLOCKED_BY_RESPONSE",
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

  // tabId -> { open: Map(requestId -> request), maxPost, startingHar, loaderId, stop,
  //            arrivals: Map(frameId -> { request, resolve }) of pages a service worker answers,
  //            arrived: Map(frameId -> { documentId, timeStamp }) }
  const tabs = new Map();
  const bodies = new Map(); // requestId -> { tabId, chunks, bytes, seen, charset, done, finish, drop }
  let bodiesBytes = 0;
  const byRule = new Map(); // requestId -> what the lists show as the reason
  const offline = new Set(); // requestIds

  const isOwnRequest = (url) => new URL(url).pathname === "/__autodom_dialog__";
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

  // The browser's own question before a call; the page never sees it.
  // Here and below `own` are the headers as the browser made them: it judges by those, whatever
  // a rule sends.
  const isPreflight = ({ details, own: headers }) => details.method === "OPTIONS" && Boolean(headerOf(headers, "access-control-request-method"));

  const NEVER_READ = new Set(["main_frame", "sub_frame", "beacon", "ping", "csp_report"]); // by the page
  const FORM_TYPES = /^\s*(application\/x-www-form-urlencoded|multipart\/form-data|text\/plain)\s*(;|$)/i;

  // "cors": the page asks to read the answer. Firefox says so only to https and localhost.
  // Elsewhere the Origin tells: without that mode a GET or HEAD has none, and there is no other
  // method but POST, with the content types of a form. Such a POST always has one: "maybe".
  function modeOf({ details, own: headers }) {
    const said = headerOf(headers, "sec-fetch-mode");
    if (said || !headerOf(headers, "origin") || NEVER_READ.has(details.type)) return said;
    // Any other method also has it from the page to its own site, with mode "same-origin" and no referrer.
    if (headerOf(headers, "origin") === "null" && !["GET", "HEAD"].includes(details.method)) return "maybe";
    const isFormLike = details.method === "POST" && FORM_TYPES.test(headerOf(headers, "content-type") ?? "text/plain");
    return isFormLike ? "maybe" : "cors";
  }

  const isToOtherSite = ({ own }, { url }) => new URL(url).origin !== headerOf(own, "origin");
  const isCrossSiteCall = (request, d) => modeOf(request) === "cors" && Boolean(headerOf(request.own, "origin")) && isToOtherSite(request, d);
  const mayBeCrossSiteCall = (request, d) => modeOf(request) === "maybe" && isToOtherSite(request, d);

  // Firefox reports success although the page gets an error. See also needsPage().
  const corsError = (request, d) => (isCrossSiteCall(request, d) ? originError(request, d) : null);
  function originError(request, d) {
    const allowed = headerOf(d.responseHeaders, "access-control-allow-origin");
    if (!allowed) return "MissingAllowOriginHeader";
    return allowed === "*" || allowed === headerOf(request.own, "origin") ? null : "AllowOriginMismatch";
  }

  const logFailure = (tabId, url, reason) =>
    emit(tabId, "Log.entryAdded", { entry: { source: "network", level: "error", text: `Failed to load resource: ${reason}`, timestamp: Date.now(), url } });

  function fail(tabId, { type, details }, { timeStamp }, error) {
    emit(tabId, "Network.loadingFailed", { requestId: details.requestId, timestamp: seconds(timeStamp), type, ...error });
    if (!error.canceled) logFailure(tabId, details.url, error.errorText);
  }

  // ─── What only the page knows (page-records.js) ─────────────

  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // A service worker of the page answers the request, or passes it on. Firefox reports only
  // that it asks the worker; a request passed on begins again, with the same ID.
  async function fromWorker(tabId, tab, request) {
    const { requestId, url, frameId, type, timeStamp } = request.details;
    const isPage = type === "main_frame" || type === "sub_frame";
    const isOpen = () => tabs.get(tabId) === tab && tab.open.get(requestId) === request;
    request.viaWorker = true;
    AutoDOMFirefoxRecords.mark(tabId, request.first, "worker");
    setTimeout(() => isOpen() && tellStart(tabId, tab, request), WORKER_ASKED_MS);
    // A page's own record is in the new document.
    const arrival = new Promise((resolve) => isPage && tab.arrivals.set(frameId, { request, resolve }));
    if (isPage && tab.arrived.get(frameId)?.timeStamp >= timeStamp) arrive(tabId, frameId);
    const documentId = isPage && (await Promise.race([arrival, wait(WORKER_MS)]));
    let answer = null;
    const canAsk = isPage ? documentId : request.details.documentId;
    if (!isPage && !canAsk) await wait(WORKER_MS); // nobody tells of its end
    for (let i = 0; i < RETRIES && isOpen() && canAsk; i++) {
      answer = await AutoDOMFirefoxRecords.find(tabId, request.details, { ms: WORKER_MS, ...(isPage && { isPage, documentId }) });
      if (answer || (answer === null && !isPage)) break;
      await wait(RETRY_MS);
    }
    if (!isOpen()) return;
    tab.open.delete(requestId);
    tellStart(tabId, tab, request);
    const { status, mimeType, bytes, ms } = answer ?? { status: 0, mimeType: "", bytes: tab.maxPost > 0 ? -1 : undefined, ms: 0 };
    const response = { url, status, statusText: "", headers: {}, mimeType, fromServiceWorker: true };
    const why = !answer
      ? "the page's service worker answered, and Firefox does not say how"
      : status === 0 && "the page has no status for what its service worker answered, so the call may have failed";
    emit(tabId, "Network.responseReceived", { requestId, type: request.type, response: why ? uncertain(response, why) : response });
    emit(tabId, "Network.loadingFinished", { requestId, timestamp: seconds(request.details.timeStamp + ms), encodedDataLength: bytes });
  }

  // The page is there. Before its own requests, which belong to it.
  function arrive(tabId, frameId) {
    const tab = tabs.get(tabId);
    const { request, resolve } = tab.arrivals.get(frameId) ?? {};
    if (!request) return;
    tab.arrivals.delete(frameId);
    if (tab.open.get(request.details.requestId) === request) {
      tellStart(tabId, tab, request);
      if (frameId === 0) tab.loaderId = request.details.requestId;
    }
    resolve(tab.arrived.get(frameId).documentId);
  }
  // This event and the request's come in either order.
  chrome.webNavigation.onCommitted.addListener(({ tabId, frameId, documentId, timeStamp }) => {
    if (!tabs.has(tabId)) return;
    tabs.get(tabId).arrived.set(frameId, { documentId, timeStamp });
    arrive(tabId, frameId);
  });

  // Neither a success nor a failure for certain. The recorder keeps only the text of the
  // status, so that says it too (captureSource.uncertain).
  const uncertain = (response, why) => ({ ...response, uncertain: why, statusText: `${response.statusText} (uncertain: ${why})`.trim() });

  // Whether the page may read an answer of another site can also depend on whether it asked with
  // its cookies, or, over plain http, asked to read it at all: null when the answer allows that
  // too. See isAllowed().
  function needsPage(request, d) {
    if (isPreflight(request)) return null;
    if (mayBeCrossSiteCall(request, d)) {
      const error = originError(request, d);
      if (error) return error;
    } else if (!isCrossSiteCall(request, d)) return null;
    const allowed = headerOf(d.responseHeaders, "access-control-allow-origin");
    if (allowed === "*") return "WildcardOriginNotAllowed";
    return headerOf(d.responseHeaders, "access-control-allow-credentials") === "true" ? null : "InvalidAllowCredentials";
  }

  // Made with cookies. That this is not seen says nothing: a worker's call does not have the
  // first header, nor has one to another host of the same site.
  const showsCookies = (request, { url, requestHeaders }) =>
    Boolean(headerOf(requestHeaders, "sec-fetch-storage-access")) || (isCrossSiteCall(request, { url }) && Boolean(headerOf(requestHeaders, "cookie")));

  // Resolves with whether any content of the answer reaches the page. Firefox passes none of an
  // answer that it refuses the page; an empty one has none either, nor one the page has
  // stopped. The first piece decides, and the rest goes straight to the page.
  function passes(requestId) {
    const filter = chrome.webRequest.filterResponseData(requestId);
    return new Promise((resolve) => {
      filter.ondata = ({ data }) => {
        filter.write(data);
        filter.disconnect();
        resolve(true);
      };
      filter.onstop = () => {
        filter.close();
        resolve(false);
      };
      filter.onerror = () => resolve(false);
    });
  }

  // Whether the page could read an answer for which needsPage() gives an error. null: not certain.
  async function isAllowed(tabId, request, isCall) {
    let timer;
    const late = new Promise((resolve) => (timer = setTimeout(resolve, CONTENT_MS, false)));
    const hasPassed = await Promise.race([request.passes, late]);
    clearTimeout(timer);
    if (hasPassed) return true;
    if (request.withCookies) return false;
    const answer = await AutoDOMFirefoxRecords.find(tabId, request.first, { ms: PAGE_ANSWER_MS, asPage: true });
    if (answer?.status) return true;
    // 0 is also what a page sees that did not ask to read it, but an XMLHttpRequest always asks.
    return answer && (isCall || answer.isXhr) ? false : null;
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

  const isRedirect = ({ statusCode }) => statusCode >= 300 && statusCode < 400 && statusCode !== 304;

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
      const before = open.get(details.requestId);
      const redirectResponse = before?.redirectResponse;
      if (!before) {
        AutoDOMFirefoxRecords.began(tabId, details);
        // Until its headers tell the page's own call from a preflight.
        if (details.method === "OPTIONS") AutoDOMFirefoxRecords.mark(tabId, details, "preflight");
      } else if (before.viaWorker) AutoDOMFirefoxRecords.mark(tabId, before.first, null);
      if (open.size >= MAX_REQUESTS) open.delete(open.keys().next().value);
      open.set(details.requestId, {
        details, type: typeOf(details),
        first: before?.first ?? details, // what the page asked for
        withCookies: before?.withCookies, // a redirect does not always show it again
        ...(redirectResponse && { redirectResponse }),
        ...(before?.viaWorker && { told: before.told }), // the service worker has passed it on
      });
    };
    const end = ({ requestId }) => {
      open.delete(requestId);
      byRule.delete(requestId);
      offline.delete(requestId);
      return bodies.get(requestId);
    };

    const dropLater = (body) => body && setTimeout(body.drop, BODY_KEPT_MS);

    async function complete(request, d, body) {
      if (!isPreflight(request)) AutoDOMFirefoxRecords.mark(tabId, request.first, "ended");
      if (request.corsError) return fail(tabId, request, d, { errorText: "net::ERR_FAILED", corsErrorStatus: { corsError: request.corsError } });
      // Often not told; then the server's own number, or what was copied. HAR writes -1 for unknown.
      const known = d.responseSize || Number(headerOf(d.responseHeaders, "content-length") ?? NaN);
      const error = needsPage(request, d);
      if (error) {
        const isCall = isCrossSiteCall(request, d);
        const allowed = await isAllowed(tabId, request, isCall);
        if (allowed === false) return fail(tabId, request, d, { errorText: "net::ERR_FAILED", corsErrorStatus: { corsError: error } });
        if (allowed === null) {
          const response = uncertain(responseOf(request, d), `the page may have got an error instead, if it asked ${isCall ? "with its cookies" : "to read this answer of another site"}`);
          emit(tabId, "Network.responseReceived", { requestId: d.requestId, type: request.type, response });
        }
      }
      const encodedDataLength = d.fromCache ? 0 : Number.isNaN(known) ? body?.seen ?? (tab.maxPost > 0 ? -1 : undefined) : known;
      emit(tabId, "Network.loadingFinished", { requestId: d.requestId, timestamp: seconds(d.timeStamp), encodedDataLength });
      if (d.statusCode >= 400) logFailure(tabId, d.url, `the server responded with a status of ${d.statusCode} (${responseOf(request, d).statusText})`);
    }

    const listeners = {
      onBeforeRequest: [begin, ["requestBody"]],
      onBeforeSendHeaders: [known((request, d) => {
        request.headers = request.own = d.requestHeaders;
        request.withCookies ||= showsCookies(request, d);
        request.type = typeOf(d);
        if (d.method === "OPTIONS" && !isPreflight(request)) AutoDOMFirefoxRecords.mark(tabId, request.first, null);
        if (request.told) emit(tabId, "Network.requestWillBeSentExtraInfo", { requestId: d.requestId, headers: toObject(d.requestHeaders) });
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
        request.isAnswered = true;
        if (d.type === "main_frame") tab.loaderId = d.requestId;
        request.corsError = corsError(request, d);
        if (request.corsError) return;
        emit(tabId, "Network.responseReceived", { requestId: d.requestId, type: request.type, timestamp: seconds(d.timeStamp), response: responseOf(request, d) });
      }), ["responseHeaders"]],
      onCompleted: [known(async (request, d) => {
        const body = end(d);
        await complete(request, d, body);
        dropLater(body); // it can take a while until the end is told
      }), ["responseHeaders"]],
      onErrorOccurred: [known((request, d) => {
        const blockedReason = byRule.get(d.requestId);
        const isOffline = offline.has(d.requestId);
        if (!isPreflight(request)) AutoDOMFirefoxRecords.mark(tabId, request.first, request.isAnswered ? "cut" : "failed");
        dropLater(end(d));
        tellStart(tabId, tab, request);
        if (isOffline) return fail(tabId, request, d, { errorText: "net::ERR_INTERNET_DISCONNECTED" });
        if (blockedReason) return fail(tabId, request, d, { errorText: "net::ERR_BLOCKED_BY_CLIENT", blockedReason });
        // A refused answer can end so too, in place of onCompleted.
        if (d.error === "NS_ERROR_DOM_BAD_URI" && request.corsError) return fail(tabId, request, d, { errorText: "net::ERR_FAILED", corsErrorStatus: { corsError: request.corsError } });
        fail(tabId, request, d, { errorText: ERRORS[d.error] || d.error, ...(ABORTED.has(d.error) && { canceled: true }) });
      })],
      onHeadersReceived: [known((request, d) => {
        request.corsError = corsError(request, d);
        if (tab.maxPost > 0) copyBody(tabId, d);
        if (!isRedirect(d) && needsPage(request, d)) request.passes = passes(d.requestId);
      }), ["blocking", "responseHeaders"]],
    };
    tab.stop = AutoDOMRequests.listen(tabId, listeners);
  }

  // As with a real one, for the listeners and for the recording.
  function mocked(tabId, requestId, { kind, url, method, headers, body, hasBody, frameId }, answer) {
    const tab = tabs.get(tabId);
    if (!tab) return;
    const now = Date.now();
    const details = { url, timeStamp: now };
    const request = { details, type: kind, headers };
    // As with a real one: of a multipart form only that there is one.
    const isRead = body != null && body.length <= tab.maxPost && !/^multipart\//i.test(headerOf(headers, "content-type") || "");
    const post = isRead ? { postData: body, hasPostData: true } : hasBody ? { hasPostData: true } : {};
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
    for (const requestId of tab.open.keys()) byRule.delete(requestId), offline.delete(requestId); // nobody tells of their end
    AutoDOMFirefoxRecords.forget(tabId);
    for (const body of [...bodies.values()]) if (body.tabId === tabId) body.drop();
  }

  // maxPostDataSize above 0: a recording, which wants bodies. Left out: `emulate`, for which only
  // Chromium has to turn this on; nobody listens.
  async function enable(tabId, { maxPostDataSize }) {
    if (maxPostDataSize === undefined) return;
    const before = tabs.get(tabId);
    before?.stop();
    const tab = before || { open: new Map(), arrivals: new Map(), arrived: new Map(), loaderId: "" };
    tab.maxPost = maxPostDataSize;
    if (maxPostDataSize > 0) tab.startingHar = true;
    tabs.set(tabId, tab);
    watch(tabId, tab);
    if (before) return;
    try {
      await AutoDOMFirefoxHooks.install(tabId, "records");
    } catch (err) {
      disable(tabId);
      // debug-capture.js has turned the console on just before, and now gives up.
      await AutoDOMFirefoxHooks.remove(tabId, "console");
      throw err;
    }
  }

  registerDomain("Network", { enable, disable: (tabId) => (disable(tabId), AutoDOMFirefoxHooks.remove(tabId, "records")), getResponseBody });
  onDetach.addListener(({ tabId }) => disable(tabId));

  // ─── The page ───────────────────────────────────────────────

  registerDomain("Page", {
    async getFrameTree(tabId) {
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
    takeHarStart(tabId) {
      const tab = tabs.get(tabId);
      const isIt = Boolean(tab?.startingHar);
      if (isIt) tab.startingHar = false;
      return isIt;
    },
    typeOf,
    blocked: (tabId, requestId, reason) => void (tabs.has(tabId) && byRule.set(requestId, reason)),
    offline: (tabId, requestId) => void (tabs.has(tabId) && offline.add(requestId)),
    mocked,
  };
})();
