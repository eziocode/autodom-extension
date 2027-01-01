/**
 * AutoDOM — Debug capture (console + network over CDP)
 *
 * Keeps a per-tab ring buffer of console messages, uncaught exceptions and
 * network requests from debugger (CDP) events, for get_console_logs and
 * get_network_requests. Capture starts the first time either tool runs on
 * a tab and keeps the debugger attached until the tab closes, the user
 * detaches it, or stop() is called — so output that arrives between calls
 * is not lost. Buffers reset when the tab's top-level host changes.
 *
 * The service worker owns attachment (ensureDebugger / detachDebuggerSafe)
 * and passes it in via init(). Exposed as globalThis.AutoDOMDebugCapture.
 */
(function () {
  const MAX_CONSOLE_PER_TAB = 2000;
  const MAX_REQUESTS_PER_TAB = 1000;
  const MAX_TEXT = 4000;
  const MAX_HEADER = 65536;
  const NOT_MASKED = "[address not shown: it could not be masked]";

  // Names whose values are replaced: parameters of an address before it is returned to a
  // caller, and keys, fields and headers in a HAR. These are secret as they stand, whole; some
  // (code, session, key) are only so by themselves.
  const SENSITIVE_PARAM =
    /^(access_?token|id_?token|refresh_?token|token|auth|authorization|api_?key|key|secret|client_secret|password|passwd|pwd|session|sessionid|sid|code|sig|signature|x-amz-signature|x-amz-credential|x-goog-signature)$/i;

  const _tabs = new Map(); // tabId → { host, active, console: [], network: [], byId: Map }
  const _observers = new Set(); // fn(tabId, method, params) for capturing tabs
  let _deps = null;
  let _listening = false;

  // Any other name is judged by its words: accountPassword, csrf_token and user[pin] are secret;
  // passengers and rootPath are not, whatever letters they hold.
  const SECRET_WORD = /^(pwd|secret|otp|totp|cvv|cvc|csc|ssn|jwt)$|password|passwd|passcode|passphrase|otpcode|^otp|otp$/;
  // Secret as a plain value only: "pin": {...} can be a marker on a map, "pass": [...] a list of tests.
  const VALUE_WORD = /^(pass|pin)$|passw|passkey|passhash|pass$|pin$/;
  const SECRET_WORDS = /\b((api|access|private|secret) ?key|card ?number|security ?code|session ?id)\b/;
  const PLAIN_TOKEN = /\b(page|next|continuation|sync) ?token$/;
  // Words that only look like dbpass or mpin.
  const HARMLESS_WORD = /^(bypass|compass|encompass|surpass|trespass|overpass|underpass|spin|topspin|unpin|repin|hairpin|pushpin)$/;

  // "whole": also a list or an object under this name is secret. "value": only a plain value.
  function _secretKind(name) {
    const all = String(name || "");
    const words = (all.length > 1000 ? `${all.slice(0, 500)} ${all.slice(-500)}` : all)
      .replace(/([a-z\d])([A-Z])|([A-Z])([A-Z][a-z])/g, "$1$3 $2$4")
      .toLowerCase()
      .split(/[^\p{L}]+/u)
      .filter(Boolean);
    const text = words.join(" ");
    if (words.some((w) => SECRET_WORD.test(w)) || SECRET_WORDS.test(text) || (text.endsWith("token") && !PLAIN_TOKEN.test(text))) return "whole";
    return words.some((w) => VALUE_WORD.test(w) && !HARMLESS_WORD.test(w)) ? "value" : "";
  }

  const hasSecretWord = (name) => _secretKind(name) !== "";
  const isWholeSecret = (name) => _secretKind(name) === "whole";

  function isSensitiveName(name) {
    return SENSITIVE_PARAM.test(String(name || "")) || hasSecretWord(name);
  }

  // Other recorders (HAR) see the same CDP events for tabs being captured.
  function addObserver(fn) {
    _observers.add(fn);
    return () => _observers.delete(fn);
  }

  function init(deps) {
    _deps = deps;
    if (_listening || !globalThis.AutoDOMBrowser?.cdp?.onEvent) return;
    _listening = true;
    AutoDOMBrowser.cdp.onEvent.addListener(_onEvent);
    AutoDOMBrowser.cdp.onDetach.addListener((source) => {
      const s = source?.tabId != null ? _tabs.get(source.tabId) : null;
      if (s) s.active = false;
    });
    chrome.tabs?.onRemoved?.addListener((tabId) => _tabs.delete(tabId));
    chrome.tabs?.onUpdated?.addListener((tabId, info) => {
      if (info?.url) _noteUrl(tabId, info.url);
    });
  }

  function _hostOf(url) {
    try {
      return new URL(url).host.toLowerCase();
    } catch (_) {
      return "";
    }
  }

  function _state(tabId) {
    let s = _tabs.get(tabId);
    if (!s) {
      s = { host: "", active: false, console: [], network: [], byId: new Map() };
      _tabs.set(tabId, s);
    }
    return s;
  }

  // A new top-level host starts empty buffers: data from the previous site
  // must not be read back under the new site's permission.
  function _noteUrl(tabId, url) {
    const s = _tabs.get(tabId);
    if (!s) return;
    const host = _hostOf(url);
    if (!host || host === s.host) return;
    if (s.host) {
      s.console = [];
      s.network = [];
      s.byId.clear();
    }
    s.host = host;
  }

  function _clip(text) {
    const t = String(text ?? "");
    return t.length > MAX_TEXT ? t.slice(0, MAX_TEXT) + "…" : t;
  }

  function _push(list, item, max) {
    list.push(item);
    if (list.length > max) list.splice(0, list.length - max);
  }

  function decodeParam(raw) {
    return /[%+]/.test(raw) ? new URLSearchParams("v=" + raw.replace(/&/g, "%26")).get("v") : raw;
  }

  // A page decides how long an address is and what it nests, so both are bounded before anything
  // is read, and a login that the cut splits is hidden.
  function _cut(text, max) {
    if (text.length <= max) return text;
    return text.slice(0, max).replace(/[\ud800-\udbff]$/, "").replace(/:\/\/[^\s/?#"<>]*$/, "://REDACTED");
  }

  // Does a parameter with a secret name stand in this text, however often it is encoded? Yes when it is
  // encoded too often to tell.
  function _namesParam(text) {
    let plain = text;
    for (let i = 0; i < 10; i++) {
      for (const m of plain.matchAll(/[?&#]([^=&#?\s"'<>]{1,100})=/g)) if (isSensitiveName(decodeParam(m[1]))) return true;
      const next = decodeParam(plain);
      if (next === plain) return false;
      plain = next;
    }
    return true;
  }

  // Secret parameters in place, also in an address that is the value of a parameter, three deep;
  // below that a value that still names a secret goes whole.
  function _redactIn(text, depth) {
    const param = (all, sep, name, rest, at, whole) => {
      // Before a space or the end, ; , and ' belong to the header the address stands in.
      let end = rest.length;
      if (/^\s?$/.test(whole.charAt(at + all.length))) while (end && ";,'".includes(rest[end - 1])) end--;
      const value = rest.slice(0, end);
      const put = (safe) => `${sep}${name}=${safe}${rest.slice(end)}`;
      if (isSensitiveName(decodeParam(name))) return put("REDACTED");
      if (depth === 3) return _namesParam(value) ? put("REDACTED") : all;
      // As it stands first: decoded, a %26 inside a secret would end it.
      const raw = /[?#]/.test(value) ? _redactIn(value, depth + 1) : value;
      const plain = decodeParam(raw);
      const safe = plain !== raw && /[?#]|\/\//.test(plain) ? _redactIn(plain, depth + 1) : plain;
      return put(safe === plain ? raw : encodeURIComponent(safe));
    };
    return text
      .replace(/(?<=[a-z\d+.-]:)\/\/[^\s/?#"<>]*@/gi, (all) => (/^\/\/(REDACTED)?(:REDACTED)?@$/.test(all) ? all : "//REDACTED@"))
      .replace(/(?<=^|[\s"'=])\/\/[^\s/?#"<>:@]*:[^\s/?#"<>]*@/g, "//REDACTED@")
      // In a hash a value may hold another "#".
      .replace(/#[^\s"<>]*/g, (hash) => hash.replace(/([?&#])([^=&#?\s"'<>]{1,100})=([^&\s"<>]*)/g, param))
      .replace(/([?&#])([^=&#?\s"'<>]{1,100})=([^&#\s"<>]*)/g, param);
  }

  // For any text with an address in it: a header, a relative address, a hash route.
  function redactAddresses(text) {
    try {
      return _redactIn(text.length > MAX_HEADER ? `${_cut(text, MAX_HEADER)}…` : text, 0);
    } catch (_) {
      return NOT_MASKED;
    }
  }

  // Never throws: whoever notes an address must not lose the request over it.
  function redactUrl(url) {
    try {
      const whole = String(url ?? "");
      const text = _cut(whole, MAX_TEXT);
      const safe = _redactUrl(text);
      return text === whole ? _clip(safe) : `${safe.slice(0, MAX_TEXT)}…`;
    } catch (_) {
      return NOT_MASKED;
    }
  }

  function _redactUrl(url) {
    let u;
    try {
      u = new URL(url);
    } catch (_) {
      return _redactIn(url, 0);
    }
    if (u.username || u.password) {
      u.username = u.username ? "REDACTED" : "";
      u.password = u.password ? "REDACTED" : "";
    }
    for (const key of [...u.searchParams.keys()]) {
      if (SENSITIVE_PARAM.test(key)) u.searchParams.set(key, "REDACTED");
    }
    return _redactIn(u.toString(), 0);
  }

  function _remoteObjectText(arg) {
    if (!arg) return "";
    if (arg.value !== undefined) {
      return typeof arg.value === "string" ? arg.value : JSON.stringify(arg.value);
    }
    if (arg.unserializableValue) return arg.unserializableValue;
    return arg.description || arg.type || "";
  }

  function _frames(stackTrace) {
    return (stackTrace?.callFrames || [])
      .slice(0, 10)
      .map((f) => `    at ${f.functionName || "<anonymous>"} (${redactUrl(f.url)}:${f.lineNumber + 1}:${f.columnNumber + 1})`)
      .join("\n");
  }

  function _onEvent(source, method, params) {
    const tabId = source?.tabId;
    if (tabId == null) return;
    const s = _tabs.get(tabId);
    if (!s || !s.active) return;
    for (const fn of _observers) {
      try {
        fn(tabId, method, params);
      } catch (_) {}
    }

    switch (method) {
      case "Runtime.consoleAPICalled": {
        const frame = params.stackTrace?.callFrames?.[0];
        _push(s.console, {
          level: params.type === "warning" ? "warn" : params.type || "log",
          text: _clip((params.args || []).map(_remoteObjectText).join(" ")),
          ts: params.timestamp ? Math.round(params.timestamp) : Date.now(),
          url: frame?.url ? redactUrl(frame.url) : undefined,
          line: frame ? frame.lineNumber + 1 : undefined,
          column: frame ? frame.columnNumber + 1 : undefined,
        }, MAX_CONSOLE_PER_TAB);
        break;
      }
      case "Runtime.exceptionThrown": {
        const d = params.exceptionDetails || {};
        _push(s.console, {
          level: "exception",
          text: _clip(d.exception?.description || d.text || "Uncaught exception"),
          ts: params.timestamp ? Math.round(params.timestamp) : Date.now(),
          url: d.url ? redactUrl(d.url) : undefined,
          line: d.lineNumber != null ? d.lineNumber + 1 : undefined,
          column: d.columnNumber != null ? d.columnNumber + 1 : undefined,
          stack: _frames(d.stackTrace) || undefined,
        }, MAX_CONSOLE_PER_TAB);
        break;
      }
      case "Log.entryAdded": {
        // Browser-side messages (CSP violations, failed loads, deprecations)
        // that never pass through console.*.
        const e = params.entry || {};
        _push(s.console, {
          level: e.level === "warning" ? "warn" : e.level || "info",
          source: e.source,
          text: _clip(e.text),
          ts: e.timestamp ? Math.round(e.timestamp) : Date.now(),
          url: e.url ? redactUrl(e.url) : undefined,
          line: e.lineNumber != null ? e.lineNumber + 1 : undefined,
        }, MAX_CONSOLE_PER_TAB);
        break;
      }
      case "Network.requestWillBeSent": {
        const req = {
          requestId: params.requestId,
          method: params.request?.method || "GET",
          url: redactUrl(params.request?.url || ""),
          type: params.type || "Other",
          startedAt: params.wallTime ? Math.round(params.wallTime * 1000) : Date.now(),
          _t0: params.timestamp,
          status: null,
        };
        const prev = s.byId.get(params.requestId);
        if (prev && params.redirectResponse) {
          // A redirect reuses the requestId: close out the hop that redirected.
          prev.status = params.redirectResponse.status;
          prev.redirectedTo = req.url;
          s.byId.delete(params.requestId);
        }
        _push(s.network, req, MAX_REQUESTS_PER_TAB);
        s.byId.set(params.requestId, req);
        if (s.byId.size > MAX_REQUESTS_PER_TAB * 2) {
          const live = new Set(s.network);
          for (const [id, r] of s.byId) if (!live.has(r)) s.byId.delete(id);
        }
        break;
      }
      case "Network.responseReceived": {
        const req = s.byId.get(params.requestId);
        if (!req) break;
        req.status = params.response?.status ?? null;
        req.statusText = params.response?.statusText || undefined;
        req.mimeType = params.response?.mimeType || undefined;
        req.uncertain = params.response?.uncertain; // Firefox: it may have failed, and why
        req.fromCache = params.response?.fromDiskCache || params.response?.fromServiceWorker || undefined;
        break;
      }
      case "Network.loadingFinished": {
        const req = s.byId.get(params.requestId);
        if (!req) break;
        req.bytes = params.encodedDataLength;
        if (req._t0 != null) req.durationMs = Math.round((params.timestamp - req._t0) * 1000);
        s.byId.delete(params.requestId);
        break;
      }
      case "Network.loadingFailed": {
        const req = s.byId.get(params.requestId);
        if (!req) break;
        req.failed = true;
        req.error = params.blockedReason || params.corsErrorStatus?.corsError || params.errorText || "failed";
        if (params.canceled) req.canceled = true;
        if (req._t0 != null) req.durationMs = Math.round((params.timestamp - req._t0) * 1000);
        s.byId.delete(params.requestId);
        break;
      }
      default:
        break;
    }
  }

  // Attach (if needed) and enable the domains. Returns { started } where
  // started is true only on the call that turned capture on.
  async function start(tabId, tabUrl) {
    if (!_deps) throw new Error("debug capture not initialised");
    const s = _state(tabId);
    if (s.active) return { started: false };
    await _deps.ensureDebugger(tabId);
    if (!s.host && tabUrl) s.host = _hostOf(tabUrl);
    s.active = true;
    try {
      const send = (m, p) => _deps.sendCommand(tabId, m, p);
      await send("Runtime.enable");
      await send("Log.enable").catch(() => {});
      await send("Network.enable", { maxPostDataSize: 0 });
    } catch (err) {
      s.active = false;
      throw err;
    }
    return { started: true };
  }

  async function stop(tabId) {
    const s = _tabs.get(tabId);
    if (!s) return;
    s.active = false;
    // The session may stay, for others on this tab. Network.disable would also end what they
    // emulate with it, such as throttling. Nothing is waited for: a page that shows a dialog
    // answers only after it.
    const domains = ["Runtime", "Log", ...(_deps?.emulatesNetwork?.(tabId) ? [] : ["Network"])];
    for (const domain of domains) Promise.resolve(_deps?.sendCommand(tabId, `${domain}.disable`)).catch(() => {});
    await _deps?.detach?.(tabId);
  }

  // What was captured so far is not for whoever has the tab next. A capture that
  // goes on starts empty.
  function forget(tabId) {
    const s = _tabs.get(tabId);
    if (!s) return;
    if (!s.active) _tabs.delete(tabId);
    else Object.assign(s, { console: [], network: [], byId: new Map() });
  }

  function isActive(tabId) {
    return !!_tabs.get(tabId)?.active;
  }

  function _matcher(pattern) {
    if (!pattern) return null;
    try {
      const re = new RegExp(pattern, "i");
      return (text) => re.test(text);
    } catch (_) {
      const p = String(pattern).toLowerCase();
      return (text) => String(text).toLowerCase().includes(p);
    }
  }

  const ERROR_LEVELS = new Set(["error", "exception", "assert"]);

  function getConsole(tabId, { pattern, level, onlyErrors, limit = 100, clear = false } = {}) {
    const s = _tabs.get(tabId);
    const all = s ? s.console : [];
    const match = _matcher(pattern);
    const wantLevel = level ? String(level).toLowerCase() : null;
    const filtered = all.filter((m) => {
      if (onlyErrors && !ERROR_LEVELS.has(m.level)) return false;
      if (wantLevel && m.level !== wantLevel && !(wantLevel === "warning" && m.level === "warn")) return false;
      if (match && !match(m.text)) return false;
      return true;
    });
    if (clear && s) s.console = [];
    const n = Math.max(1, Math.min(Number(limit) || 100, MAX_CONSOLE_PER_TAB));
    return { messages: filtered.slice(-n), total: filtered.length, truncated: filtered.length > n };
  }

  function getNetwork(tabId, { urlPattern, failedOnly, limit = 100, clear = false } = {}) {
    const s = _tabs.get(tabId);
    const all = s ? s.network : [];
    const p = urlPattern ? String(urlPattern).toLowerCase() : "";
    const filtered = all.filter((r) => {
      if (p && !r.url.toLowerCase().includes(p)) return false;
      if (failedOnly && !(r.failed || r.uncertain || (r.status != null && r.status >= 400))) return false;
      return true;
    });
    if (clear && s) {
      s.network = [];
      s.byId.clear();
    }
    const n = Math.max(1, Math.min(Number(limit) || 100, MAX_REQUESTS_PER_TAB));
    const requests = filtered.slice(-n).map(({ _t0, ...r }) => ({
      ...r,
      status: r.status ?? (r.failed ? "failed" : "pending"),
    }));
    return { requests, total: filtered.length, truncated: filtered.length > n };
  }

  globalThis.AutoDOMDebugCapture = {
    init,
    start,
    stop,
    forget,
    isActive,
    getConsole,
    getNetwork,
    redactUrl,
    redactAddresses,
    decodeParam,
    isSensitiveName,
    hasSecretWord,
    isWholeSecret,
    addObserver,
    _onEvent,
    _noteUrl,
    _state,
    MAX_CONSOLE_PER_TAB,
    MAX_REQUESTS_PER_TAB,
  };
})();
