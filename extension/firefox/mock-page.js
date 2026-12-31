/**
 * AutoDOM — the part of mock-hook.js that runs as code of the page
 *
 * It wraps fetch and the methods and properties of XMLHttpRequest that a mocked answer
 * needs. When the add-on is gone they only do what the browser's do (see dialog-page.js).
 *
 * Not mocked here: a synchronous XMLHttpRequest, and requests made in a worker. They
 * reach fetch-domain.js as real requests, which cancels them.
 */
(() => {
  "use strict";

  const LINK = "__autodomMockLink"; // left by mock-hook.js, which runs first
  const link = window[LINK];
  if (!link) return;
  delete window[LINK];

  // Kept now: the page may replace them later.
  const { Blob, Document, DOMException, DOMParser, FormData, Promise, ProgressEvent, Request, Response, String, TextDecoder, Uint8Array, URL, URLSearchParams } = window;
  const { parse, stringify } = JSON;
  const { apply, construct } = Reflect;
  const { getOwnPropertyDescriptor } = Object;
  const { defineProperty } = Reflect; // false, not an error, where the page has locked something
  const { blob, clone } = Request.prototype;
  const { dispatchEvent } = EventTarget.prototype;
  const xhr = XMLHttpRequest.prototype;

  // ─── The wrappers ───────────────────────────────────────────

  const wrapped = []; // { object, name, key, own, ours }: descriptors, which differ in `key`

  // handler(browserFunction, self, args) stands in for a method, or for reading a property.
  function wrap(object, name, handler) {
    const own = getOwnPropertyDescriptor(object, name);
    const key = own?.get ? "get" : "value";
    if (typeof own?.[key] !== "function" || !own.configurable) return;
    const ours = { ...own, [key]: new Proxy(own[key], { __proto__: null, apply: handler }) };
    wrapped.push({ object, name, key, own, ours });
  }

  // on: wrappers in place. What the page has put there since stays.
  function place(on) {
    for (const { object, name, key, own, ours } of wrapped) {
      const [from, to] = on ? [own, ours] : [ours, own];
      if (getOwnPropertyDescriptor(object, name)?.[key] === from[key]) defineProperty(object, name, to);
    }
  }

  const hook = link(place);

  function couldMatch(url) {
    try {
      return hook.couldMatch(url);
    } catch {
      return false; // the hook is dead
    }
  }
  // done(answer): { status, statusText, headers: [[name, value]], body: base64 }, or null.
  function ask(kind, url, method, headers, { text = null, exists }, done) {
    try {
      hook.ask(kind, url, method, stringify(headers), text, exists, done);
    } catch {
      done(null);
    }
  }
  // What the page sends, for the recording. Only texts are read; of others it is said that
  // there is one.
  function sentBody(body) {
    if (body === null || body === undefined) return { exists: false };
    return typeof body === "string" || body instanceof URLSearchParams ? { exists: true, text: String(body) } : { exists: true };
  }
  // The content type that XMLHttpRequest adds. The recording masks passwords by it.
  function impliedType(body) {
    if (typeof body === "string") return "text/plain;charset=UTF-8";
    if (body instanceof URLSearchParams) return "application/x-www-form-urlencoded;charset=UTF-8";
    if (body instanceof FormData) return "multipart/form-data";
    if (body instanceof Blob) return body.type;
    return body instanceof Document ? `${body.contentType};charset=UTF-8` : "";
  }
  const takesNoBody = (method) => method === "GET" || method === "HEAD";
  const bytesOf = (answer) => Uint8Array.fromBase64(answer.body);

  // ─── fetch ──────────────────────────────────────────────────

  function toResponse(url, answer) {
    const { status, statusText, headers } = answer;
    const body = [204, 205, 304].includes(status) ? null : bytesOf(answer);
    const response = new Response(body, { status, statusText, headers });
    defineProperty(response, "url", { value: url.split("#")[0], configurable: true });
    return response;
  }

  wrap(window, "fetch", (target, self, args) => {
    let url = null;
    try {
      const [input] = args;
      if (typeof input === "string" || input instanceof URL) url = new URL(input, document.baseURI).href;
      else if (input instanceof Request) url = input.url;
    } catch {}
    if (url === null || !couldMatch(url)) return apply(target, self, args);
    // As fetch does it: a wrong argument is a rejected promise, and a body is taken now.
    let request;
    let sent;
    let look = null; // for the body inside a Request
    try {
      sent = sentBody(args[1]?.body);
      request = construct(Request, args);
      if (!sent.exists && args[0] instanceof Request && !takesNoBody(request.method)) look = apply(blob, apply(clone, request, []), []);
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise((resolve, reject) => {
      const { signal } = request;
      const abort = () => reject(signal.reason);
      if (signal.aborted) return abort();
      signal.addEventListener("abort", abort, { once: true });
      const start = () => {
        if (signal.aborted) return;
        ask("Fetch", request.url, request.method, [...request.headers], sent, (answer) => {
          signal.removeEventListener("abort", abort);
          if (signal.aborted) return;
          try {
            resolve(answer ? toResponse(request.url, answer) : apply(target, self, [request]));
          } catch (error) {
            reject(error);
          }
        });
      };
      if (!look) return start();
      look.then(({ size }) => (sent = { exists: size > 0 }), () => (sent = { exists: true })).then(start);
    });
  });

  // ─── XMLHttpRequest ─────────────────────────────────────────

  // xhr -> { method, url, async, headers, waiting, answer, state, … } since its last open()
  const calls = new WeakMap();
  const invalid = () => new DOMException("An attempt was made to use an object that is not, or is no longer, usable", "InvalidStateError");

  function fire(self, type, size) {
    const event = size === undefined ? new Event(type) : new ProgressEvent(type, { lengthComputable: true, loaded: size, total: size });
    apply(dispatchEvent, self, [event]);
  }

  // The events and states of a real one. A listener may open it again or abort it.
  function deliver(self, call, answer) {
    const bytes = bytesOf(answer);
    const steps = [
      [1, "loadstart", 0],
      [2, "readystatechange"],
      [3, "readystatechange"],
      [3, "progress", bytes.length],
      [4, "readystatechange"],
      [4, "load", bytes.length],
      [4, "loadend", bytes.length],
    ];
    Object.assign(call, { answer, bytes, state: 1 });
    for (const [state, type, size] of steps) {
      if (calls.get(self) !== call) return;
      call.state = state;
      fire(self, type, size);
    }
  }

  wrap(xhr, "open", (target, self, args) => {
    const result = apply(target, self, args);
    try {
      const url = new URL(args[1], document.baseURI).href;
      calls.set(self, { method: String(args[0]).toUpperCase(), url, async: args.length < 3 || Boolean(args[2]), headers: [] });
    } catch {
      calls.delete(self);
    }
    return result;
  });
  wrap(xhr, "setRequestHeader", (target, self, args) => {
    apply(target, self, args);
    calls.get(self)?.headers.push([String(args[0]), String(args[1])]);
  });
  wrap(xhr, "send", (target, self, args) => {
    const call = calls.get(self);
    if (call?.waiting || call?.answer) throw invalid();
    if (!call?.async || !couldMatch(call.url)) return apply(target, self, args);
    call.waiting = true;
    const [body] = takesNoBody(call.method) ? [] : args;
    const type = call.headers.some(([name]) => name.toLowerCase() === "content-type") ? "" : impliedType(body);
    const headers = type ? [...call.headers, ["Content-Type", type]] : call.headers;
    ask("XHR", call.url, call.method, headers, sentBody(body), (answer) => {
      if (calls.get(self) !== call) return;
      call.waiting = false;
      if (answer) deliver(self, call, answer);
      else {
        calls.delete(self); // the browser's own from here on
        apply(target, self, args);
      }
    });
  });
  wrap(xhr, "abort", (target, self, args) => {
    const call = calls.get(self);
    const running = call?.waiting || (call?.answer && call.state < 4);
    if (call?.waiting || call?.answer) calls.delete(self);
    apply(target, self, args);
    if (running) for (const type of ["abort", "loadend"]) fire(self, type, 0);
  });

  // The value of a header, or null. Several of one name are joined.
  function header(call, name) {
    const values = call.answer.headers.filter(([other]) => other.toLowerCase() === name.toLowerCase()).map(([, value]) => value);
    return values.length ? values.join(", ") : null;
  }
  const mimeOf = (call) => header(call, "content-type") || "text/xml";
  function text(call) {
    if (call.text !== undefined) return call.text;
    const charset = /charset="?([^";\s]+)/i.exec(mimeOf(call))?.[1];
    let decoder;
    try {
      decoder = new TextDecoder(charset);
    } catch {
      decoder = new TextDecoder();
    }
    return (call.text = decoder.decode(call.bytes));
  }
  const parsed = (call, type) => new DOMParser().parseFromString(text(call), type);
  const MAKE = {
    __proto__: null,
    json(call) {
      try {
        return parse(text(call));
      } catch {
        return null;
      }
    },
    arraybuffer: (call) => call.bytes.slice().buffer,
    blob: (call) => new Blob([call.bytes], { type: mimeOf(call) }),
    document: (call) => (/html/i.test(mimeOf(call)) ? parsed(call, "text/html") : /xml/i.test(mimeOf(call)) ? parsed(call, "text/xml") : null),
  };
  // The same object each time it is read.
  function made(call, type) {
    if (call.state < 4) return null;
    call.made ??= { value: MAKE[type](call) };
    return call.made.value;
  }
  const isText = (self) => self.responseType === "" || self.responseType === "text";

  const READ = {
    readyState: (call) => call.state,
    status: (call) => (call.state < 2 ? 0 : call.answer.status),
    statusText: (call) => (call.state < 2 ? "" : call.answer.statusText),
    responseURL: (call) => (call.state < 2 ? "" : call.url.split("#")[0]),
    response: (call, self) => (isText(self) ? READ.responseText(call, self) : made(call, self.responseType)),
    responseText(call, self) {
      if (!isText(self)) throw invalid();
      return call.state < 3 ? "" : text(call);
    },
    responseXML(call, self) {
      if (self.responseType !== "" && self.responseType !== "document") throw invalid();
      return self.responseType === "" && /html/i.test(mimeOf(call)) ? null : made(call, "document");
    },
    getResponseHeader: (call, _, [name]) => (call.state < 2 ? null : header(call, String(name))),
    getAllResponseHeaders(call) {
      if (call.state < 2) return "";
      const names = [...new Set(call.answer.headers.map(([name]) => name.toLowerCase()))].sort();
      return names.map((name) => `${name}: ${header(call, name)}\r\n`).join("");
    },
  };
  for (const name in READ) {
    wrap(xhr, name, (target, self, args) => {
      const call = calls.get(self);
      return call?.answer ? READ[name](call, self, args) : apply(target, self, args);
    });
  }

  place(true);
})();
//# sourceURL=mock
