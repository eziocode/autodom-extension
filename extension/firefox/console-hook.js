/**
 * AutoDOM — what a page writes to the console, in Firefox
 *
 * console-page.js wraps the page's console methods and tells this file, in the add-on's
 * own world, each call. Uncaught errors, unhandled rejections and policy violations are
 * heard here directly. All of it goes to page-hooks.js as the events that
 * chrome.debugger sends.
 *
 * A value is described the way Chromium does ("Object", "Array(3)", an error with its
 * stack), and only from what can be read without running code of the page.
 */
(function () {
  "use strict";

  const hooks = (window.__autodomHooks ??= {}); // on the add-on's view of the window
  if (hooks.console) return;

  const LINK = "__autodomConsoleLink";
  const MAX_TEXT = 4001; // debug-capture.js keeps 4000 and marks what was longer
  const MAX_QUEUE = 2000; // and as many messages per tab
  const page = window.wrappedJSObject;
  let active = false;
  let place = null; // of console-page.js

  // ─── To the background page ─────────────────────────────────

  const queue = []; // [method, params], or a function that returns one or null
  const { port1, port2 } = new MessageChannel(); // a task of its own, also in a hidden tab
  port1.onmessage = flush;

  function send(entry) {
    if (!active) return;
    if (queue.length >= MAX_QUEUE) queue.shift();
    if (queue.push(entry) === 1) port2.postMessage(0);
  }

  function flush() {
    const entries = queue.splice(0).map((entry) => (typeof entry === "function" ? entry() : entry)).filter(Boolean);
    if (!entries.length) return;
    try {
      // false: the background page has been restarted and captures nothing here.
      chrome.runtime.sendMessage({ type: "AUTODOM_PAGE_LOG", entries }).then((known) => {
        if (known !== false) return;
        hooks.console.stop();
        hooks.records?.stop();
      }, () => {});
    } catch (_) {} // the add-on or the frame is gone
  }

  // ─── Values and stacks ──────────────────────────────────────

  const cut = (text) => (text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text);

  // "fn@https://site/app.js:3:14" per line, without the frames of the add-on.
  function framesOf(stack) {
    const frames = [];
    for (const line of String(stack || "").split("\n")) {
      const [, name, url, row, column] = /^(.*?)@(.*):(\d+):(\d+)$/.exec(line) || [];
      if (!url || url === "console" || url.startsWith("moz-extension:")) continue;
      frames.push({ functionName: name.replace(/^.*\*/, ""), url: url.replace(/ line \d+ > .*$/, ""), lineNumber: row - 1, columnNumber: column - 1 });
      if (frames.length === 10) break;
    }
    return frames;
  }

  function errorText(error) {
    // A class of the page sets its name as a value of the object.
    const own = Object.getOwnPropertyDescriptor(error.wrappedJSObject ?? error, "name")?.value;
    const name = typeof own === "string" ? own : String(error.name || "Error");
    const message = String(error.message ?? "");
    const lines = framesOf(error.stack).map((f) => `\n    at ${f.functionName || "<anonymous>"} (${f.url}:${f.lineNumber + 1}:${f.columnNumber + 1})`);
    return (message ? `${name}: ${message}` : name) + lines.join("");
  }

  function describe(value) {
    if (typeof value === "function") return Function.prototype.toString.call(value.wrappedJSObject ?? value);
    if (Error.isError(value)) return errorText(value);
    if (Array.isArray(value)) return `Array(${value.length})`;
    if (value instanceof Element) return value.localName + (value.id && `#${value.id}`) + [...value.classList].map((name) => `.${name}`).join("");
    const kind = Object.prototype.toString.call(value).slice(8, -1);
    return kind === "Date" || kind === "RegExp" ? String(value) : kind;
  }

  // The protocol's RemoteObject.
  function remote(value) {
    const type = typeof value;
    if (value === null) return { type: "object", subtype: "null", value };
    if (type === "undefined") return { type };
    if (type === "string") return { type, value: cut(value) };
    if (type === "boolean") return { type, value };
    if (type === "number") return Number.isFinite(value) && !Object.is(value, -0) ? { type, value } : { type, unserializableValue: Object.is(value, -0) ? "-0" : String(value) };
    if (type === "bigint") return { type, unserializableValue: `${value}n` };
    if (type === "symbol") return { type, description: String(value) };
    let description = type === "function" ? "function" : "Object";
    try {
      description = cut(describe(value));
    } catch (_) {} // not readable from here
    return { type, description };
  }

  // ─── console.* ──────────────────────────────────────────────

  const counts = new Map();
  const timers = new Map();
  const labelOf = (args) => (args[0] === undefined || (typeof args[0] === "object" && args[0]) ? "default" : String(args[0]));
  const said = (type, args) =>
    send(["Runtime.consoleAPICalled", { type, args: args.map(remote), timestamp: Date.now(), stackTrace: { callFrames: framesOf(new Error().stack) } }]);
  const as = (type) => (...args) => said(type, args);
  // Chromium names the method when there is nothing else to show.
  const named = (type, name) => (...args) => said(type, args.length ? args : [`console.${name}`]);
  const elapsed = (type, keep) => (...args) => {
    const label = labelOf(args);
    if (!timers.has(label)) return;
    said(type, [`${label}: ${performance.now() - timers.get(label)} ms`, ...args.slice(1)]);
    if (!keep) timers.delete(label);
  };

  const METHODS = {
    log: as("log"),
    info: as("info"),
    debug: as("debug"),
    warn: as("warning"),
    error: as("error"),
    dir: as("dir"),
    dirxml: as("dirxml"),
    table: as("table"),
    trace: named("trace", "trace"),
    clear: named("clear", "clear"),
    group: named("startGroup", "group"),
    groupCollapsed: named("startGroupCollapsed", "groupCollapsed"),
    groupEnd: named("endGroup", "groupEnd"),
    assert: (ok, ...args) => void (ok || said("assert", args.length ? args : ["console.assert"])),
    count(...args) {
      const label = labelOf(args);
      counts.set(label, (counts.get(label) || 0) + 1);
      said("count", [`${label}: ${counts.get(label)}`]);
    },
    countReset: (...args) => void counts.delete(labelOf(args)),
    time: (...args) => void (timers.has(labelOf(args)) || timers.set(labelOf(args), performance.now())),
    timeLog: elapsed("log", true),
    timeEnd: elapsed("timeEnd", false),
  };

  // ─── Errors and policy violations ───────────────────────────

  function thrown(text, value, { url, lineNumber, columnNumber, callFrames }) {
    const exception = remote(value);
    // As in Chromium the text of an error is its description, and other values have none.
    const said = exception.description === undefined ? ` ${value}` : "";
    return ["Runtime.exceptionThrown", { timestamp: Date.now(), exceptionDetails: { text: text + said, url, lineNumber, columnNumber, exception, stackTrace: { callFrames } } }];
  }
  // One that a listener of the page has handled is not written to the console.
  const unlessHandled = (e, entry) => send(() => (e.defaultPrevented ? null : entry));

  const LISTENERS = {
    error(e) {
      if (!(e instanceof ErrorEvent)) return; // a picture or script that did not load
      const callFrames = framesOf(e.error?.stack);
      const at = { url: e.filename, lineNumber: e.lineno - 1, columnNumber: e.colno - 1, callFrames };
      // A script of another site gives only "Script error."
      unlessHandled(e, thrown("Uncaught", e.error ?? e.message, at));
    },
    unhandledrejection(e) {
      const callFrames = framesOf(e.reason?.stack);
      unlessHandled(e, thrown("Uncaught (in promise)", e.reason, { ...callFrames[0], callFrames }));
    },
    securitypolicyviolation(e) {
      const directive = e.originalPolicy.split(";").map((part) => part.trim()).find((part) => part.split(/\s/)[0] === e.effectiveDirective) || e.effectiveDirective;
      const what = { inline: "run inline code", eval: "run text as code" }[e.blockedURI] || `load '${e.blockedURI}'`;
      const text = `${e.disposition === "report" ? "[Report Only] " : ""}Refused to ${what} because it violates the following Content Security Policy directive: "${directive}".`;
      send(["Log.entryAdded", { entry: { source: "security", level: "error", text: cut(text), timestamp: Date.now(), url: e.sourceFile || e.documentURI, ...(e.lineNumber && { lineNumber: e.lineNumber - 1 }) } }]);
    },
    pagehide: flush,
  };

  // ─── On and off ─────────────────────────────────────────────

  hooks.console = {
    start() {
      active = true;
      for (const [type, listener] of Object.entries(LISTENERS)) addEventListener(type, listener, true);
      if (place) return place(true);
      const link = (pagePlace) => {
        place = pagePlace;
        return cloneInto(METHODS, page, { cloneFunctions: true });
      };
      exportFunction(link, page, { defineAs: LINK });
    },
    stop() {
      active = false; // for a function the page has saved
      for (const [type, listener] of Object.entries(LISTENERS)) removeEventListener(type, listener, true);
      place?.(false);
    },
  };
})();
