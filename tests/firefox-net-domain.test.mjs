// Console, network, HAR and network_rules in Firefox: page-hooks.js, net-domain.js and
// fetch-domain.js under the real worker, with debug-capture.js and har-recorder.js as they
// are, a scripted chrome.webRequest and the real page scripts in a small fake page.
// tests/e2e runs the same in a real Firefox.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { event, plain, ready } from "./helpers/sw-harness.mjs";

const EXT = join(dirname(fileURLToPath(import.meta.url)), "..", "extension");
const source = (file) => readFileSync(join(EXT, file), "utf8");
const SITE = "https://shop.test";
const W0 = 1_700_000_000_000; // ms
const settle = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const bytes = (text) => new TextEncoder().encode(text).buffer;
const list = (headers = {}) => Object.entries(headers).map(([name, value]) => ({ name, value }));

// Neither may keep the test process alive: an open port, and timers that only tidy up.
class TaskChannel {
  port1 = {};
  port2 = { postMessage: (data) => setImmediate(() => this.port1.onmessage({ data })) };
}
// With `speed` the add-on's waits of a second or more pass that many times faster.
const lazyTimeout = (speed) => (fn, ms, ...args) => {
  const timer = setTimeout(fn, ms >= 1000 ? ms / speed : ms, ...args);
  if (ms >= 3000 && speed === 1) timer.unref();
  return timer;
};

// ─── Firefox's side ─────────────────────────────────────────

const EVENTS = ["onBeforeRequest", "onBeforeSendHeaders", "onSendHeaders", "onHeadersReceived", "onBeforeRedirect", "onResponseStarted", "onCompleted", "onErrorOccurred"];

// chrome.webRequest whose requests a test makes: request({ url, … }) runs one from start
// to end, as Firefox does, and returns what the page and the server saw.
function fakeWebRequest() {
  const listeners = new Map(EVENTS.map((name) => [name, []]));
  const filters = new Map(); // requestId -> stream filters
  const api = {
    filterResponseData(requestId) {
      const filter = { off: false, disconnect: () => (filter.off = true), close: () => (filter.off = true) };
      filters.set(requestId, [...(filters.get(requestId) || []), filter]);
      return filter;
    },
  };
  for (const [name, all] of listeners) {
    api[name] = {
      addListener: (fn, filter, extra = []) => all.push({ fn, filter, extra }),
      removeListener: (fn) => void all.splice(0, all.length, ...all.filter((l) => l.fn !== fn)),
    };
  }
  // Of the headers that a listener gives, Firefox takes over what it changed.
  const changed = (own, given, now) => {
    const was = (h) => own.find((o) => o.name.toLowerCase() === h.name.toLowerCase());
    const mine = given.filter((h) => was(h)?.value !== h.value);
    const isMine = (h) => mine.some((m) => m.name.toLowerCase() === h.name.toLowerCase());
    const isGone = (h) => was(h) && !given.some((g) => g.name.toLowerCase() === h.name.toLowerCase());
    return [...now.filter((h) => !isMine(h) && !isGone(h)), ...mine];
  };
  async function fire(name, d) {
    let reply = {};
    for (const { fn, filter, extra } of [...listeners.get(name)]) {
      if (filter?.tabId != null && filter.tabId !== d.tabId) continue;
      if (filter?.types && !filter.types.includes(d.type)) continue;
      if (filter?.urls?.[0]?.includes("__autodom") && !new URL(d.url).pathname.startsWith("/__autodom_dialog__")) continue;
      const answer = fn(structuredClone(d));
      if (!extra.includes("blocking")) continue;
      const { requestHeaders, ...rest } = (await answer) ?? {};
      reply = { ...reply, ...rest };
      if (requestHeaders) reply.requestHeaders = changed(d.requestHeaders, requestHeaders, reply.requestHeaders ?? d.requestHeaders);
    }
    return reply;
  }

  let last = 0;
  async function request({
    requestId = `r${++last}`, tabId = 1, frameId = 0, type = "xmlhttprequest", method = "GET", url, at = Date.now(), took = 100,
    headers = {}, requestBody = null, documentId = "doc-1", status = 200, statusLine = `HTTP/1.1 ${status} OK`, responseHeaders = {}, chunks = [],
    error, isAnswered = false, isRefused = false, redirectUrl, onChunk, beforeText, ...more
  }) {
    const base = { requestId, tabId, frameId, documentId, type, method, url: url.startsWith("/") ? SITE + url : url, ...more };
    const seen = { requestId, got: [], reachedServer: false, headers: null };
    const failed = (name) => fire("onErrorOccurred", { ...base, error: name, timeStamp: at + took });
    if ((await fire("onBeforeRequest", { ...base, requestBody, timeStamp: at })).cancel) return await failed("NS_ERROR_ABORT"), { ...seen, cancelled: true };
    // The page's service worker is asked.
    if (!status) return await fire("onBeforeRedirect", { ...base, statusCode: 0, statusLine: "", redirectUrl, timeStamp: at }), seen;
    const before = await fire("onBeforeSendHeaders", { ...base, requestHeaders: list(headers), timeStamp: at + 1 });
    if (before.cancel) return await failed("NS_ERROR_ABORT"), { ...seen, cancelled: true };
    const requestHeaders = before.requestHeaders ?? list(headers);
    seen.headers = Object.fromEntries(requestHeaders.map((h) => [h.name, h.value]));
    await fire("onSendHeaders", { ...base, requestHeaders, timeStamp: at + 1 });
    seen.reachedServer = true;
    if (error && !isAnswered) return await failed(error), seen;
    const answer = { ...base, statusCode: status, statusLine, responseHeaders: list(responseHeaders), fromCache: false, ip: "10.0.0.1", responseSize: 0, ...more };
    await fire("onHeadersReceived", { ...answer, timeStamp: at + took / 2 });
    if (redirectUrl) return await fire("onBeforeRedirect", { ...answer, redirectUrl, timeStamp: at + took / 2 }), seen;
    await fire("onResponseStarted", { ...answer, timeStamp: at + took / 2 });
    if (error) return await failed(error), seen;
    // Through each filter to the page.
    const through = filters.get(requestId) || [];
    const pass = (i, data) => {
      if (i === through.length) seen.got.push(Buffer.from(data).toString());
      else if (through[i].off) pass(i + 1, data);
      else through[i].ondata?.({ data });
    };
    through.forEach((filter, i) => {
      filter.write = (data) => {
        assert.equal(filter.off, false, "written after the end");
        pass(i + 1, data);
      };
      filter.onstart?.();
    });
    if (beforeText) await beforeText(seen);
    // Of an answer it refuses the page nothing passes.
    for (const chunk of isRefused ? [] : chunks) {
      pass(0, bytes(chunk));
      await onChunk?.(seen);
    }
    for (const filter of through) if (!filter.off) filter.onstop?.();
    await fire("onCompleted", { ...answer, timeStamp: at + took });
    seen.filters = through;
    return seen;
  }
  const made = () => last;
  const count = () => [...listeners].flatMap(([name, all]) => all.filter((l) => l.filter?.tabId === 1).map(() => name)).sort();
  return { api, request, fire, count, filters, forget: () => listeners.forEach((all) => all.splice(0)), get made() { return made(); } };
}

// A page with a console, fetch and XMLHttpRequest, and the add-on's own world beside it.
// server(request) -> Response is what the page's real requests get.
function fakePage(network, documentId = "doc-1", speed = 1) {
  const printed = [];
  const windowListeners = [];
  const cons = Object.fromEntries(["log", "info", "debug", "warn", "error", "table", "assert", "count", "time", "timeEnd", "group"].map((name) => [name, { [name]: (...args) => void printed.push([name, ...args]) }[name]]));
  const real = async (url, method, type = "xmlhttprequest") => {
    const seen = await network.request({ url, method, type, responseHeaders: { "content-type": "application/json", "x-from": "server" }, chunks: ['{"real":1}'] });
    if (seen.cancelled) throw new TypeError("NetworkError when attempting to fetch resource.");
    return seen;
  };
  class XMLHttpRequest extends EventTarget {
    #opened;
    #got;
    responseType = "";
    open(method, url) {
      this.#opened = { method, url: new URL(url, SITE).href };
      this.#got = null;
    }
    setRequestHeader() {}
    send() {
      real(this.#opened.url, this.#opened.method).then(() => {
        this.#got = '{"real":1}';
        for (const type of ["load", "loadend"]) this.dispatchEvent(new Event(type));
      }, () => ["error", "loadend"].forEach((type) => this.dispatchEvent(new Event(type))));
    }
    abort() {}
    get readyState() { return this.#got ? 4 : this.#opened ? 1 : 0; }
    get status() { return this.#got ? 200 : 0; }
    get statusText() { return this.#got ? "OK" : ""; }
    get responseURL() { return this.#got ? this.#opened.url : ""; }
    get response() { return this.#got ?? ""; }
    get responseText() { return this.#got ?? ""; }
    get responseXML() { return null; }
    getResponseHeader() { return this.#got && "server"; }
    getAllResponseHeaders() { return ""; }
  }
  // Addresses are relative to the page's.
  const PageRequest = class Request extends globalThis.Request {
    constructor(input, init) {
      super(typeof input === "string" ? new URL(input, SITE) : input, init);
    }
  };
  const window = vm.createContext({
    console: cons, Blob, FormData, Document: class {}, DOMException, Request: PageRequest, Response, AbortSignal, setTimeout, TextDecoder, URL, URLSearchParams, EventTarget, Event, WeakMap, XMLHttpRequest, Uint8Array, TypeError,
    ProgressEvent: class extends Event { constructor(type, init) { super(type); Object.assign(this, init); } },
    document: { baseURI: `${SITE}/cart` },
  });
  Uint8Array.fromBase64 ??= (text) => new Uint8Array(Buffer.from(text, "base64"));
  window.window = window;
  window.fetch = async function fetch(input) {
    const request = input instanceof PageRequest ? input : new PageRequest(input);
    await real(request.url, request.method);
    return new Response('{"real":1}', { headers: { "x-from": "server" } });
  };
  class ErrorEvent {}
  // The page's list of finished requests: finish(entry). A full list tells only its observers.
  // A record shows the page another status than the add-on (ownStatus) where the page may not
  // read the answer. silent: observers are told nothing, but can ask.
  const observers = new Set();
  const finished = {
    // behind: ms that the page's clock has lost, as when the computer slept.
    timeOrigin: Date.now(), now: () => Date.now() - finished.timeOrigin - finished.behind, entries: [], full: false, silent: false, behind: 0,
    getEntriesByType: (type) => finished.entries.filter((e) => e.entryType === type),
    getEntriesByName: (name, type) => finished.entries.filter((e) => e.name === name && (!type || e.entryType === type)),
  };
  class PerformanceObserver {
    pending = [];
    constructor(fn) { this.fn = fn; }
    observe({ buffered = false }) {
      observers.add(this);
      if (buffered) this.tell(finished.getEntriesByType("resource"));
    }
    tell(entries) {
      this.pending.push(...entries);
      if (!finished.silent) setImmediate(() => this.pending.length && observers.has(this) && this.fn({ getEntries: () => this.takeRecords() }, this));
    }
    takeRecords() { return this.pending.splice(0); }
    disconnect() { this.pending = []; observers.delete(this); }
  }
  const RECORD = `(class PerformanceResourceTiming {
    #status;
    constructor(fields, status) { Object.assign(this, fields); this.#status = status; }
    get responseStatus() { return this.#status; }
  })`;
  const own = {
    wrappedJSObject: window,
    exportFunction: (fn, target, { defineAs }) => (target[defineAs] = fn),
    // Once the add-on is gone (page.dead), every call from the page into its world throws.
    cloneInto: (value, _target, { cloneFunctions } = {}) =>
      cloneFunctions
        ? Object.fromEntries(Object.entries(value).map(([name, fn]) => [name, (...args) => {
            if (page.dead) throw new TypeError("can't access dead object");
            return fn(...args);
          }]))
        : value,
    addEventListener: (type, fn) => windowListeners.push([type, fn]),
    removeEventListener: (type, fn) => void windowListeners.splice(0, windowListeners.length, ...windowListeners.filter((l) => l[0] !== type || l[1] !== fn)),
    MessageChannel: TaskChannel, URL, performance: finished, PerformanceObserver, setTimeout: lazyTimeout(speed), clearTimeout, ErrorEvent, Element: class {}, console, queueMicrotask,
    Error: Object.assign(Error, { isError: Error.isError ?? ((v) => v instanceof Error) }),
    chrome: { runtime: { sendMessage: (message) => page.sendMessage(structuredClone(message)) } },
  };
  own.window = own;
  // The same list for the page, as the page sees it.
  const pageViews = (records) => records.map((record) => record.wrappedJSObject);
  const pagePerformance = Object.create(finished, { getEntriesByType: { value: (type) => pageViews(finished.getEntriesByType(type)) } });
  class PageObserver extends PerformanceObserver {
    constructor(fn) { super((list, self) => fn({ getEntries: () => pageViews(list.getEntries()) }, self)); }
  }
  Object.assign(window, { performance: pagePerformance, PerformanceObserver: PageObserver, clearTimeout, setTimeout: lazyTimeout(speed) });
  const world = vm.createContext(own);
  for (const context of [window, world]) context.PerformanceResourceTiming = vm.runInContext(RECORD, context);
  const forPage = window.PerformanceResourceTiming;
  const page = {
    window, world, printed, documentId, finished, dead: false,
    finish({ responseStatus, ownStatus = responseStatus, ...entry }) {
      const fields = { entryType: "resource", startTime: Date.now() - finished.timeOrigin, duration: 30, decodedBodySize: 7, contentType: "text/plain", ...entry };
      fields.startTime -= finished.behind;
      const record = new world.PerformanceResourceTiming(fields, ownStatus);
      record.wrappedJSObject = new forPage(fields, responseStatus);
      if (!finished.full) finished.entries.push(record);
      if (fields.entryType === "resource") for (const o of [...observers]) o.tell([record]);
    },
    observing: () => observers.size,
    sendMessage: async () => null,
    fire: (type, props) => {
      const e = Object.assign(type === "error" && props.message ? new ErrorEvent() : {}, { type, defaultPrevented: false }, props);
      for (const [name, fn] of [...windowListeners]) if (name === type) fn(e);
      return e;
    },
    listening: () => windowListeners.map(([type]) => type).sort(),
    // As scripting.executeScript does.
    run({ files, func, args = [], world: where }) {
      const ctx = where === "MAIN" ? window : world;
      if (files) return files.map((file) => vm.runInContext(source(file), ctx, { filename: file })).at(-1);
      return vm.runInContext(`(${func})`, ctx)(...args);
    },
    // Code of the page, with no part of the add-on in its stack.
    eval: (js) => vm.runInContext(js, window, { filename: `${SITE}/app.js` }),
    hooked: () => ["fetch", "log"].map((name) => /^function \(\) \{/.test(Function.prototype.toString.call(name === "fetch" ? window.fetch : cons.log))),
  };
  return page;
}

// page: one that is open already, as after a restart of the background page. slow(what): a
// promise to wait for before that step of the hooks runs. refuse(): the page takes no scripts.
// idsIn: which of a script's result and a message's sender name the document.
async function firefox({ url = `${SITE}/cart`, page: opened, speed = 1, idsIn = ["result", "sender"], siteAccess } = {}) {
  const net = fakeWebRequest();
  const nav = Object.fromEntries(["onBeforeNavigate", "onCommitted", "onDOMContentLoaded", "onCompleted"].map((name) => [name, event()]));
  const pages = new Map([[opened?.documentId ?? "doc-1", opened ?? fakePage(net, "doc-1", speed)]]); // documentId -> page; the last is the tab's
  const scripts = [];
  const control = { slow: null, after: null, refuse: null };
  const unload = [];
  let ports;
  const sw = await ready({
    gecko: true,
    tab: { url },
    siteAccess,
    globals: { URLSearchParams, performance, setTimeout: lazyTimeout(speed) },
    setup(chrome, ctx) {
      ctx.addEventListener = (type, fn) => type === "unload" && unload.push(fn);
      chrome.webRequest = net.api;
      chrome.webNavigation = { ...nav, getFrame: async () => null };
      const { executeScript } = chrome.scripting;
      chrome.scripting.executeScript = async (spec) => {
        const ours = spec.files?.some((file) => /console|mock|records/.test(file)) || ["_startHook", "_stopHook", "_pageRecords", "_pageClock"].includes(spec.func?.name);
        if (!ours) return executeScript(spec);
        scripts.push(plain({ target: spec.target, what: spec.files ?? spec.func.name }));
        if (control.refuse) throw new Error(control.refuse);
        await control.slow?.(spec.func?.name ?? spec.files[0]);
        const page = spec.target.documentIds ? pages.get(spec.target.documentIds[0]) : [...pages.values()].at(-1);
        if (!page) throw new Error("Invalid documentId");
        const documentId = idsIn.includes("result") ? page.documentId : undefined;
        // As Firefox: an error of the script is part of the result.
        try {
          const result = await page.run(spec);
          await control.after?.(spec.func?.name ?? spec.files[0]);
          return [{ frameId: 0, documentId, result }];
        } catch (error) {
          return [{ frameId: 0, documentId, error }];
        }
      };
      ports = chrome.runtime.onMessage;
    },
  });
  const link = (page, tabId = 1) => {
    page.sendMessage = async (message) => {
      for (const fn of ports.listeners) {
        const reply = fn(plain(message), { id: "test", tab: { id: tabId }, frameId: 0, documentId: idsIn.includes("sender") ? page.documentId : undefined, url: page.url ?? `${SITE}/cart`, origin: SITE }, () => {});
        if (reply?.then) return plain((await reply) ?? null);
      }
      return null;
    };
    return page;
  };
  link([...pages.values()][0]);
  const env = {
    sw, net, nav, scripts, link, control, request: net.request,
    unload: () => unload.forEach((fn) => fn()),
    tool: async (name, params = {}) => plain((await sw.tool(name, params)).result),
    get page() {
      return [...pages.values()].at(-1);
    },
    // The tab goes to a new document.
    commit(documentId, more = {}) {
      const page = link(fakePage(net, documentId, speed));
      page.url = more.url;
      pages.set(documentId, page);
      if (more.url) sw.tabs.get(1).url = more.url;
      nav.onCommitted.fire({ tabId: 1, frameId: 0, documentId, url: `${SITE}/next`, timeStamp: Date.now(), ...more });
      return page;
    },
    har: () => sw.ctx.AutoDOMHar,
  };
  return env;
}

// ─── The same recording as in Chromium ──────────────────────

// tests/har-recorder.test.mjs, "builds HAR 1.2 entries…": the same five requests, sent to
// the same recorder as the events Chromium gives.
function chromiumEvents(emit) {
  const T = W0 / 1000;
  const sent = (requestId, type, ms, request, more = {}) => emit("Network.requestWillBeSent", { requestId, loaderId: "doc", frameId: "0", type, timestamp: T + ms / 1000, wallTime: T + ms / 1000, request, ...more });
  const timing = (ms, got) => ({ requestTime: T + ms / 1000, dnsStart: 0, dnsEnd: 0.4, connectStart: 0.4, connectEnd: 0.8, sslStart: 0.5, sslEnd: 0.8, sendStart: 1, sendEnd: 1, receiveHeadersEnd: got });
  sent("doc", "Document", 0, { url: `${SITE}/cart?session=abc&x=1`, method: "GET", headers: { Accept: "text/html", Cookie: "sid=1" } });
  emit("Network.responseReceived", { requestId: "doc", response: { status: 200, statusText: "OK", protocol: "http/1.1", mimeType: "text/html", headers: { "Set-Cookie": "sid=2\nlang=en", "Content-Type": "text/html", "Content-Length": "4" }, timing: timing(0, 50), remoteIPAddress: "10.0.0.1" } });
  emit("Page.frameNavigated", { frame: { id: "0", url: `${SITE}/cart?session=abc&x=1` } });
  emit("Network.loadingFinished", { requestId: "doc", timestamp: T + 0.1, encodedDataLength: 4 });
  sent("api", "XHR", 1000, { url: `${SITE}/api/login`, method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer t0k" }, postData: LOGIN, hasPostData: true });
  emit("Network.responseReceived", { requestId: "api", response: { status: 201, statusText: "Created", protocol: "http/1.1", mimeType: "application/json", headers: { "Content-Type": "application/json", "Content-Length": "15" }, timing: timing(1000, 50), remoteIPAddress: "10.0.0.1" } });
  emit("Network.loadingFinished", { requestId: "api", timestamp: T + 1.1, encodedDataLength: 15 });
  sent("r", "Fetch", 2000, { url: `${SITE}/old`, method: "GET", headers: {} });
  sent("r", "Fetch", 2100, { url: `${SITE}/new`, method: "GET", headers: {} }, { redirectResponse: { status: 302, statusText: "Found", protocol: "http/1.1", headers: { Location: "/new" }, mimeType: "", timing: timing(2000, 50) } });
  emit("Network.responseReceived", { requestId: "r", response: { status: 200, statusText: "OK", protocol: "http/1.1", mimeType: "image/png", headers: { "Content-Type": "image/png", "Content-Length": "99" }, fromDiskCache: true, timing: timing(2100, 50) } });
  emit("Network.loadingFinished", { requestId: "r", timestamp: T + 2.2, encodedDataLength: 0 });
  sent("f", "Script", 3000, { url: "https://ads.test/x.js", method: "GET", headers: {} });
  emit("Network.loadingFailed", { requestId: "f", timestamp: T + 3.1, errorText: "net::ERR_CONNECTION_REFUSED" });
}
const LOGIN = '{"user":"a","password":"hunter2","nested":{"token":"zzz"}}';

async function firefoxRequests({ request, commit }) {
  await request({ requestId: "doc", at: W0, type: "main_frame", url: "/cart?session=abc&x=1", headers: { Accept: "text/html", Cookie: "sid=1" }, responseHeaders: { "Set-Cookie": "sid=2\nlang=en", "Content-Type": "text/html", "Content-Length": "4" }, chunks: ["<p>x"], beforeText: async () => (commit("doc-2", { url: `${SITE}/cart?session=abc&x=1` }), settle()) });
  await request({ requestId: "api", at: W0 + 1000, method: "POST", url: "/api/login", headers: { "Content-Type": "application/json", Authorization: "Bearer t0k" }, requestBody: { raw: [{ bytes: bytes(LOGIN) }] }, status: 201, statusLine: "HTTP/1.1 201 Created", responseHeaders: { "Content-Type": "application/json", "Content-Length": "15" }, chunks: ['{"items":', "[1,2]}"] });
  await request({ requestId: "r", at: W0 + 2000, url: "/old", status: 302, statusLine: "HTTP/1.1 302 Found", responseHeaders: { Location: "/new" }, redirectUrl: `${SITE}/new` });
  await request({ requestId: "r", at: W0 + 2100, url: "/new", responseHeaders: { "Content-Type": "image/png", "Content-Length": "99" }, fromCache: true, ip: null });
  await request({ requestId: "f", at: W0 + 3000, type: "script", url: "https://ads.test/x.js", error: "NS_ERROR_CONNECTION_REFUSED" });
}

// What Firefox does not tell a recording.
const NOT_IN_FIREFOX = {
  timings: ["dns", "connect", "ssl"], // counted as "blocked"
  entry: ["_initiator"],
};
// fetch is told as XMLHttpRequest.
const typeInFirefox = (type) => (type === "Fetch" ? "XHR" : type);

test("HAR and get_network_requests rows are those of Chromium, but for what Firefox does not tell", async () => {
  const both = {};
  for (const engine of ["chromium", "firefox"]) {
    const env = await firefox();
    const { ctx } = env.sw;
    assert.equal((await env.tool("har_start", { actions: false })).ok, true);
    if (engine === "firefox") await firefoxRequests(env);
    else {
      ctx.AutoDOMFirefoxCdp.registerDomain("Network", { getResponseBody: async (_, { requestId }) => ({ body: { api: '{"items":[1,2]}', doc: "<p>x" }[requestId], base64Encoded: false }) });
      chromiumEvents((method, params) => ctx.AutoDOMFirefoxCdp.emit(1, method, params));
    }
    await settle();
    const rows = (await env.tool("get_network_requests")).requests;
    const { har } = await env.tool("har_stop");
    both[engine] = { rows, entries: har.log.entries, pages: har.log.pages };
  }
  const { chromium, firefox: gecko } = both;
  assert.equal(gecko.entries.length, 5);
  assert.deepEqual(gecko.rows, chromium.rows.map((row) => ({ ...row, type: typeInFirefox(row.type) })));
  const without = (entry) => {
    const copy = structuredClone(entry);
    for (const name of NOT_IN_FIREFOX.entry) delete copy[name];
    copy._resourceType = typeInFirefox(copy._resourceType);
    const { timings } = copy;
    for (const name of NOT_IN_FIREFOX.timings) {
      if (timings[name] > 0) timings.blocked += name === "ssl" ? 0 : timings[name]; // ssl is part of connect
      delete timings[name];
    }
    timings.blocked = Math.round(timings.blocked);
    for (const name of ["wait", "receive"]) timings[name] = Math.round(timings[name]);
    copy.time = Math.round(copy.time);
    return copy;
  };
  gecko.entries.forEach((entry, i) => {
    const [a, b] = [without(entry), without(chromium.entries[i])];
    if (a._resourceType !== "Script" && b.response.status !== 302) assert.ok(Math.abs(a.timings.blocked - 1) <= 1, JSON.stringify(a.timings));
    a.timings.blocked = b.timings.blocked;
    assert.deepEqual(a, b, entry.request.url);
  });
  assert.equal(JSON.stringify(gecko).includes("hunter2"), false);
  assert.equal(JSON.parse(gecko.entries[1].request.postData.text).password, "REDACTED");
  assert.equal(gecko.entries[1].response.content.text, '{"items":[1,2]}');
  assert.deepEqual(gecko.entries[0].response.cookies.map((c) => c.name), ["sid", "lang"]);
  assert.deepEqual(gecko.pages.map((p) => p.title), chromium.pages.map((p) => p.title));
});

test("har_start alone, and get_console_logs alone, turn on all they need; stop and a closed session turn all of it off", async () => {
  const env = await firefox();
  const { sw, net, tool, page } = env;
  const before = net.count();
  await tool("har_start", { actions: false });
  assert.deepEqual(page.hooked(), [false, true]);
  await env.request({ url: "/a", chunks: ["x"], responseHeaders: { "content-type": "text/plain" } });
  assert.equal((await tool("har_stop")).har.log.entries.length, 1);
  await settle();
  assert.deepEqual([net.count(), page.hooked(), page.listening(), page.observing()], [before, [false, false], [], 0]);

  const first = await tool("get_console_logs");
  assert.equal(first.source, "page");
  assert.match(first.note, /Capture started/);
  assert.equal((await tool("get_network_requests")).source, "webrequest");
  page.eval('console.log("one")');
  await settle();
  assert.equal((await tool("get_console_logs", { stop: true })).logs.length, 1);
  await settle();
  assert.deepEqual([net.count(), page.hooked(), page.listening(), page.observing()], [before, [false, false], [], 0]);
  page.eval('console.log("two")');
  assert.equal(page.printed.length, 2, "the page's own console got both");

  await tool("get_console_logs");
  assert.equal(page.observing(), 1);
  await sw.ctx.AutoDOMFirefoxCdp.detach({ tabId: 1 });
  await settle();
  assert.deepEqual([net.count(), page.hooked(), page.observing()], [before, [false, false], 0]);
});

test("a recording starts on a page that has its own alert, confirm and prompt", async () => {
  const { sw, tool } = await firefox();
  const { executeScript } = sw.chrome.scripting;
  // dialogs.js: neither its hook nor the page's part gets the three functions.
  sw.chrome.scripting.executeScript = async (spec) => (spec.files?.some((f) => f.includes("dialog")) ? [{ frameId: 0, result: false }] : executeScript(spec));
  const result = await tool("har_start", { actions: false });
  assert.equal(result.ok, true, JSON.stringify(result));
  await assert.rejects(sw.ctx.AutoDOMFirefoxCdp.sendCommand({ tabId: 1 }, "Page.enable"), /own functions/, "a watch for dialogs still learns of it");
});

// ─── Bodies ─────────────────────────────────────────────────

test("emulate during a recording, which enables the network again, does not end its bodies", async () => {
  const env = await firefox();
  await env.tool("har_start", { actions: false });
  await env.sw.ctx.AutoDOMFirefoxCdp.sendCommand({ tabId: 1 }, "Network.enable");
  await env.request({ url: "/a", responseHeaders: { "content-type": "application/json" }, chunks: ["{}"] });
  await settle();
  assert.equal((await env.tool("har_stop")).har.log.entries[0].response.content.text, "{}");
});

test("har_start that fails early does not make a later watch for dialogs look successful", async () => {
  const { sw } = await firefox();
  const { executeScript } = sw.chrome.scripting;
  sw.chrome.scripting.executeScript = async (spec) => (spec.files?.some((f) => f.includes("dialog")) ? [{ frameId: 0, result: false }] : executeScript(spec));
  const { cdp } = sw.ctx.AutoDOMBrowser;
  await cdp.attach({ tabId: 1 });
  const send = (method, params) => cdp.sendCommand({ tabId: 1 }, method, params);
  await send("Network.enable", { maxPostDataSize: 65536 });
  await send("Page.enable"); // the recorder's; the recording then ends before getFrameTree
  await assert.rejects(send("Page.enable"), /own functions/);
});

test("bodies of all tabs together stop at 64 MB, and one that is cut by that is not given out", async () => {
  const env = await firefox();
  await env.tool("har_start", { actions: false, includeBodies: false });
  const chunk = "x".repeat(1024 * 1024);
  const read = (requestId) => env.sw.ctx.AutoDOMFirefoxCdp.sendCommand({ tabId: 1 }, "Network.getResponseBody", { requestId });
  for (let i = 1; i <= 66; i++) {
    const { got } = await env.request({ requestId: `b${i}`, url: "/big", responseHeaders: { "content-type": "text/plain" }, chunks: [chunk] });
    assert.equal(got.join("").length, chunk.length, "the page gets all of it");
  }
  assert.equal((await read("b1")).body.length, chunk.length);
  await assert.rejects(read("b64"), /No (data|resource)/);
  await assert.rejects(read("b66"), /No (data|resource)/);
});

test("an event stream reaches the page chunk by chunk; without a recording no body is touched", async () => {
  const env = await firefox();
  const stream = { url: "/events", responseHeaders: { "content-type": "text/event-stream" }, chunks: ["data: 1\n\n", "data: 2\n\n", "data: 3\n\n"] };
  await env.tool("get_network_requests");
  assert.equal((await env.request(stream)).filters.length, 0);
  await env.tool("har_start", { actions: false });
  const arrived = [];
  await env.request({ ...stream, onChunk: ({ got }) => arrived.push(got.length) });
  assert.deepEqual(arrived, [1, 2, 3]);
  await settle();
  const [entry] = (await env.tool("har_stop")).har.log.entries;
  assert.equal(entry.response.content.text, "data: 1\n\ndata: 2\n\ndata: 3\n\n");
});

test("a stored body stops at the recorder's limit and is marked; the page gets all of it", async () => {
  const env = await firefox();
  await env.tool("har_start", { actions: false, maxBodyBytes: 1024 * 1024 });
  const chunk = "é".repeat(100 * 1024); // 200 KB
  const { got, filters } = await env.request({ url: "/big", responseHeaders: { "content-type": "text/plain; charset=utf-8" }, chunks: Array(10).fill(chunk) });
  assert.equal(got.join("").length, 1000 * 1024);
  assert.equal(filters[0].off, true, "the filter let go");
  await settle();
  const { har, summary } = await env.tool("har_stop");
  const [{ response, _autodom }] = har.log.entries;
  assert.equal(Buffer.byteLength(response.content.text), 1024 * 1024);
  assert.match(response.content.comment, /^Body truncated to 1048576/);
  assert.equal(_autodom.truncated, true);
  assert.equal(summary.truncatedBodies, 1);
});

test("bodies in other character sets, without text, and without a known size", async () => {
  const env = await firefox();
  await env.tool("har_start", { actions: false });
  const at = (url, type, chunks, more) => env.request({ url, responseHeaders: type ? { "content-type": type } : {}, chunks, ...more });
  const { filters } = await at("/picture", "image/png", ["png"]);
  assert.equal(filters.length, 0);
  await at("/none", "text/plain", [], { status: 204 });
  await at("/latin", "text/plain; charset=nonsense", ["abc"]);
  await settle();
  const [picture, none, latin] = (await env.tool("har_stop")).har.log.entries.map((e) => e.response);
  assert.deepEqual([picture.content.size, picture.content.text], [-1, undefined]);
  assert.deepEqual([none.content.size, none.content.text], [0, ""]);
  assert.deepEqual([latin.content.size, latin.content.text], [3, "abc"]);
});

test("what a request sends: forms are redacted, and what cannot be read is said to be missing", async () => {
  const env = await firefox();
  await env.tool("har_start", { actions: false });
  const post = (url, type, requestBody, more) => env.request({ url, method: "POST", headers: type ? { "Content-Type": type } : {}, requestBody, ...more });
  await post("/form", "application/x-www-form-urlencoded", { formData: { user: ["ada"], password: ["hunter2"], tag: ["a", "b"] } });
  await post("/multi", "multipart/form-data; boundary=x", { formData: { password: ["hunter2"], file: ["n.txt"] } });
  await post("/binary", "application/json", { raw: [{ bytes: new Uint8Array([0xff, 0xfe, 0]).buffer }] });
  await post("/file", "application/json", { raw: [{ file: "/x" }] });
  await post("/large", "text/plain", { raw: [{ bytes: bytes("x".repeat(70000)) }] });
  // Ends before its headers are known, so nobody can tell what is in the body.
  for (const [name, d] of [["onBeforeRequest", { requestBody: { raw: [{ bytes: bytes('{"password":"hunter2"}') }] } }], ["onErrorOccurred", { error: "NS_ERROR_UNKNOWN_HOST" }]]) {
    await env.net.fire(name, { requestId: "early", tabId: 1, frameId: 0, type: "xmlhttprequest", method: "POST", url: `${SITE}/early`, timeStamp: Date.now(), ...d });
  }
  await settle();
  const { entries } = (await env.tool("har_stop")).har.log;
  const sent = Object.fromEntries(entries.map((e) => [new URL(e.request.url).pathname, e.request.postData]));
  assert.equal(sent["/form"].text, "user=ada&password=REDACTED&tag=a&tag=b");
  for (const path of ["/multi", "/binary", "/file", "/large", "/early"]) assert.match(sent[path].comment, /not delivered/, path);
  assert.equal(entries.find((e) => e.request.url.endsWith("/early"))._error, "net::ERR_NAME_NOT_RESOLVED");
  assert.equal(JSON.stringify(entries).includes("hunter2"), false);
});

// ─── How requests end ───────────────────────────────────────

test("failures have Chromium's names, and a refused cross-site answer is a failure", async () => {
  const env = await firefox();
  await env.tool("get_network_requests");
  const cross = { url: "https://api.test/x", headers: { Origin: SITE, "Sec-Fetch-Mode": "cors" } };
  await env.request(cross);
  await env.request({ ...cross, responseHeaders: { "Access-Control-Allow-Origin": "https://other.test" } });
  await env.request({ ...cross, responseHeaders: { "Access-Control-Allow-Origin": "*" } });
  await env.request({ url: "/left", error: "NS_BINDING_ABORTED" });
  await env.request({ url: "/odd", error: "NS_ERROR_SOMETHING" });
  await env.request({ url: "/none", status: 404, statusLine: "HTTP/2 404 Not Found" });
  await env.request({ url: "wss://shop.test/socket", type: "websocket" });
  await env.request({ url: "/__autodom_dialog__?0123", type: "xmlhttprequest" });
  await env.request({ url: "/hidden?a=/__autodom_dialog__?" }); // a page's own attempt to hide one
  await env.request({ url: "/other-tab", tabId: 2 });
  const { requests } = await env.tool("get_network_requests");
  assert.deepEqual(requests.map((r) => [r.status, r.error ?? null, r.canceled ?? false]), [
    ["failed", "MissingAllowOriginHeader", false],
    ["failed", "AllowOriginMismatch", false],
    [200, null, false],
    ["failed", "net::ERR_ABORTED", true],
    ["failed", "NS_ERROR_SOMETHING", false],
    [404, null, false],
    [200, null, false],
  ]);
  const { logs } = await env.tool("get_console_logs");
  assert.deepEqual(logs.map((l) => [l.level, l.source, l.text]), [
    ["error", "network", "Failed to load resource: net::ERR_FAILED"],
    ["error", "network", "Failed to load resource: net::ERR_FAILED"],
    ["error", "network", "Failed to load resource: NS_ERROR_SOMETHING"],
    ["error", "network", "Failed to load resource: the server responded with a status of 404 (Not Found)"],
  ]);
});

test("an answer the page may not read with its cookies is a failure, when the page can tell", async () => {
  const env = await firefox({ speed: 1000 });
  await env.tool("get_network_requests");
  const ask = (n, responseHeaders, status) => {
    const url = `https://api.test/${n}`;
    if (status != null) env.page.finish({ name: url, responseStatus: status, ownStatus: 200 });
    return env.request({ url, headers: { Origin: SITE, "Sec-Fetch-Mode": "cors" }, responseHeaders });
  };
  await ask(1, { "access-control-allow-origin": "*" }, 200);
  await ask(2, { "access-control-allow-origin": "*" }, 0);
  await ask(3, { "access-control-allow-origin": SITE }, 0);
  await ask(4, { "access-control-allow-origin": SITE, "access-control-allow-credentials": "true" });
  await ask(5, { "access-control-allow-origin": "*" }); // the page does not say
  await env.request({ url: "https://api.test/6", error: "NS_ERROR_DOM_BAD_URI" });
  await settle(100);
  const { requests } = await env.tool("get_network_requests");
  assert.deepEqual(requests.map((r) => [r.status, r.error ?? null]), [[200, null], [200, "WildcardOriginNotAllowed"], [200, "InvalidAllowCredentials"], [200, null], [200, null], ["failed", "net::ERR_FAILED"]]);
  assert.deepEqual(requests.map((r) => /page may have/.test(r.uncertain ?? "")), [false, false, false, false, true, false]);
});

const CROSS = { headers: { Origin: SITE, "Sec-Fetch-Mode": "cors" }, responseHeaders: { "access-control-allow-origin": "*" } };
const outcome = (row) => (row.uncertain ? "uncertain" : row.error ?? row.status);

test("several requests for one address: the page's record is given to the one it fits, and only what is certain is a failure", async () => {
  const url = "https://api.test/x";
  const rows = async (statuses, { gap = 20, late = false, together = false, behind = 0 } = {}) => {
    const env = await firefox({ speed: 20 });
    env.page.finished.behind = behind;
    await env.tool("get_network_requests");
    const at = Date.now();
    const note = (i) => env.page.finish({ name: url, startTime: at + i * gap - 2 - env.page.finished.timeOrigin, responseStatus: statuses[i], ownStatus: 200 });
    for (let i = 0; i < statuses.length; i++) {
      if (!late || i === 0) note(i);
      const request = env.request({ url, ...CROSS, at: at + i * gap });
      if (!together) await request.then(() => settle()); // the page has been asked by the next one
    }
    if (late) for (let i = 1; i < statuses.length; i++) note(i);
    await settle(150);
    return (await env.tool("get_network_requests")).requests.map(outcome);
  };
  const REFUSED = "WildcardOriginNotAllowed";
  assert.deepEqual(await rows([0, 200]), [REFUSED, 200], "refused, and then once more after 20 ms");
  assert.deepEqual(await rows([0, 200], { late: true }), [REFUSED, 200], "the second is not in the list yet");
  assert.deepEqual(await rows([0, 200], { together: true }), [REFUSED, 200], "the second begins before the first has ended");
  assert.deepEqual(await rows([0, 200], { together: true, gap: 0 }), ["uncertain", "uncertain"], "both at once");
  assert.deepEqual(await rows([0, 200, 0], { together: true, gap: 1 }), [REFUSED, 200, REFUSED], "close, but in order");
  assert.deepEqual(await rows([200, 200, 200], { together: true, gap: 0 }), [200, 200, 200]);
  assert.deepEqual(await rows([0, 0], { together: true, gap: 0 }), [REFUSED, REFUSED]);
  assert.deepEqual(await rows([0, 200], { gap: 1000 }), [REFUSED, 200]);
  assert.deepEqual(await rows([0, 200], { behind: 3600000 }), [REFUSED, 200], "the page's clock is an hour behind");
});

test("a cross-site answer whose content reaches the page was allowed, also for a worker, which has no record", async () => {
  const env = await firefox({ speed: 20 });
  await env.tool("get_network_requests");
  const inWorker = { documentId: null, documentUrl: `${SITE}/worker.js`, chunks: ["one", "two"] };
  const ask = (n, more) => env.request({ url: `https://api.test/${n}`, ...CROSS, ...more });
  const offAfter = [];
  const good = await ask(1, { ...inWorker, onChunk: () => void offAfter.push(env.net.filters.get("r1")[0].off) });
  await settle();
  const early = (await env.tool("get_network_requests")).requests[0];
  assert.deepEqual([outcome(early), early.durationMs >= 0], [200, true], "at once, without asking a page");
  assert.equal(good.got.join(""), "onetwo");
  assert.equal(good.filters.length, 1);
  assert.deepEqual(offAfter, [true, true], "after the first piece the rest goes straight to the page");
  await ask(2, { ...inWorker, isRefused: true });
  await ask(3, { ...inWorker, chunks: [] });
  // With an error of the server the page can read it all the same.
  await ask(4, { ...inWorker, status: 500 });
  // Another answer that is not in question is left alone.
  assert.equal((await env.request({ url: "/own", chunks: ["x"] })).filters.length, 0);
  await settle(120);
  assert.deepEqual((await env.tool("get_network_requests")).requests.map(outcome), [200, "uncertain", "uncertain", 500, 200]);
  assert.deepEqual((await env.tool("get_network_requests", { failedOnly: true })).requests.map(outcome), ["uncertain", "uncertain", 500]);
});

test("a cross-site call that was made with cookies is refused where the answer does not allow them", async () => {
  const env = await firefox({ speed: 20 });
  await env.tool("get_network_requests");
  const inWorker = { documentId: null, chunks: ["x"], isRefused: true };
  const ask = (n, headers, more = {}) => env.request({ url: `https://api.test/${n}`, ...CROSS, ...inWorker, headers: { ...CROSS.headers, ...headers }, ...more });
  await ask(1, { "Sec-Fetch-Storage-Access": "none" });
  await ask(2, { Cookie: "secret=1" });
  // It goes on after a redirect, whose second part does not show it.
  const at = Date.now();
  await env.request({ requestId: "r", url: "https://api.test/3", ...CROSS, headers: { ...CROSS.headers, Cookie: "secret=1" }, status: 302, redirectUrl: "https://cdn.test/3", at });
  await env.request({ requestId: "r", url: "https://cdn.test/3", ...CROSS, ...inWorker, at: at + 10 });
  assert.equal(env.net.filters.get("r").length, 1, "none on the redirect");
  // The page's own site gets its cookies from every call, so there they say nothing.
  await env.request({ requestId: "s", url: "/4", headers: { "Sec-Fetch-Mode": "cors", Cookie: "secret=1" }, status: 302, redirectUrl: "https://api.test/4", at });
  await env.request({ requestId: "s", url: "https://api.test/4", ...CROSS, ...inWorker, at: at + 10 });
  // A rule's cookie is not the page's.
  await add(env, { urlPattern: "api.test/5", do: "modify", setRequestHeaders: { Cookie: "secret=1" } });
  await ask(5, {});
  await settle(120);
  const reply = await env.tool("get_network_requests");
  assert.deepEqual(reply.requests.filter((r) => r.status !== 302).map(outcome), ["WildcardOriginNotAllowed", "WildcardOriginNotAllowed", "WildcardOriginNotAllowed", "uncertain", "uncertain"]);
  assert.doesNotMatch(JSON.stringify([reply, await env.tool("get_console_logs")]), /secret/);
});

test("a worker's call is not given the record of the page's own call to the same address, nor the other way round", async () => {
  for (const [page, worker] of [[200, 0], [0, 200]]) {
    const env = await firefox({ speed: 20 });
    await env.tool("get_network_requests");
    const url = "https://api.test/same";
    const at = Date.now();
    env.page.finish({ name: url, startTime: at - 2 - env.page.finished.timeOrigin, responseStatus: page, ownStatus: 200 });
    await Promise.all([env.request({ url, ...CROSS, at }), env.request({ url, ...CROSS, at: at + 50, documentId: null, chunks: ["x"], isRefused: !worker })]);
    await settle(200);
    const [own, theirs] = (await env.tool("get_network_requests")).requests.map(outcome);
    assert.equal(theirs, worker || "uncertain", "the worker's");
    // A call without a document can also be the page's own, with keepalive.
    assert.ok([page || "WildcardOriginNotAllowed", "uncertain"].includes(own), String(own));
  }
});

test("a rule on Origin does not change by what an answer is judged", async () => {
  const env = await firefox({ speed: 20 });
  await env.tool("get_network_requests");
  await add(env,
    { urlPattern: "/gone", do: "modify", removeRequestHeaders: ["Origin", "Sec-Fetch-Mode"] },
    { urlPattern: "/set", do: "modify", setRequestHeaders: { Origin: "https://partner.test" } });
  const ask = (path, allowed, isRefused) => env.request({ url: `https://api.test${path}`, ...CROSS, chunks: ["x"], isRefused, responseHeaders: allowed ? { "access-control-allow-origin": allowed, "access-control-allow-credentials": "true" } : {} });
  assert.equal((await ask("/gone", null, true)).headers.Origin, undefined);
  assert.equal((await ask("/set1", "https://partner.test", true)).headers.Origin, "https://partner.test");
  await ask("/set2", SITE, false);
  await settle(100);
  assert.deepEqual((await env.tool("get_network_requests")).requests.map(outcome), ["MissingAllowOriginHeader", "AllowOriginMismatch", 200]);
});

test("an answer the page is refused has the same reason when Firefox ends the request with an error", async () => {
  const env = await firefox({ speed: 20 });
  await env.tool("get_network_requests");
  const ask = (path, error, headers) => env.request({ url: `https://api.test${path}`, ...CROSS, error, isAnswered: Boolean(headers), responseHeaders: headers ?? {} });
  await ask("/other", "NS_ERROR_DOM_BAD_URI", { "access-control-allow-origin": "https://partner.test" });
  await ask("/early", "NS_ERROR_DOM_BAD_URI");
  await ask("/lost", "NS_ERROR_NET_RESET", { "access-control-allow-origin": "https://partner.test" });
  assert.deepEqual((await env.tool("get_network_requests")).requests.map(outcome), ["AllowOriginMismatch", "net::ERR_FAILED", "net::ERR_CONNECTION_RESET"]);
});

test("reasons of blocked requests are kept only for a tab that is captured", async () => {
  const env = await firefox();
  await add(env, { urlPattern: "/block", do: "block" });
  await env.request({ requestId: "same", url: "/block" });
  await env.tool("get_network_requests");
  await env.request({ url: "/block?seen" });
  await env.request({ requestId: "same", url: "/other", error: "NS_ERROR_NET_RESET" }); // it would show a reason that was kept
  assert.deepEqual((await env.tool("get_network_requests")).requests.map(outcome), ["inspector", "net::ERR_CONNECTION_RESET"]);
});

test("content that is slow to come, and a filter that fails", async () => {
  const env = await firefox({ speed: 20 });
  await env.tool("get_network_requests");
  const filter = { write() {}, disconnect() {}, close() {} };
  env.net.api.filterResponseData = () => filter;
  await env.request({ url: "https://api.test/slow", ...CROSS, documentId: null });
  await settle(120); // more than 2 s
  filter.ondata({ data: bytes("x") });
  await settle();
  await env.request({ url: "https://api.test/broken", ...CROSS, documentId: null });
  filter.onerror();
  await settle(100);
  const { requests } = await env.tool("get_network_requests");
  assert.deepEqual(requests.map((r) => [outcome(r), r.durationMs >= 0]), [[200, true], ["uncertain", true]]);
});

test("a recorded body is still there when the end of its request is told late", async () => {
  const env = await firefox({ speed: 20 });
  await env.tool("har_start", { actions: false });
  const { filterResponseData } = env.net.api;
  const looks = { write() {}, disconnect() {}, close() {} };
  let calls = 0;
  env.net.api.filterResponseData = (id) => (++calls === 1 ? filterResponseData(id) : looks); // the first copies the body
  await env.request({ url: "https://api.test/late", ...CROSS, documentId: null, chunks: ["the body"], responseHeaders: { ...CROSS.responseHeaders, "content-type": "text/plain" } });
  await settle(600); // 12 s
  looks.ondata({ data: bytes("x") });
  await settle();
  assert.equal(calls, 2);
  assert.equal((await env.tool("har_stop")).har.log.entries[0].response.content.text, "the body");
});

test("a call without a document that a service worker answers is told as unknown after a minute, not later", async () => {
  const env = await firefox({ speed: 100 });
  await env.tool("get_network_requests");
  await env.request({ url: "/app", documentId: null, status: 0, statusLine: "", redirectUrl: `${SITE}/app` });
  await settle(900); // the minute is 600 ms
  assert.equal(outcome((await env.tool("get_network_requests")).requests[0]), "uncertain");
});

test("plain http: Origin null is also what the page's own site gets from it", async () => {
  const env = await firefox({ speed: 20 });
  await env.tool("get_network_requests");
  const headers = { Origin: "null", "Content-Type": "application/json" };
  await env.request({ url: "http://own.test/a", method: "POST", headers, chunks: ["{}"] });
  env.page.finish({ name: "http://own.test/b", responseStatus: 204 });
  await env.request({ url: "http://own.test/b", method: "DELETE", headers, status: 204 });
  // A frame without an origin of its own, refused.
  env.page.finish({ name: "http://own.test/c", responseStatus: 0, ownStatus: 200 });
  await env.request({ url: "http://own.test/c", method: "PUT", headers, chunks: ["{}"], isRefused: true });
  await settle(100);
  assert.deepEqual((await env.tool("get_network_requests")).requests.map(outcome), [200, 204, "uncertain"]);
});

test("plain http: a refused GET or HEAD with Origin null is a failure", async () => {
  const env = await firefox({ speed: 20 });
  await env.tool("get_network_requests");
  for (const method of ["GET", "HEAD"]) await env.request({ url: `http://api.test/${method}`, method, headers: { Origin: "null" }, chunks: ["x"], isRefused: true });
  await settle(100);
  assert.deepEqual((await env.tool("get_network_requests")).requests.map(outcome), ["MissingAllowOriginHeader", "MissingAllowOriginHeader"]);
});

// To plain http, except localhost, Firefox sends no Sec-Fetch headers. A GET or HEAD has an Origin only
// when the page asks to read the answer; a POST has one always.
test("plain http: a call that the page may not read is a failure there too", async () => {
  const env = await firefox({ speed: 20 });
  await env.tool("get_network_requests");
  const ask = (n, more = {}) => env.request({ url: `http://api.test/${n}`, chunks: ["x"], ...more, headers: { Origin: SITE, ...more.headers } });
  const star = { responseHeaders: { "access-control-allow-origin": "*" } };
  const inWorker = { documentId: null };
  await ask("missing", { isRefused: true });
  await ask("other", { isRefused: true, responseHeaders: { "access-control-allow-origin": "https://else.test" } });
  await ask("open", star);
  await ask("worker", { ...star, ...inWorker });
  await ask("cookies", { ...star, ...inWorker, isRefused: true, headers: { Cookie: "secret=1" } });
  env.page.finish({ name: "http://api.test/recorded", responseStatus: 0, ownStatus: 200 });
  await ask("recorded", { ...star, isRefused: true });
  await ask("json", { method: "POST", isRefused: true, headers: { "Content-Type": "application/json" } });
  await ask("put", { method: "PUT", isRefused: true });
  await ask("font", { type: "font", isRefused: true });
  await settle(150);
  const rows = (await env.tool("get_network_requests")).requests;
  assert.deepEqual(Object.fromEntries(rows.map((r) => [new URL(r.url).pathname.slice(1), outcome(r)])), {
    missing: "MissingAllowOriginHeader", other: "AllowOriginMismatch", open: 200, worker: 200, cookies: "WildcardOriginNotAllowed", recorded: "WildcardOriginNotAllowed",
    json: "MissingAllowOriginHeader", put: "MissingAllowOriginHeader", font: "MissingAllowOriginHeader",
  });
});

test("plain http: what the page does not ask to read stays a success, and a form-like POST is uncertain only without any content", async () => {
  const env = await firefox({ speed: 20 });
  await env.tool("get_network_requests");
  const ask = (n, more = {}) => env.request({ url: `http://api.test/${n}`, ...more });
  const post = (headers = {}) => ({ method: "POST", headers: { Origin: SITE, "Content-Type": "text/plain", ...headers } });
  await ask("no-cors");
  await ask("picture", { type: "image" });
  await ask("beacon", { type: "beacon", ...post() });
  await ask("form", { type: "sub_frame", ...post(), responseHeaders: { "content-type": "text/plain" } });
  await env.request({ url: "/own", ...post() });
  // no-cors or allowed: either way all is well.
  await ask("content", { ...post({ Cookie: "a=1" }), chunks: ["x"] });
  await ask("allowed", { ...post(), responseHeaders: { "access-control-allow-origin": SITE, "access-control-allow-credentials": "true" } });
  env.page.finish({ name: "http://api.test/readable", responseStatus: 200 });
  await ask("readable", { ...post(), responseHeaders: { "access-control-allow-origin": "*" } });
  // A page that may not read it, and one that did not ask to, look the same.
  env.page.finish({ name: "http://api.test/empty", responseStatus: 0, ownStatus: 204 });
  await ask("empty", { ...post({ Cookie: "a=1" }), status: 204 });
  // An XMLHttpRequest always asks to.
  env.page.finish({ name: "http://api.test/xhr", initiatorType: "xmlhttprequest", responseStatus: 0, ownStatus: 200 });
  await ask("xhr", { ...post(), isRefused: true, chunks: ["x"] });
  // It goes on as a GET, and that has no Origin.
  const at = Date.now();
  await ask("moved", { requestId: "m", at, ...post(), status: 302, redirectUrl: "http://api.test/there" });
  await ask("there", { requestId: "m", at: at + 10 });
  await settle(150);
  const rows = (await env.tool("get_network_requests")).requests;
  assert.deepEqual(rows.filter((r) => outcome(r) !== r.status).map((r) => [new URL(r.url).pathname, r.status, r.uncertain ?? r.error]), [
    ["/empty", 204, "the page may have got an error instead, if it asked to read this answer of another site"],
    ["/xhr", 200, "MissingAllowOriginHeader"],
  ]);
});

test("a preflight has no record in the page, and does not hold up or blur the call it is for", async () => {
  const env = await firefox();
  await env.tool("get_network_requests");
  const url = "https://api.test/x";
  const at = Date.now();
  await env.request({ url, method: "OPTIONS", at: at + 1, headers: { Origin: SITE, "Sec-Fetch-Mode": "cors", "Access-Control-Request-Method": "GET" }, status: 204, responseHeaders: CROSS.responseHeaders });
  env.page.finish({ name: url, startTime: at - 1 - env.page.finished.timeOrigin, responseStatus: 200 });
  await env.request({ url, ...CROSS, at });
  await settle(30); // well below the limit of 1 s
  const { requests } = await env.tool("get_network_requests");
  assert.deepEqual(requests.map((r) => [r.method, outcome(r), r.durationMs >= 0]), [["OPTIONS", 204, true], ["GET", 200, true]]);
  // The page's own OPTIONS call has a record.
  env.page.finish({ name: `${url}2`, responseStatus: 0, ownStatus: 200 });
  await env.request({ url: `${url}2`, method: "OPTIONS", ...CROSS });
  await settle(30);
  assert.equal(outcome((await env.tool("get_network_requests")).requests[2]), "WildcardOriginNotAllowed");
});

test("a request beside one that failed or was cancelled is not held up", async () => {
  for (const status of [0, 203]) {
    const env = await firefox();
    await env.tool("get_network_requests");
    const at = Date.now();
    const url = `${SITE}/app`;
    await env.request({ url, at, status: 0, statusLine: "", redirectUrl: url });
    await env.net.fire("onBeforeRequest", { requestId: "gone", tabId: 1, frameId: 0, documentId: "doc-1", type: "xmlhttprequest", method: "GET", url, timeStamp: at + 1 });
    const note = (ms, responseStatus) => env.page.finish({ name: url, startTime: at + ms - env.page.finished.timeOrigin, responseStatus });
    note(-1, 203);
    note(0, status);
    await settle(20);
    await env.net.fire("onErrorOccurred", { requestId: "gone", tabId: 1, frameId: 0, documentId: "doc-1", type: "xmlhttprequest", method: "GET", url, error: "NS_BINDING_ABORTED", timeStamp: at + 5 });
    await settle(20);
    const { requests } = await env.tool("get_network_requests");
    assert.deepEqual(requests.map(outcome).sort(), [203, "net::ERR_ABORTED"], `its record: ${status}`);
  }
});

test("a record that comes while another request for the address begins is looked at again", async () => {
  const env = await firefox();
  await env.tool("get_network_requests");
  const url = `${SITE}/app`;
  const at = Date.now();
  let goOn;
  // The page has answered, and the answer is on its way.
  env.control.after = (what) => (what === "_pageRecords" && !goOn ? new Promise((resolve) => (goOn = resolve)) : null);
  env.page.finish({ name: url, startTime: at - env.page.finished.timeOrigin, responseStatus: 500 });
  await env.request({ url, at, status: 0, statusLine: "", redirectUrl: url });
  await settle();
  await env.request({ url, at: at + 1, status: 0, statusLine: "", redirectUrl: url });
  goOn();
  await settle(130);
  assert.deepEqual((await env.tool("get_network_requests")).requests.map((r) => r.status), ["pending", "pending"], "it can be that of either");
  env.page.finish({ name: url, startTime: at + 1 - env.page.finished.timeOrigin, responseStatus: 500 });
  await settle(20);
  assert.deepEqual((await env.tool("get_network_requests")).requests.map((r) => r.status), [500, 500]);
});

test("a request that a slow service worker passes on is looked up by its own beginning", async () => {
  const env = await firefox({ speed: 20 });
  await env.tool("get_network_requests");
  const url = "https://api.test/slow";
  const at = Date.now();
  await env.request({ requestId: "s", url, at, status: 0, statusLine: "", redirectUrl: url });
  env.page.finish({ name: url, startTime: at - 1 - env.page.finished.timeOrigin, responseStatus: 0, ownStatus: 200 });
  await env.net.fire("onBeforeRequest", { requestId: "s", tabId: 1, frameId: 0, documentId: "doc-1", type: "xmlhttprequest", method: "GET", url, timeStamp: at + 5000 });
  await env.net.fire("onBeforeSendHeaders", { requestId: "s", tabId: 1, frameId: 0, documentId: "doc-1", type: "xmlhttprequest", method: "GET", url, requestHeaders: list(CROSS.headers), timeStamp: at + 5000 });
  const answer = { requestId: "s", tabId: 1, frameId: 0, documentId: "doc-1", type: "xmlhttprequest", method: "GET", url, statusCode: 200, statusLine: "HTTP/1.1 200 OK", responseHeaders: list(CROSS.responseHeaders), timeStamp: at + 5010 };
  await env.net.fire("onResponseStarted", answer);
  await env.net.fire("onCompleted", answer);
  await settle(100);
  assert.deepEqual((await env.tool("get_network_requests")).requests.map(outcome), ["WildcardOriginNotAllowed"]);
});

test("uncertain requests are not hidden: failedOnly lists them, and the recording says why", async () => {
  const env = await firefox({ speed: 1000 });
  await env.tool("har_start", { actions: false });
  await env.request({ url: "https://api.test/x", ...CROSS });
  await env.request({ url: "/fine" });
  await env.request({ url: "/app", status: 0, statusLine: "", redirectUrl: `${SITE}/app` });
  await env.request({ url: "/refused-by-worker", status: 0, statusLine: "", redirectUrl: `${SITE}/refused-by-worker` });
  env.page.finish({ name: `${SITE}/refused-by-worker`, responseStatus: 0 });
  await settle(400);
  const { requests } = await env.tool("get_network_requests", { failedOnly: true });
  assert.deepEqual(requests.map((r) => new URL(r.url).pathname).sort(), ["/app", "/refused-by-worker", "/x"]);
  for (const row of requests) assert.match(row.uncertain, /page|worker/, row.url);
  const { rows } = await env.tool("har_entries");
  assert.deepEqual(rows.filter((r) => r.uncertain).length, 3);
  const { entries } = (await env.tool("har_stop")).har.log;
  const byPath = Object.fromEntries(entries.map((e) => [new URL(e.request.url).pathname, e]));
  assert.match(byPath["/x"].comment, /^Uncertain: .*cookies/);
  assert.equal(byPath["/x"].response.statusText, "OK");
  assert.match(byPath["/app"].comment, /^Uncertain: .*service worker/);
  assert.equal(byPath["/fine"].comment, undefined);
});

test("two requests for one address that a service worker answers each get the size of their own", async () => {
  const env = await firefox();
  await env.tool("get_network_requests");
  const at = Date.now();
  for (const later of [0, 100]) await env.request({ url: "/app", at: at + later, status: 0, statusLine: "", redirectUrl: `${SITE}/app` });
  for (const [later, decodedBodySize] of [[98, 9], [-2, 5]]) env.page.finish({ name: `${SITE}/app`, startTime: at + later - env.page.finished.timeOrigin, responseStatus: 200, decodedBodySize });
  await settle(50);
  const { requests } = await env.tool("get_network_requests");
  assert.deepEqual(requests.sort((a, b) => a.startedAt - b.startedAt).map((r) => r.bytes), [5, 9]);
});

test("a request that is still running has no record, so it does not blur one that has ended", async () => {
  const env = await firefox();
  await env.tool("get_network_requests");
  const url = "https://api.test/x";
  const at = Date.now();
  await env.net.fire("onBeforeRequest", { requestId: "running", tabId: 1, frameId: 0, documentId: "doc-1", type: "xmlhttprequest", method: "GET", url, timeStamp: at + 3 });
  await env.net.fire("onBeforeSendHeaders", { requestId: "running", tabId: 1, frameId: 0, documentId: "doc-1", type: "xmlhttprequest", method: "GET", url, requestHeaders: list(CROSS.headers), timeStamp: at + 3 });
  env.page.finish({ name: url, startTime: at - 2 - env.page.finished.timeOrigin, responseStatus: 0, ownStatus: 200 });
  await env.request({ url, ...CROSS, at });
  await settle(250);
  assert.deepEqual((await env.tool("get_network_requests")).requests.map(outcome), ["pending", "WildcardOriginNotAllowed"]);
});

test("the record of a request that ended just now is not taken for that of its neighbour", async () => {
  const env = await firefox();
  await env.tool("get_network_requests");
  const url = "https://api.test/x";
  const at = Date.now();
  const note = (ms, responseStatus) => env.page.finish({ name: url, startTime: at + ms - env.page.finished.timeOrigin, responseStatus, ownStatus: 200 });
  await env.net.fire("onBeforeRequest", { requestId: "other", tabId: 1, frameId: 0, documentId: "doc-1", type: "xmlhttprequest", method: "GET", url, timeStamp: at });
  await env.request({ url, ...CROSS, at: at + 2 });
  await settle();
  note(-1, 0); // that of the other, whose end is not told yet
  await settle(20);
  note(1, 200);
  await settle(150);
  assert.deepEqual((await env.tool("get_network_requests")).requests.map(outcome), [200]);
});

test("a page whose observers stay silent is still read", async () => {
  const env = await firefox({ speed: 20 });
  env.page.finished.silent = env.page.finished.full = true;
  await env.tool("get_network_requests");
  const at = Date.now();
  const url = `${SITE}/app`;
  await env.request({ url, at, status: 0, statusLine: "", redirectUrl: url });
  await settle(120);
  env.page.finish({ name: url, startTime: at - 1 - env.page.finished.timeOrigin, responseStatus: 203 });
  await settle(450);
  assert.equal((await env.tool("get_network_requests")).requests[0].status, 203);
});

test("a page with timers of its own does not keep a request open", async () => {
  const env = await firefox({ speed: 20 });
  env.page.window.setTimeout = () => 0;
  await env.tool("get_network_requests");
  await env.request({ url: "https://api.test/x", headers: { Origin: SITE, "Sec-Fetch-Mode": "cors" }, responseHeaders: { "access-control-allow-origin": "*" } });
  await settle(150);
  const [row] = (await env.tool("get_network_requests")).requests;
  assert.ok(row.durationMs >= 0, "it has ended");
  assert.match(row.uncertain, /page may have/);
});

test("a request of a page that was left is not given the answer of the next one", async () => {
  const env = await firefox();
  await env.tool("get_network_requests");
  let ask;
  env.control.slow = (what) => (what === "_pageRecords" ? new Promise((resolve) => (ask = resolve)) : null);
  const at = Date.now();
  await env.request({ url: "/app", at, documentId: "doc-1", status: 0, statusLine: "", redirectUrl: `${SITE}/app` });
  await settle();
  const old = env.page;
  const next = env.commit("doc-2");
  next.finish({ name: `${SITE}/app`, startTime: at - next.finished.timeOrigin, responseStatus: 500 });
  old.finish({ name: `${SITE}/app`, startTime: at - old.finished.timeOrigin, responseStatus: 203 });
  ask(); // the page is asked only now
  await settle(50);
  assert.equal((await env.tool("get_network_requests")).requests[0].status, 203);
});

test("a page a service worker answers after a recorded one: later requests belong to the new page", async () => {
  const env = await firefox();
  await env.tool("har_start", { actions: false });
  await env.request({ requestId: "one", type: "main_frame", url: "/one", responseHeaders: { "content-type": "text/plain" } });
  env.commit("doc-2", { url: `${SITE}/one` });
  const url = `${SITE}/two`;
  await env.request({ requestId: "two", type: "main_frame", url, status: 0, statusLine: "", redirectUrl: url });
  const page = env.commit("doc-3", { url });
  page.finish({ entryType: "navigation", name: url, startTime: 0, responseEnd: 5, responseStatus: 200 });
  await env.request({ url: "/after", documentId: "doc-3" });
  await settle(30);
  const { log } = (await env.tool("har_stop")).har;
  assert.deepEqual(log.entries.map((e) => new URL(log.pages.find((p) => p.id === e.pageref).title).pathname), ["/one", "/two", "/two"]);
});

test("a request the page's service worker answers gets its status from the page, also with a full list", async () => {
  for (const full of [false, true]) {
    const env = await firefox();
    env.page.finished.full = full;
    await env.tool("get_network_requests");
    const at = Date.now();
    await env.request({ url: "/app", at, status: 0, statusLine: "", redirectUrl: `${SITE}/app` });
    await settle(150);
    assert.equal((await env.tool("get_network_requests")).requests[0].status, "pending", "seen before it is answered");
    env.page.finish({ name: `${SITE}/other`, responseStatus: 200 });
    env.page.finish({ name: `${SITE}/app`, startTime: at - 1 - env.page.finished.timeOrigin, responseStatus: 203 });
    await settle(20);
    const [row] = (await env.tool("get_network_requests")).requests;
    assert.deepEqual([row.status, row.fromCache, row.bytes, row.durationMs, row.statusText], [203, true, 7, 30, undefined]);
    assert.equal(env.page.observing(), 1);
  }
});

test("a request the service worker passes on is told once, however long the worker thinks", async () => {
  for (const pause of [0, 200]) {
    const env = await firefox();
    await env.tool("get_network_requests");
    await env.request({ requestId: "r9", url: "/app", status: 0, statusLine: "", redirectUrl: `${SITE}/app` });
    await settle(pause);
    await env.request({ requestId: "r9", url: "/app", status: 201 });
    const { requests } = await env.tool("get_network_requests");
    assert.deepEqual(requests.map((r) => r.status), [201]);
  }
});

for (const first of ["the request", "the page"]) test(`a page that a service worker answers opens its own page in the recording; Firefox tells of ${first} first`, async () => {
  const env = await firefox();
  await env.tool("har_start", { actions: false });
  const url = `${SITE}/next`;
  const at = Date.now();
  const nav = () => env.request({ requestId: "nav", at, type: "main_frame", url, status: 0, statusLine: "", redirectUrl: url });
  if (first === "the request") await nav();
  env.commit("doc-2", { url });
  if (first === "the page") await nav();
  env.page.finish({ entryType: "navigation", name: url, startTime: 0, responseEnd: 0, responseStatus: 0 });
  await settle(20); // asked too early
  env.page.finished.entries.length = 0;
  env.page.finish({ entryType: "navigation", name: url, startTime: 0, responseEnd: 5, responseStatus: 200, contentType: "text/html" });
  await env.request({ url: "/api/after" });
  await settle(400);
  const { log } = (await env.tool("har_stop")).har;
  assert.deepEqual(log.entries.map((e) => [new URL(e.request.url).pathname, e.response.status, log.pages.find((p) => p.id === e.pageref).title]), [["/next", 200, url], ["/api/after", 200, url]]);
});

test("a service worker's answer that never shows up is reported, and marked as unknown", async () => {
  const env = await firefox({ speed: 1000 });
  await env.tool("har_start", { actions: false });
  await env.request({ url: "/app", status: 0, statusLine: "", redirectUrl: `${SITE}/app` });
  await settle(400);
  const [row] = (await env.tool("get_network_requests")).requests;
  assert.equal(row.status, 0);
  assert.match(row.uncertain, /service worker/);
  const [entry] = (await env.tool("har_stop")).har.log.entries;
  assert.match(entry.comment, /service worker/);
  assert.equal(entry._incomplete, undefined);
});

// ─── The page's records are there when they are needed ──────

test("a page with a full list, open before the capture: cross-site calls are told apart, and at once", async () => {
  const env = await firefox();
  for (let i = 0; i < 250; i++) env.page.finish({ name: `${SITE}/file${i}`, responseStatus: 200 });
  env.page.finished.full = true;
  await env.tool("get_network_requests");
  for (const [n, status] of [200, 200, 0, 200, 200].entries()) {
    const url = `https://api.test/${n}`;
    // The record comes before the add-on hears of the end.
    env.page.finish({ name: url, responseStatus: status, ownStatus: 200 });
    await settle();
    await env.request({ url, ...CROSS });
  }
  await settle(50); // well below the limit of 1 s
  const { requests } = await env.tool("get_network_requests");
  assert.deepEqual(requests.map(outcome), [200, 200, "WildcardOriginNotAllowed", 200, 200]);
  assert.ok(requests.every((r) => r.durationMs >= 0), "all have ended");
  assert.equal((await env.tool("get_network_requests", { failedOnly: true })).requests.length, 1);
});

test("the records are kept from the start of each new page and frame", async () => {
  const env = await firefox();
  await env.tool("get_network_requests");
  for (const [documentId, frameId] of [["doc-2", 0], ["frame-1", 7]]) {
    const page = env.commit(documentId, { frameId });
    page.finished.full = true;
    await settle();
    assert.equal(page.observing(), 1, documentId);
    const url = `https://api.test/${documentId}`;
    page.finish({ name: url, responseStatus: 0, ownStatus: 200 });
    await settle();
    await env.request({ url, ...CROSS, documentId, frameId });
    await settle(30);
    assert.equal(outcome((await env.tool("get_network_requests")).requests.at(-1)), "WildcardOriginNotAllowed", documentId);
  }
});

test("what a page's records take is bounded, and nothing of it stays after the capture", async () => {
  const env = await firefox();
  await env.tool("get_network_requests");
  env.page.finished.full = true;
  for (let i = 0; i < 5000; i++) env.page.finish({ name: `${SITE}/${i}`, responseStatus: 200 });
  await settle();
  const { records } = env.page.world.__autodomHooks;
  const kept = [...records.all()];
  assert.equal(kept.length, 2000);
  assert.equal(kept.at(-1).name, `${SITE}/4999`, "the last ones");
  await env.tool("get_network_requests", { stop: true });
  await settle();
  assert.deepEqual([[...records.all()].length, env.page.observing(), env.page.listening()], [0, 0, []]);
});

test("a page that the browser keeps for the way back is not watched meanwhile, and is again after it", async () => {
  const env = await firefox();
  await env.tool("get_network_requests");
  const { page } = env;
  page.finish({ name: `${SITE}/a`, responseStatus: 200 });
  await settle();
  page.fire("pagehide", { persisted: true });
  assert.equal(page.observing(), 0);
  page.finish({ name: `${SITE}/b`, responseStatus: 200 });
  env.nav.onCommitted.fire({ tabId: 1, frameId: 0, documentId: "doc-1", url: `${SITE}/cart`, timeStamp: Date.now() });
  await settle();
  assert.equal(page.observing(), 1);
  assert.deepEqual([...page.world.__autodomHooks.records.all()].map((e) => e.name), [`${SITE}/a`, `${SITE}/b`], "each once");
});

test("a page cannot make a refused call look like a success", async () => {
  const forge = `Object.defineProperty(PerformanceResourceTiming.prototype, "responseStatus", { get() { return 200; } })`;
  for (const [when, expected] of [["before", "uncertain"], ["after", "WildcardOriginNotAllowed"]]) {
    const env = await firefox({ speed: 20 });
    if (when === "before") env.page.eval(forge);
    await env.tool("get_network_requests");
    if (when === "after") env.page.eval(`${forge}; performance = null; PerformanceObserver = null; Function.prototype.call = Function.prototype.apply = Reflect.apply = () => 200;`);
    env.page.finish({ name: "https://api.test/x", responseStatus: 0, ownStatus: 200 });
    await env.request({ url: "https://api.test/x", ...CROSS });
    await settle(100);
    assert.equal(outcome((await env.tool("get_network_requests")).requests[0]), expected, `forged ${when} the capture`);
  }
});

test("a refused call is not given the status of one beside it that was cancelled while its answer came", async () => {
  const env = await firefox({ speed: 20 });
  await env.tool("get_network_requests");
  const url = "https://api.test/x";
  const at = Date.now();
  const note = (ms, responseStatus) => env.page.finish({ name: url, startTime: at + ms - env.page.finished.timeOrigin, responseStatus, ownStatus: 200 });
  note(2, 200);
  await Promise.all([env.request({ url, ...CROSS, at }), env.request({ url, ...CROSS, at: at + 3, error: "NS_BINDING_ABORTED", isAnswered: true })]);
  await settle(5);
  note(-1, 0);
  await settle(100);
  assert.deepEqual((await env.tool("get_network_requests")).requests.map(outcome), ["WildcardOriginNotAllowed", "net::ERR_ABORTED"]);
});

test("a call that is cancelled and repeated in the same millisecond: the second is a plain success, and at once", async () => {
  for (const viaWorker of [false, true]) {
    const env = await firefox();
    await env.tool("get_network_requests");
    const url = viaWorker ? `${SITE}/x` : "https://api.test/x";
    const at = Date.now();
    const note = (responseStatus) => env.page.finish({ name: url, startTime: at - 1 - env.page.finished.timeOrigin, responseStatus });
    const asked = viaWorker ? { url, status: 0, statusLine: "", redirectUrl: url } : { url, ...CROSS };
    if (viaWorker) await env.request({ ...asked, requestId: "first", at });
    await Promise.all([
      viaWorker
        ? env.net.fire("onErrorOccurred", { requestId: "first", tabId: 1, frameId: 0, documentId: "doc-1", type: "xmlhttprequest", method: "GET", url, error: "NS_BINDING_ABORTED", timeStamp: at + 1 })
        : env.request({ ...asked, at, took: 1, error: "NS_BINDING_ABORTED" }),
      env.request({ ...asked, requestId: "second", at }),
    ]);
    note(0);
    note(200);
    await settle(50); // well below the limit of 1 s
    const { requests } = await env.tool("get_network_requests");
    assert.deepEqual(requests.map(outcome), ["net::ERR_ABORTED", 200], `worker: ${viaWorker}`);
    assert.ok(requests[1].durationMs >= 0, "it has ended");
  }
});

test("a cancelled call that only the page's records know of does not blur the one after it", async () => {
  const env = await firefox();
  await env.tool("get_network_requests");
  const at = Date.now();
  // Cancelled before the browser told the add-on of it.
  for (const [n, status] of [[1, 200], [2, 0]]) {
    const url = `https://api.test/${n}`;
    env.page.finish({ name: url, startTime: at - 2 - env.page.finished.timeOrigin, responseStatus: 0 });
    env.page.finish({ name: url, startTime: at - 1 - env.page.finished.timeOrigin, responseStatus: status, ownStatus: 200 });
    await env.request({ url, ...CROSS, at });
  }
  await settle(50); // well below the limit of 1 s
  const { requests } = await env.tool("get_network_requests");
  assert.deepEqual(requests.map((r) => [outcome(r), r.durationMs >= 0]), [[200, true], ["WildcardOriginNotAllowed", true]]);
  // Through a service worker the second is still running when the first one's record is there.
  const url = `${SITE}/slow`;
  await env.request({ url, at, status: 0, statusLine: "", redirectUrl: url });
  env.page.finish({ name: url, startTime: at - 2 - env.page.finished.timeOrigin, responseStatus: 0 });
  await settle(200);
  const last = async () => (await env.tool("get_network_requests")).requests.at(-1);
  assert.equal((await last()).status, "pending");
  env.page.finish({ name: url, startTime: at - 2 - env.page.finished.timeOrigin, responseStatus: 200 });
  await settle(30);
  assert.equal(outcome(await last()), 200);
});

test("a picture of another site that a service worker answers is no uncertain request", async () => {
  const env = await firefox();
  await env.tool("get_network_requests");
  const url = "https://cdn.test/a.png";
  await env.request({ url, type: "image", status: 0, statusLine: "", redirectUrl: url });
  env.page.finish({ name: url, responseStatus: 0, ownStatus: 200, contentType: "image/png" });
  await settle(30);
  const [row] = (await env.tool("get_network_requests")).requests;
  assert.deepEqual([row.status, row.uncertain], [200, undefined]);
  assert.equal((await env.tool("get_network_requests", { failedOnly: true })).requests.length, 0);
});

test("status failed says how many uncertain requests it leaves out", async () => {
  const env = await firefox({ speed: 1000 });
  await env.tool("har_start", { actions: false });
  await env.request({ url: "https://api.test/x", ...CROSS });
  await env.request({ url: "/fine" });
  await settle(60);
  const listed = await env.tool("har_entries", { status: "failed" });
  assert.equal(listed.rows.length, 0);
  assert.match(listed.note ?? "", /^1 request .*uncertain.*not in this list/);
  assert.equal((await env.tool("har_entries", { status: "failed", urlPattern: "/fine" })).note, undefined);
  const waited = await env.tool("wait_for_request", { status: "failed", since: "segment", timeout: 1000 });
  assert.equal(waited.matched, false);
  assert.match(waited.note ?? "", /^1 request .*uncertain/);
  await env.request({ url: "/broken", error: "NS_ERROR_UNKNOWN_HOST" });
  assert.match((await env.tool("har_entries", { status: "failed" })).note, /^1 request .*uncertain.* In Firefox fetch/);
});

test("the first site of an empty tab is no change of site", async () => {
  const env = await firefox({ url: "about:blank", idsIn: [] });
  await env.tool("get_console_logs");
  const page = env.commit("doc-2", { url: `${SITE}/cart` });
  await settle(20);
  page.eval('console.log("one")');
  await settle();
  const { logs, note = "" } = await env.tool("get_console_logs");
  assert.deepEqual(logs.map((l) => l.text), ["one"]);
  assert.doesNotMatch(note, /page before/);
});

// ─── The console ────────────────────────────────────────────

const logsOf = async (env) => (await settle(), (await env.tool("get_console_logs", { limit: 100 })).logs);

test("console calls are described as in Chromium, and still reach the page's console", async () => {
  const env = await firefox();
  await env.tool("get_console_logs");
  env.page.eval(`console.log("a", 1, null, undefined, true, -0, NaN, 12n, Symbol("s"), { a: 1 }, [1, 2]);
    console.warn("w"); console.count(); console.count(); console.count("x"); console.assert(true, "fine"); console.assert(false, "not fine"); console.group();`);
  const logs = await logsOf(env);
  assert.deepEqual(logs.map((l) => [l.level, l.text]), [
    ["log", "a 1 null undefined true -0 NaN 12n Symbol(s) Object Array(2)"],
    ["warn", "w"],
    ["count", "default: 1"],
    ["count", "default: 2"],
    ["count", "x: 1"],
    ["assert", "not fine"],
    ["startGroup", "console.group"],
  ]);
  assert.equal(env.page.printed.length, 8);
  assert.deepEqual(plain(env.page.eval("[console.log.name, console.log.length]")), ["log", 0]);
});

test("uncaught errors, rejections and policy violations are captured, handled errors are not", async () => {
  const env = await firefox();
  await env.tool("get_console_logs");
  const { page } = env;
  const error = Object.assign(new RangeError("too far"), { stack: `go@${SITE}/app.js:3:14\n@${SITE}/app.js:9:1\n` });
  page.fire("error", { message: "RangeError: too far", error, filename: `${SITE}/app.js`, lineno: 3, colno: 14 });
  page.fire("error", { message: "Script error.", error: null, filename: "", lineno: 0, colno: 0 });
  page.fire("error", {}); // a picture that did not load
  page.fire("unhandledrejection", { reason: error });
  page.fire("unhandledrejection", { reason: "just text" });
  page.fire("error", { message: "handled", error: new Error("handled"), filename: "", lineno: 1, colno: 1 }).defaultPrevented = true;
  page.fire("securitypolicyviolation", { originalPolicy: "default-src 'self'; img-src 'none'", effectiveDirective: "img-src", blockedURI: "https://x.test/a.png", disposition: "enforce", documentURI: `${SITE}/cart`, sourceFile: "", lineNumber: 0 });
  page.fire("securitypolicyviolation", { originalPolicy: "script-src 'self'", effectiveDirective: "script-src", blockedURI: "eval", disposition: "report", documentURI: `${SITE}/cart`, sourceFile: `${SITE}/app.js`, lineNumber: 5 });
  const logs = await logsOf(env);
  assert.deepEqual(logs.map((l) => [l.level, l.text.split("\n")[0], l.line]), [
    ["exception", "RangeError: too far", 3],
    ["exception", "Uncaught Script error.", 0],
    ["exception", "RangeError: too far", 3],
    ["exception", "Uncaught (in promise) just text", undefined],
    ["error", `Refused to load 'https://x.test/a.png' because it violates the following Content Security Policy directive: "img-src 'none'".`, undefined],
    ["error", `[Report Only] Refused to run text as code because it violates the following Content Security Policy directive: "script-src 'self'".`, 5],
  ]);
  assert.match(logs[0].text, /\n {4}at go \(https:\/\/shop\.test\/app\.js:3:14\)\n {4}at <anonymous> /);
});

test("the text of a new page waits until the hooks are in it, so its first script is heard", async () => {
  const env = await firefox();
  await env.tool("get_console_logs");
  await env.tool("network_rules", { action: "add", rules: [{ urlPattern: "/api/", do: "mock" }] });
  let next;
  const seen = await env.request({
    type: "main_frame", url: "/next", responseHeaders: { "content-type": "text/html" }, chunks: ["<script>", "more"],
    beforeText: async () => void (next = env.commit("doc-2")),
    onChunk: async ({ got }) => {
      if (!got.length) await settle(20);
    },
  });
  await settle(20);
  assert.equal(seen.got.join(""), "<script>more");
  assert.equal(seen.filters[0].off, true);
  assert.deepEqual(next.hooked(), [true, true]);
  assert.equal(env.scripts.filter((s) => s.target.documentIds?.[0] === "doc-2").length, 8);
  next.eval('console.log("first line")');
  assert.equal((await logsOf(env)).at(-1).text, "first line");
});

test("a page's text is held only until the page is there, and only for pages with scripts", async () => {
  const env = await firefox();
  await env.tool("get_console_logs");
  const held = await env.request({ type: "main_frame", url: "/slow", responseHeaders: { "content-type": "text/html" }, chunks: ["a"], onChunk: ({ got }) => assert.deepEqual(got, [], "nobody has seen the page yet") });
  env.commit("doc-2");
  await settle(20);
  assert.deepEqual(held.got, ["a"]);
  for (const d of [{ type: "main_frame", responseHeaders: { "content-type": "application/pdf" } }, { type: "main_frame", responseHeaders: { "content-type": "text/html", "Content-Disposition": "attachment" } }, { type: "script", responseHeaders: { "content-type": "text/html" } }, { type: "sub_frame", status: 302, responseHeaders: { "content-type": "text/html" } }]) {
    assert.deepEqual((await env.request({ url: "/x", chunks: ["b"], ...d })).got, ["b"]);
  }
  // The capture ends while a page is held.
  const last = await env.request({ type: "main_frame", url: "/last", responseHeaders: {}, chunks: ["c"] });
  assert.deepEqual(last.got, []);
  await env.tool("get_console_logs", { stop: true });
  await settle(20);
  assert.deepEqual(last.got, ["c"]);
});

test("hooks run only in the tab that is captured, and what other tabs say is not taken", async () => {
  const env = await firefox();
  await env.tool("get_console_logs");
  assert.deepEqual([...new Set(env.scripts.map((s) => s.target.tabId))], [1]);
  const before = env.scripts.length;
  env.nav.onCommitted.fire({ tabId: 2, frameId: 0, documentId: "doc-9", url: SITE, timeStamp: 1 });
  await settle();
  assert.equal(env.scripts.length, before);
  const message = { type: "AUTODOM_PAGE_LOG", entries: [["Network.requestWillBeSent", {}], ["Log.entryAdded", { entry: { text: "forged" } }]] };
  for (const fn of env.sw.chrome.runtime.onMessage.listeners) fn(message, { id: "test", url: SITE, tab: { id: 2 } }, () => {});
  assert.equal((await logsOf(env)).length, 0);
});

test("when the add-on is gone, the page's console, fetch and XMLHttpRequest work on", async () => {
  const env = await firefox();
  await env.tool("get_console_logs");
  await add(env, { urlPattern: "/api/", do: "mock", status: 418 });
  const { page } = env;
  assert.equal((await page.eval('fetch("/api/item")')).status, 418);
  page.dead = true;
  env.control.refuse = "gone";
  await env.sw.ctx.AutoDOMFirefoxCdp.sendCommand({ tabId: 1 }, "Fetch.disable"); // its listeners are gone too
  assert.deepEqual(page.hooked(), [true, true], "the wrappers are still there");
  page.eval('console.log("still here")');
  assert.deepEqual(page.printed.at(-1), ["log", "still here"]);
  assert.equal((await page.eval('fetch("/api/item")')).headers.get("x-from"), "server");
  assert.equal((await viaXhr(page)).response, '{"real":1}');
  // It goes in the middle of a call.
  page.dead = false;
  page.window.die = () => (page.dead = true);
  assert.equal((await page.eval('fetch("/api/item", { get method() { die(); return "GET"; } })')).headers.get("x-from"), "server");
});

test("after a restart of the background page the hooks leave the page when they are next used", async () => {
  const before = await firefox();
  await before.tool("get_console_logs");
  await add(before, { urlPattern: "/api/", do: "mock" });
  const { page } = before;
  assert.deepEqual(page.hooked(), [true, true]);
  before.net.forget(); // the old background page is gone, with its listeners
  const after = await firefox({ page });
  page.eval('console.log("anybody?")');
  assert.equal((await page.eval('fetch("/api/item")')).status, 200);
  await settle(20);
  assert.deepEqual([page.hooked(), page.listening(), page.observing()], [[false, false], [], 0]);
  await after.tool("get_console_logs");
  page.eval('console.log("again")');
  assert.deepEqual((await logsOf(after)).map((l) => l.text), ["again"]);
});

test("a page's text is let go after 3 seconds, and at once when the background page ends", async () => {
  const env = await firefox({ speed: 100 });
  await env.tool("get_console_logs");
  const started = Date.now();
  const slow = await env.request({ type: "main_frame", url: "/slow", responseHeaders: { "content-type": "text/html" }, chunks: ["a", "b"] });
  assert.deepEqual(slow.got, []);
  await settle(80);
  assert.deepEqual(slow.got, ["a", "b"]);
  assert.ok(Date.now() - started >= 30);

  const other = await firefox();
  await other.tool("get_console_logs");
  const held = await other.request({ type: "main_frame", url: "/held", responseHeaders: { "content-type": "text/html" }, chunks: ["a", "b"] });
  assert.deepEqual(held.got, []);
  other.unload(); // whatever is not written by the end of this call is lost
  assert.deepEqual(held.got, ["a", "b"]);
});

test("what an earlier page or frame says late is not shown under the next site", async () => {
  const env = await firefox();
  await env.tool("get_console_logs");
  const old = env.page;
  const say = (page, text) => page.sendMessage({ type: "AUTODOM_PAGE_LOG", entries: [["Runtime.consoleAPICalled", { type: "log", args: [{ type: "string", value: text }] }]] });
  const next = env.commit("doc-2", { url: `${SITE}/other` });
  await settle();
  await say(old, "same site");
  assert.deepEqual((await logsOf(env)).map((l) => l.text), ["same site"]);
  const other = env.commit("doc-3", { url: "https://bank.test/" });
  await settle();
  await say(old, "secret");
  await say(next, "secret");
  await say(other, "of the new page");
  assert.equal((await logsOf(env)).some((l) => l.text === "secret"), false);
  assert.equal((await logsOf(env)).at(-1).text, "of the new page");
});

test("console messages arrive also when Firefox names the document in only one of two places", async () => {
  for (const idsIn of [["result"], ["sender"], []]) {
    const env = await firefox({ idsIn });
    await env.tool("get_console_logs");
    env.page.eval('console.log("one")');
    assert.deepEqual((await logsOf(env)).map((l) => l.text), ["one"], `IDs in ${idsIn}`);
    const next = env.commit("doc-2", { url: "https://other.test/" });
    await settle(20);
    next.eval('console.log("two")');
    assert.equal((await logsOf(env)).at(-1)?.text, "two", `IDs in ${idsIn}`);
    // Where the message does not name it, nobody can tell whether it is from the page before.
    const { note = "" } = await env.tool("get_console_logs");
    assert.equal(/may be from the page before/.test(note), !idsIn.includes("sender"), `IDs in ${idsIn}: ${note}`);
  }
  const env = await firefox();
  await env.tool("get_console_logs");
  env.page.eval('console.log("one")');
  env.commit("doc-2", { url: "https://other.test/" }).eval('console.log("two")');
  await settle();
  assert.equal((await env.tool("get_console_logs")).note, undefined, "documents are named: nothing to say");
});

test("a page that locks its console: said in the logs, and the rest is still captured", async () => {
  const env = await firefox();
  env.page.eval("Object.freeze(console)");
  const first = await env.tool("get_console_logs");
  assert.equal(first.source, "page", JSON.stringify(first));
  assert.match(first.logs[0]?.text ?? "", /cannot be captured.*locked/);
  assert.equal(first.logs[0].level, "warn");
  env.page.fire("unhandledrejection", { reason: "heard" });
  assert.match((await logsOf(env)).at(-1).text, /heard/);
  assert.equal((await env.tool("get_network_requests")).source, "webrequest");
});

test("a script that fails in the page is an error, not a capture that stays empty", async () => {
  const env = await firefox();
  env.control.slow = async (what) => {
    if (what === "firefox/console-page.js") env.page.eval("Proxy = undefined"); // the page's part throws
  };
  const result = await env.tool("get_console_logs");
  assert.notEqual(result.source, "page", JSON.stringify(result));
  assert.equal(env.page.listening().length, 0);
});

test("a page that does not take the script for its records: an error, and nothing listens on", async () => {
  const env = await firefox();
  const before = env.net.count();
  env.control.slow = async (what) => {
    if (what === "firefox/records-hook.js") throw new Error("no scripts here");
  };
  const result = await env.tool("get_network_requests");
  assert.equal(result.source, "performance-api");
  assert.match(result.note, /no scripts here/);
  assert.deepEqual(env.net.count(), before);
});

test("a capture that is stopped while its hooks go in leaves none behind", async () => {
  const env = await firefox();
  let goOn;
  env.control.slow = (what) => (what === "_startHook" ? new Promise((resolve) => (goOn = resolve)) : null);
  const { AutoDOMFirefoxHooks: hooks } = env.sw.ctx;
  const installing = hooks.install(1, "console").catch(() => {});
  await settle();
  await hooks.remove(1, "console");
  goOn();
  await installing;
  await settle();
  assert.deepEqual([env.page.hooked(), env.page.listening()], [[false, false], []]);
});

// ─── network_rules ──────────────────────────────────────────

const API = "/api/item";
const add = (env, ...rules) => env.tool("network_rules", { action: "add", rules });
const viaXhr = (page, url = API, type = "") => page.eval(`new Promise((done) => {
  const x = new XMLHttpRequest(), seen = [];
  for (const t of ["readystatechange", "loadstart", "progress", "load", "loadend", "error"]) x.addEventListener(t, () => seen.push(t + x.readyState));
  x.open("GET", ${JSON.stringify(url)});
  x.responseType = ${JSON.stringify(type)};
  x.addEventListener("loadend", () => done({ x, seen, status: x.status, statusText: x.statusText, header: x.getResponseHeader("X-Mock"), all: x.getAllResponseHeaders(), response: x.response, url: x.responseURL }));
  x.send();
})`);

test("block, delay and modify work on the request itself", async () => {
  const env = await firefox();
  const added = await add(env,
    { urlPattern: "/block", do: "block" },
    { urlPattern: "/delay", do: "delay", delayMs: 60 },
    { urlPattern: "/modify", do: "modify", setRequestHeaders: { "X-New": "1", accept: "x/y" }, removeRequestHeaders: ["x-old"] });
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.equal(env.page.hooked()[0], false, "no rule needs the page");
  const blocked = await env.request({ url: "/block" });
  assert.deepEqual([blocked.cancelled, blocked.reachedServer], [true, false]);
  const started = Date.now();
  assert.equal((await env.request({ url: "/delay" })).reachedServer, true);
  assert.ok(Date.now() - started >= 55);
  assert.deepEqual((await env.request({ url: "/modify", headers: { Accept: "*/*", "X-Old": "1", Host: "shop.test" } })).headers, { Host: "shop.test", "X-New": "1", accept: "x/y" });
  assert.equal((await env.request({ url: "/else" })).reachedServer, true);
  await env.request({ url: "/__autodom_dialog__?/block" }); // AutoDOM's own: not for the rules
  const { rules } = await env.tool("network_rules", { action: "list" });
  assert.deepEqual(rules.map((r) => r.hits), [1, 1, 1]);
});

test("a recording shows a blocked request with its body and reason, and the headers a rule changed", async () => {
  const env = await firefox();
  await env.tool("har_start", { actions: false });
  await add(env, { urlPattern: "/block", do: "block" }, { urlPattern: "/modify", do: "modify", setRequestHeaders: { "X-New": "1" } });
  await env.request({ url: "/block", method: "POST", headers: { "Content-Type": "application/json" }, requestBody: { raw: [{ bytes: bytes('{"a":1}') }] } });
  await env.request({ url: "/modify" });
  await settle();
  const [blocked, modified] = (await env.tool("har_stop")).har.log.entries;
  assert.deepEqual([blocked._error, blocked.request.postData.text, blocked._autodom.intercept], ["inspector", '{"a":1}', { rule: "r1", do: "block" }]);
  assert.deepEqual(modified.request.headers, [{ name: "X-New", value: "1" }]);
});

test("mock: fetch and XMLHttpRequest get status, headers and body, and no request is made", async () => {
  const env = await firefox();
  await env.tool("har_start", { actions: false });
  await add(env, { urlPattern: "/api/", do: "mock", status: 418, headers: { "X-Mock": "yes" }, json: { mock: [1, "é"] } });
  const { page } = env;
  assert.equal(page.hooked()[0], true);
  const viaFetch = await page.eval(`fetch("/api/item?token=abc#part", { method: "POST", body: "hello", headers: { "x-mine": "1" } })`);
  assert.deepEqual([viaFetch.status, viaFetch.statusText, viaFetch.headers.get("x-mock"), viaFetch.headers.get("content-type"), viaFetch.url], [418, "I'm a teapot", "yes", "application/json", `${SITE}/api/item?token=abc`]);
  assert.deepEqual(await viaFetch.json(), { mock: [1, "é"] });

  const got = await viaXhr(page);
  assert.deepEqual([got.status, got.statusText, got.header, got.response, got.url], [418, "I'm a teapot", "yes", '{"mock":[1,"é"]}', `${SITE}${API}`]);
  assert.equal(got.all, "content-type: application/json\r\nx-mock: yes\r\n");
  assert.deepEqual([...got.seen], ["loadstart1", "readystatechange2", "readystatechange3", "progress3", "readystatechange4", "load4", "loadend4"]);
  const json = await viaXhr(page, API, "json");
  assert.deepEqual(plain(json.response), { mock: [1, "é"] });
  assert.equal(json.x.response, json.x.response, "the same object each time");
  assert.throws(() => json.x.responseText, { name: "InvalidStateError" });
  assert.equal((await viaXhr(page, API, "arraybuffer")).response.byteLength, 17);

  assert.equal(env.net.filters.size, 0);
  const { entries } = (await env.tool("har_stop")).har.log;
  assert.deepEqual(entries.map((e) => [e._resourceType, e.response.status, e.response.content.text, e._autodom.intercept.do]), [
    ["Fetch", 418, '{"mock":[1,"é"]}', "mock"], ...Array(3).fill(["XHR", 418, '{"mock":[1,"é"]}', "mock"]),
  ]);
  assert.equal(entries[0].request.postData.text, "hello");
  assert.match(entries[0].request.url, /token=REDACTED/);
});

test("mock: a body is recorded and masked as that of a real request, or said to be missing", async () => {
  const env = await firefox();
  await env.tool("har_start", { actions: false });
  await add(env, { urlPattern: "/api/", do: "mock" });
  const { page } = env;
  page.eval("var form = () => new URLSearchParams({ user: 'ada', password: 'hunter2' }), data = () => { const d = new FormData(); d.append('password', 'hunter2'); return d; }");
  const xhr = (body, header = "") => page.eval(`new Promise((done) => { const x = new XMLHttpRequest(); x.open("POST", "/api/x"); ${header} x.onloadend = done; x.addEventListener("loadend", done); x.send(${body}); })`);
  await xhr("form()");
  await page.eval('fetch("/api/x", { method: "POST", body: form() })');
  await xhr(`JSON.stringify({ password: "hunter2" })`, 'x.setRequestHeader("content-type", "application/json");');
  await xhr('"plain"');
  await xhr("null");
  const readable = 5;
  await xhr("data()");
  await xhr('new Blob(["password=hunter2"])');
  await page.eval('fetch("/api/x", { method: "POST", body: data() })');
  await page.eval('fetch(new Request("/api/x", { method: "POST", body: form() }))');
  await xhr('"--x\\r\\nhunter2"', 'x.setRequestHeader("Content-Type", "multipart/form-data; boundary=x");');
  await page.eval('fetch(new Request("/api/x", { method: "POST" }))');
  const { entries } = (await env.tool("har_stop")).har.log;
  assert.equal(entries.length, 11);
  const posts = entries.map((e) => e.request.postData);
  assert.deepEqual(posts.slice(0, readable).map((p) => p?.text), ["user=ada&password=REDACTED", "user=ada&password=REDACTED", '{"password":"REDACTED"}', "plain", undefined]);
  assert.match(posts[3].mimeType, /^text\/plain/);
  for (const post of posts.slice(readable, 10)) assert.match(post?.comment ?? "", /not delivered/, JSON.stringify(post));
  assert.equal(posts[10], undefined);
  assert.equal(JSON.stringify(entries).includes("hunter2"), false);
});

test("mock: other addresses, a rule that comes first, and calls of another site", async () => {
  const env = await firefox();
  await add(env,
    { urlPattern: "/api/slow", do: "delay", delayMs: 40 },
    { urlPattern: "*/api/*", do: "mock", status: 503 },
    { urlPattern: "/^https:\\/\\/api\\.test\\//", do: "mock", body: "cross" });
  const { page } = env;
  assert.equal((await page.eval('fetch("/home")')).headers.get("x-from"), "server");
  assert.equal((await page.eval('fetch("/api/slow")')).headers.get("x-from"), "server");
  assert.equal((await page.eval('fetch("/api/x")')).status, 503);
  const cross = await page.eval('fetch("https://api.test/x")');
  assert.deepEqual([await cross.text(), cross.headers.get("access-control-allow-origin")], ["cross", SITE]);
  const { rules } = await env.tool("network_rules");
  assert.deepEqual(rules.map((r) => r.hits), [1, 1, 1], "the delay is counted once, by the request");
  assert.equal(rules.some((r) => r.notDelivered), false);
});

test("mock: any other request is cancelled, and the rule says that it was not delivered", async () => {
  const env = await firefox();
  await add(env, { urlPattern: "/picture", do: "mock", body: "x" });
  const picture = await env.request({ url: "/picture.png", type: "image" });
  assert.deepEqual([picture.cancelled, picture.reachedServer], [true, false]);
  const [rule] = (await env.tool("network_rules")).rules;
  assert.equal(rule.hits, 1);
  assert.match(rule.notDelivered, /^network_rules mock of Image is not possible in Firefox: add-ons can answer only .* was cancelled$/);
  // Not to be taken for a request that a rule blocks.
  await env.tool("get_network_requests");
  await env.request({ url: "/picture.png", type: "image" });
  assert.match((await env.tool("get_network_requests")).requests[0].error, /^not mocked: /);
});

test("mock: abort, a second send and a new open behave like the browser's", async () => {
  const env = await firefox();
  await add(env, { urlPattern: "/api/", do: "mock" });
  const { page } = env;
  await assert.rejects(page.eval('fetch("/api/x", { signal: AbortSignal.abort() })'), { name: "AbortError" });
  // Aborted while it waits for the answer.
  const ask = page.sendMessage;
  let answer;
  page.sendMessage = () => new Promise((resolve) => (answer = resolve));
  page.window.stop = new AbortController();
  const waiting = page.eval('fetch("/api/x", { signal: stop.signal })');
  await settle();
  page.window.stop.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  answer(null);
  await settle();
  assert.equal(env.net.filters.size + (await env.tool("network_rules")).rules[0].hits, 0);
  assert.equal(env.net.made, 0, "and no request is made for it afterwards");
  page.sendMessage = ask;
  const seen = await page.eval(`(async () => {
    const x = new XMLHttpRequest(), seen = [];
    for (const t of ["load", "abort", "loadend"]) x.addEventListener(t, () => seen.push(t));
    x.open("GET", "/api/a"); x.send();
    try { x.send(); } catch (e) { seen.push(e.name); }
    x.abort();
    await new Promise((r) => setTimeout(r, 20));
    x.open("GET", "/api/b"); x.send();
    await new Promise((r) => x.addEventListener("loadend", r));
    x.open("GET", "/api/c");
    return [...seen, x.status, x.readyState];
  })()`);
  assert.deepEqual(plain(seen), ["InvalidStateError", "abort", "loadend", "load", "loadend", 0, 1]);
});

test("times, remove, clear and finish_session end rules, and the page gets its own functions back", async () => {
  const env = await firefox();
  const { page, tool } = env;
  const real = async () => (await page.eval(`fetch("${API}")`)).headers.get("x-from") === "server";
  const before = env.net.count();
  await add(env, { urlPattern: API, do: "mock", times: 1 });
  assert.deepEqual([await real(), await real()], [false, true]);
  await add(env, { id: "m", urlPattern: API, do: "mock" }, { id: "b", urlPattern: "/block", do: "block" });
  assert.equal(await real(), false);
  await tool("network_rules", { action: "remove", ids: ["m", "r1"] });
  assert.equal(await real(), true);
  assert.equal(page.hooked()[0], false, "only the block rule is left");
  assert.equal((await env.request({ url: "/block" })).cancelled, true);
  await tool("network_rules", { action: "clear" });
  assert.equal((await env.request({ url: "/block" })).reachedServer, true);
  // After finish_session the tab is the user's again, and nothing of AutoDOM's is left on it.
  for (const [end, left] of [[() => tool("network_rules", { action: "clear" }), before], [() => tool("finish_session"), []]]) {
    await add(env, { urlPattern: API, do: "mock" });
    assert.equal(await real(), false);
    await end();
    await settle();
    assert.equal(await real(), true);
    assert.deepEqual([env.net.count(), page.hooked()], [left, [false, false]]);
  }
});

test("add on a page that takes no scripts: an error, and nothing is applied; the rules before stay", async () => {
  const env = await firefox();
  const mock = { id: "new", urlPattern: "/new", do: "mock" };
  const before = env.net.count();
  env.control.refuse = "Missing host permission for the tab";
  const { error } = await add(env, mock, { urlPattern: "/block", do: "block" });
  assert.match(error, /takes no scripts.*Nothing was applied/i);
  assert.deepEqual((await env.tool("network_rules")).rules, []);
  assert.deepEqual(env.net.count(), before);
  assert.equal((await env.request({ url: "/block" })).reachedServer, true);

  env.control.refuse = null;
  await add(env, { id: "old", urlPattern: "/old", do: "mock" }, { id: "block", urlPattern: "/block", do: "block" });
  env.control.refuse = "Missing host permission for the tab";
  assert.ok((await add(env, mock)).error);
  assert.deepEqual((await env.tool("network_rules")).rules.map((r) => r.id), ["old", "block"]);
  assert.equal((await env.request({ url: "/new" })).reachedServer, true);
  assert.equal((await env.request({ url: "/block" })).cancelled, true);
  env.control.refuse = null;
  const next = env.commit("doc-2");
  await settle(20);
  assert.equal((await next.eval('fetch("/old")')).headers.get("x-from"), null, "still mocked on the next page");
  assert.equal((await next.eval('fetch("/new")')).headers.get("x-from"), "server");
});

test("after a restart an old mock hook leaves also when the new session has other rules", async () => {
  const before = await firefox();
  await add(before, { urlPattern: "/api/", do: "mock" });
  const { page } = before;
  before.net.forget();
  const after = await firefox({ page });
  await add(after, { urlPattern: "/block", do: "block" });
  assert.equal((await page.eval('fetch("/api/item")')).status, 200);
  await settle();
  assert.equal(page.hooked()[0], false);
});

test("a session that ends while rules are added leaves no rule in the list, and no listener", async () => {
  const env = await firefox();
  await add(env, { id: "old", urlPattern: "/old", do: "block" });
  env.control.slow = async (what) => {
    if (what !== "firefox/mock-hook.js") return;
    env.control.slow = null;
    await env.sw.ctx.AutoDOMFirefoxCdp.detach({ tabId: 1 });
  };
  assert.ok((await add(env, { id: "new", urlPattern: "/new", do: "mock" })).error);
  await settle();
  assert.deepEqual((await env.tool("network_rules")).rules, []);
  assert.equal((await env.request({ url: "/old" })).reachedServer, true);
  assert.equal((await env.request({ url: "/new" })).reachedServer, true);
  assert.equal(env.page.hooked()[0], false);
});

test("clear lets the tab go at once, also when its page is stuck", async () => {
  const env = await firefox({ speed: 20 });
  await add(env, { urlPattern: "/api/", do: "mock" }, { urlPattern: "/slow", do: "delay", delayMs: 9000 });
  const waiting = env.request({ url: "/slow" });
  await settle();
  let isTold = false;
  waiting.then(() => (isTold = true));
  env.control.slow = () => new Promise(() => {}); // no script runs in it any more
  const cleared = env.tool("network_rules", { action: "clear" }).then((result) => ((clearedAfter = isTold), result));
  let clearedAfter;
  await settle(15); // the hook's removal is given up after 50 ms
  assert.equal(isTold, true, "a paused request goes on before that");
  assert.equal(clearedAfter, undefined);
  assert.equal((await env.request({ url: "/api/next", type: "main_frame" })).reachedServer, true, "and the page can be left");
  assert.deepEqual((await cleared).rules, []);
});

test("add on a page that is stuck is an error after a while, and is not applied later", async () => {
  const env = await firefox({ speed: 20 });
  let goOn;
  env.control.slow = () => new Promise((resolve) => (goOn = resolve));
  const { error } = await add(env, { urlPattern: "/api/", do: "mock" });
  assert.match(error, /does not answer.*Nothing was applied/);
  env.control.slow = null;
  goOn();
  await settle(20);
  assert.deepEqual([(await env.tool("network_rules")).rules, env.page.hooked()[0]], [[], false]);
});

test("the replies say what a result means in Firefox, and Chromium's are as they were", async () => {
  const env = await firefox();
  assert.match((await add(env, { urlPattern: "/a", do: "mock" })).note, /until removed.*only the page's own fetch and asynchronous XMLHttpRequest.*cancelled/);
  assert.doesNotMatch((await env.tool("network_rules", { action: "remove", ids: ["r1"] })).note ?? "", /XMLHttpRequest/);
  assert.doesNotMatch((await add(env, { urlPattern: "/a", do: "block" })).note, /XMLHttpRequest/);
  assert.match((await env.tool("get_network_requests")).note, /Capture started.*fetch.*type XHR/);
  assert.doesNotMatch((await env.tool("get_network_requests")).note ?? "", /XHR/);
  await env.request({ url: "/a.png", type: "image" });
  assert.equal((await env.tool("get_network_requests")).note, undefined);
  assert.match((await env.tool("har_start", { actions: false })).hint, /fetch.*type XHR/);
  await env.request({ url: "/call" });
  for (const tool of ["get_network_requests", "har_entries", "wait_for_request"]) {
    assert.match((await env.tool(tool, { urlPattern: "/call", since: "segment", timeout: 100 })).note ?? "", /^In Firefox fetch calls have the type XHR too/, tool);
  }
  const { comment } = (await env.tool("har_stop")).har.log;
  assert.match(comment, /^Recorded by AutoDOM with Firefox's webRequest.* Credentials/);
  assert.doesNotMatch(comment, /DevTools/);
  const chromium = await ready();
  const run = async (name, params = {}) => plain((await chromium.tool(name, params)).result);
  assert.equal((await run("network_rules", { action: "add", rules: [{ urlPattern: "/a", do: "mock" }] })).note, "Rules apply to requests from now on, until removed, cleared, finish_session, or the tab closes.");
  assert.doesNotMatch((await run("get_network_requests")).note, /XHR/);
  assert.doesNotMatch((await run("har_start", { actions: false })).hint, /XHR/);
  assert.match((await run("har_stop")).har.log.comment, /^Recorded by AutoDOM over the DevTools protocol\. Credentials/);
});

test("with access to some websites only, the lists say that requests to others are missing", async () => {
  const MISSING = /only requests to websites that AutoDOM has access to.*requests to other websites are missing here/;
  for (const [siteAccess, isSaid] of [[[`${SITE}/*`], true], [undefined, false]]) {
    const env = await firefox({ siteAccess });
    const said = async (tool, params, field = "note") => assert.equal(MISSING.test((await env.tool(tool, params))[field] ?? ""), isSaid, `${tool} ${siteAccess}`);
    await said("get_network_requests");
    await said("get_network_requests");
    await said("har_start", { actions: false }, "hint");
    await env.request({ url: "/call" });
    await said("wait_for_request", { urlPattern: "/call", since: "segment", timeout: 100 });
    await said("wait_for_request", { urlPattern: "https://api.test/", since: "segment", timeout: 10 });
    await said("har_entries");
    const stopped = await env.tool("har_stop");
    assert.equal(MISSING.test(stopped.note ?? ""), isSaid);
    assert.equal(MISSING.test(stopped.har.log.comment), isSaid);
  }
});

test("with access to some websites only, network_rules say where they do not reach, and refuse a rule that can do nothing", async () => {
  const REACH = /do not reach websites that AutoDOM has no access to.*Allow access to websites/;
  const env = await firefox({ siteAccess: [`${SITE}/*`] });
  const before = env.net.count();
  for (const urlPattern of ["https://api.test/*", "https://api.test:8443/x*", "HTTPS://API.test/*"]) {
    const { error } = await add(env, { urlPattern: "/fine", do: "block" }, { urlPattern, do: "block" });
    assert.match(error ?? "", /^network_rules: AutoDOM has no access to api\.test in Firefox, so the rule for ".*" would do nothing.*Allow access to websites/, urlPattern);
  }
  assert.deepEqual([(await env.tool("network_rules")).rules, env.net.count()], [[], before], "nothing was applied");
  // It is answered in the page, before there is a request. The others can match on the open site.
  for (const rule of [
    { urlPattern: "https://api.test/*", do: "mock" }, { urlPattern: `${SITE}/x`, do: "block" }, { urlPattern: "api.test/x", do: "block" },
    // Without a "*" it can also be in the middle of an address: https://shop.test/proxy/https://api.test/x
    { urlPattern: "https://api.test/x", do: "block" }, { urlPattern: "https://api.te", do: "block" }, { urlPattern: "https://*.test/", do: "block" }, { urlPattern: "/https:\\/\\/api.test\\//", do: "block" },
  ]) {
    const { ok, note } = await add(env, rule);
    assert.equal(ok, true, rule.urlPattern);
    assert.match(note, REACH);
  }
  assert.match((await env.tool("network_rules")).note ?? "", REACH);
  assert.match((await env.tool("network_rules", { action: "remove", ids: ["r1"] })).note ?? "", REACH);
  assert.equal((await env.tool("network_rules", { action: "clear" })).note, undefined);
  const all = await firefox();
  assert.doesNotMatch((await add(all, { urlPattern: "https://api.test/*", do: "block" })).note, REACH);
  assert.equal((await all.tool("network_rules")).note, undefined);
});

test("a request that waits for a rule goes on when the rules end", async () => {
  const env = await firefox();
  await add(env, { urlPattern: "/delay", do: "delay", delayMs: 5000 });
  const waiting = env.request({ url: "/delay" });
  await settle();
  await env.tool("network_rules", { action: "clear" });
  assert.equal((await waiting).reachedServer, true);
});

test("what a rule or a filter cannot do in Firefox is refused by name, and nothing is applied", async () => {
  const env = await firefox();
  const before = env.net.count();
  for (const [rule, what] of [
    [{ urlPattern: "/x", resourceType: "XHR", do: "block" }, "network_rules resourceType XHR"],
    [{ urlPattern: "/x", resourceType: "Fetch", do: "mock" }, "network_rules resourceType Fetch"],
    [{ urlPattern: "/x", resourceType: "Image", do: "mock" }, "network_rules mock of Image"],
    [{ urlPattern: "/x", do: "mock", status: 101 }, "network_rules mock with status 101"],
    ...[301, 302, 303, 307, 308].map((status) => [{ urlPattern: "/x", do: "mock", status, headers: { Location: "/y" } }, `network_rules mock with status ${status}`]),
    [{ urlPattern: "/x", do: "mock", headers: { "set-cookie": "a=1" } }, "network_rules mock with Set-Cookie"],
  ]) {
    const { error } = await add(env, { urlPattern: "/fine", do: "block" }, rule);
    assert.ok(error?.startsWith(`${what} is not possible in Firefox: `) && error.length > what.length + 30, error);
  }
  assert.deepEqual((await env.tool("network_rules")).rules, []);
  assert.deepEqual([env.net.count(), env.page.hooked()], [before, [false, false]]);
  assert.equal((await add(env, { urlPattern: "/x", resourceType: "Image", do: "block" })).ok, true);
  for (const tool of ["har_entries", "wait_for_request"]) {
    assert.match((await env.tool(tool, { resourceType: "Fetch" })).error, new RegExp(`^${tool} resourceType Fetch is not possible in Firefox: \\S`));
  }
});

// ─── Together with emulation ────────────────────────────────

test("a page that is captured, recorded and emulated gets all its text, once and in order, after the hooks", async () => {
  const env = await firefox();
  await env.tool("har_start", { actions: false });
  assert.equal((await env.tool("emulate", { userAgent: "Fake/1" })).success, true);
  let next;
  let early;
  const seen = await env.request({
    type: "main_frame", url: "/next", responseHeaders: { "content-type": "text/html" }, chunks: ["one ", "two ", "three"],
    onChunk: async ({ got }) => {
      if (next) return;
      early = got.length;
      next = env.commit("doc-2");
      await settle(20);
    },
  });
  await settle(20);
  assert.equal(seen.filters.length, 3);
  assert.equal(early, 0, "held until the page is there");
  assert.equal(seen.got.join(""), "one two three");
  assert.equal(seen.headers["User-Agent"], "Fake/1");
  assert.equal(next.hooked()[1], true);
  assert.equal((await env.tool("har_stop")).har.log.entries[0].response.content.text, "one two three");
});

test("an emulated latency longer than a page's text is held does not let the text go before the hooks", async () => {
  const env = await firefox({ speed: 50 });
  await env.tool("get_console_logs");
  await env.tool("emulate", { network: { latencyMs: 5000 } });
  let early;
  const seen = await env.request({
    type: "main_frame", url: "/next", responseHeaders: { "content-type": "text/html" }, chunks: ["text"],
    onChunk: async ({ got }) => {
      early = got.length;
      env.commit("doc-2");
      await settle(20);
    },
  });
  assert.equal(early, 0);
  assert.equal(seen.got.join(""), "text");
});

test("offline comes before the rules, except for a mock; and it is said as in Chromium", async () => {
  const env = await firefox();
  await env.tool("get_network_requests");
  await add(env, { urlPattern: "/block", do: "block" }, { urlPattern: "/mock", do: "mock", status: 418 });
  await env.tool("emulate", { network: "offline" });
  for (const url of ["/plain", "/block"]) assert.equal((await env.request({ url })).cancelled, true);
  assert.equal((await env.page.eval('fetch("/mock")')).status, 418, "no request is needed for it");
  await env.tool("emulate", { reset: true });
  assert.equal((await env.request({ url: "/plain2" })).reachedServer, true);
  assert.equal((await env.request({ url: "/block2" })).reachedServer, false, "the rules stay");
  const { requests } = await env.tool("get_network_requests");
  assert.deepEqual(requests.map((r) => [new URL(r.url).pathname, r.error ?? r.status, r.canceled]), [
    ["/plain", "net::ERR_INTERNET_DISCONNECTED", undefined], ["/block", "net::ERR_INTERNET_DISCONNECTED", undefined], ["/mock", 418, undefined],
    ["/plain2", 200, undefined], ["/block2", "inspector", undefined],
  ]);
});

test("the headers of a rule and of emulation reach the site together, and ending one leaves the other", async () => {
  const env = await firefox();
  const sent = async () => {
    const { headers } = await env.request({ url: "/a", headers: { "User-Agent": "OWN", Accept: "*/*" } });
    return [headers["User-Agent"], headers["x-rule"], headers.Accept];
  };
  await add(env, { urlPattern: "/a", do: "modify", setRequestHeaders: { "x-rule": "1" } });
  await env.tool("emulate", { userAgent: "Fake/1" });
  assert.deepEqual(await sent(), ["Fake/1", "1", "*/*"]);
  await env.tool("network_rules", { action: "clear" });
  await settle();
  assert.deepEqual(await sent(), ["Fake/1", undefined, "*/*"]);
  await add(env, { urlPattern: "/a", do: "modify", setRequestHeaders: { "x-rule": "1" } });
  await env.tool("emulate", { reset: true });
  await settle();
  assert.deepEqual(await sent(), ["OWN", "1", "*/*"]);
});

test("a rule's user agent goes before the emulated one, whichever was set first", async () => {
  for (const first of ["rule", "emulate"]) {
    const env = await firefox();
    const steps = [() => add(env, { urlPattern: "/a", do: "modify", setRequestHeaders: { "User-Agent": "Rule/1" } }), () => env.tool("emulate", { userAgent: "Fake/1" })];
    for (const step of first === "rule" ? steps : steps.reverse()) await step();
    assert.equal((await env.request({ url: "/a", headers: { "User-Agent": "OWN" } })).headers["User-Agent"], "Rule/1", first);
    assert.equal((await env.request({ url: "/b", headers: { "User-Agent": "OWN" } })).headers["User-Agent"], "Fake/1", first);
    await env.tool("network_rules", { action: "clear" });
    assert.equal((await env.request({ url: "/a", headers: { "User-Agent": "OWN" } })).headers["User-Agent"], "Fake/1", first);
  }
});

test("a delay rule and an emulated latency add up, as in Chromium", async () => {
  const env = await firefox();
  await add(env, { urlPattern: "/a", do: "delay", delayMs: 150 });
  await env.tool("emulate", { network: { latencyMs: 150 } });
  const started = Date.now();
  await env.request({ url: "/a" });
  assert.ok(Date.now() - started >= 290, `${Date.now() - started} ms`);
});

test("emulated network conditions start no capture", async () => {
  const env = await firefox();
  const before = env.net.count();
  assert.equal((await env.tool("emulate", { network: { latencyMs: 10 } })).success, true);
  assert.equal(env.page.observing(), 0);
  assert.deepEqual(env.scripts, []);
  const added = env.net.count().filter((name) => !before.splice(before.indexOf(name), before.includes(name) ? 1 : 0).length);
  assert.deepEqual(added, ["onBeforeRequest", "onBeforeSendHeaders", "onErrorOccurred", "onHeadersReceived", "onSendHeaders"]);
});

test("only a script of ours in a web page is heard as a hook", async () => {
  const env = await firefox();
  await env.tool("get_console_logs");
  await add(env, { urlPattern: "/api/", do: "mock" });
  const log = { type: "AUTODOM_PAGE_LOG", entries: [["Log.entryAdded", { entry: { text: "forged" } }]] };
  const ask = { type: "AUTODOM_MOCK_ASK", request: { kind: "Fetch", url: `${SITE}/api/x`, method: "GET", headers: [] } };
  for (const sender of [
    { id: "someone-else", url: SITE, origin: SITE, frameId: 0, tab: { id: 1 } },
    { id: "test", url: "chrome-extension://test/popup/popup.html", origin: SITE, frameId: 0, tab: { id: 1 } },
    { id: "test", url: "chrome-extension://test/sidepanel/index.html" },
  ]) for (const message of [log, ask]) {
    for (const fn of env.sw.chrome.runtime.onMessage.listeners) assert.notEqual(typeof fn(message, sender, () => {})?.then, "function", `${message.type} from ${sender.url}`);
  }
  assert.equal((await logsOf(env)).length, 0);
});
