/**
 * AutoDOM — HAR recorder
 *
 * Builds a HAR 1.2 log for one tab from the CDP Network/Page events that
 * debug-capture.js receives, while the user or the agent works in the tab.
 *
 * Made for API testing: a recording can be split into named segments (one
 * per test case), and every entry carries `_autodom` with its segment and
 * the AutoDOM tool call that was running or had just finished when the
 * request started. The user's own clicks, typing and navigations (from the
 * workflow recorder) are attached as log._userActions, and each entry names
 * the one that most likely triggered it (entry._triggeredBy).
 *
 * Headers and cookies are the ones that went over the wire (ExtraInfo
 * events), not only those the page set. By default secrets are redacted:
 * Authorization/Cookie/Set-Cookie and similar headers, sensitive query
 * parameters, also of an address in another header, and sensitive fields in
 * JSON, form and multipart bodies, whatever type the page gave them; callers
 * can add header and body-key names. includeSensitive:true keeps everything.
 * Not looked into: GraphQL text, XML, HTML, scripts (JSONP), event streams.
 *
 * Exposed as globalThis.AutoDOMHar; the service worker passes in the
 * capture module and a CDP sender via init().
 */
(function () {
  const MAX_ENTRIES = 5000;
  const MAX_POST_DATA = 65536;
  const DEFAULT_MAX_BODY_BYTES = 256 * 1024;
  const DEFAULT_TOTAL_BODY_BYTES = 20 * 1024 * 1024;
  const MAX_BODY_BYTES = 1024 * 1024;
  const MAX_TOTAL_BODY_BYTES = 64 * 1024 * 1024;
  const MAX_SESSIONS = 8;
  const MAX_PENDING_BODIES = 8;
  const MAX_PENDING_EXTRA = 128;
  // An encoded (compressed) body this many times over the limit is not
  // fetched at all; smaller ones are fetched and truncated.
  const FETCH_OVER_LIMIT_FACTOR = 4;
  // An action is credited with requests that start within this window.
  const TRIGGER_WINDOW_MS = 3000;
  const API_TYPES = new Set(["XHR", "Fetch", "EventSource"]);

  const SENSITIVE_HEADERS = [
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "x-auth-token",
    "x-csrf-token",
    "x-xsrf-token",
  ];
  // Text that may well contain "name=value" without being a form.
  const NOT_FORM = /html|javascript|ecmascript|css|xml|graphql|event-stream/i;
  // JSON in a string of JSON is followed this deep; below, a string that names a secret is masked whole.
  const MAX_NESTED = 4;
  // JSON nested deeper than this is stored as it is spelled: to rewrite it takes too long.
  const MAX_DEPTH = 1000;
  const UNSAFE = "Body not saved (it is not well formed and may hold a secret).";
  const TEXT_MIME = /^(text\/|application\/(json|javascript|ecmascript|xml|xhtml\+xml|x-www-form-urlencoded|graphql|ld\+json|manifest\+json)|[^;]*\+(json|xml))/i;

  const _sessions = new Map(); // tabId → session
  // Payload budgets, not estimates of total JS heap. Include reservations
  // until CDP settles, even if har_stop has already timed out.
  let _bodyBytes = 0;
  let _reservedBodyBytes = 0;
  let _pendingBodies = 0;
  let _deps = null;

  function init(deps) {
    if (_deps) return;
    _deps = deps;
    deps.capture.addObserver(_onEvent);
    // A test that closes its tab still gets its HAR from har_stop.
    chrome.tabs?.onRemoved?.addListener((tabId) => {
      const s = _sessions.get(tabId);
      if (s) s.closed = true;
    });
  }

  // Recording and the tab is still open.
  function isActive(tabId) {
    const s = _sessions.get(tabId);
    return !!s && !s.closed;
  }

  // Tab ids with a recording, open or closed.
  function recordingTabs() {
    return [..._sessions.keys()];
  }

  // "*" globs, "/regex/flags", or a plain substring, matched anywhere in
  // the URL: "/api/leads/*" matches "https://crm.test/api/leads/7".
  function _matcher(pattern) {
    const p = String(pattern || "");
    const re = /^\/(.+)\/([a-z]*)$/.exec(p);
    if (re) {
      try {
        const rx = new RegExp(re[1], re[2]);
        return (url) => rx.test(url);
      } catch (_) {}
    }
    if (p.includes("*")) {
      const rx = new RegExp(p.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*"));
      return (url) => rx.test(url);
    }
    return (url) => url.includes(p);
  }

  function _options(opts) {
    const f = opts.filter || {};
    const requested = Number(opts.maxBodyBytes);
    const lower = (list) => new Set((Array.isArray(list) ? list : []).map((x) => String(x).toLowerCase()));
    return {
      includeBodies: opts.includeBodies !== false,
      includeSensitive: opts.includeSensitive === true,
      maxBodyBytes: Number.isFinite(requested) && requested > 0
        ? Math.max(1, Math.min(MAX_BODY_BYTES, Math.floor(requested)))
        : DEFAULT_MAX_BODY_BYTES,
      filter: {
        apiOnly: f.apiOnly === true || opts.apiOnly === true,
        include: (f.urlInclude || []).map(_matcher),
        exclude: (f.urlExclude || []).map(_matcher),
        methods: new Set((f.methods || []).map((m) => String(m).toUpperCase())),
      },
      redactHeaders: new Set([...SENSITIVE_HEADERS, ...lower(opts.redact?.headers)]),
      redactKeys: lower(opts.redact?.bodyKeys),
    };
  }

  function _segment(s, label) {
    if (s.segments.length >= MAX_ENTRIES) throw new Error("HAR segment limit reached; stop this recording first.");
    const seg = { index: s.segments.length, label: label == null ? "" : String(label).slice(0, 200), startedMs: Date.now() };
    s.segments.push(seg);
    return seg;
  }

  async function start(tabId, opts = {}) {
    if (!_deps) throw new Error("HAR recorder not initialised");
    const running = _sessions.get(tabId);
    if (running) {
      // A new label while recording starts the next segment (test case).
      if (opts.label == null) return { alreadyRunning: true, ..._counts(running) };
      const closed = _segmentSummary(running, running.segments[running.segments.length - 1]);
      const seg = _segment(running, opts.label);
      return { segment: { index: seg.index, label: seg.label }, closedSegment: closed };
    }
    if (_sessions.size >= MAX_SESSIONS) throw new Error("HAR session limit reached; stop an existing recording first (closed tabs are retained).");
    const s = {
      startedAt: Date.now(),
      opts: _options(opts),
      mainFrameId: null,
      pages: [],
      pageByLoader: new Map(),
      currentPage: null,
      live: new Map(), // requestId → entry in progress
      byRequest: new Map(), // requestId → latest entry (live or finished)
      extra: new Map(), // requestId → ExtraInfo that arrived before its entry
      entries: [],
      seq: 0,
      dropped: 0,
      skipped: 0,
      redactions: 0,
      bodyBytes: 0,
      reservedBodyBytes: 0,
      bodySkipped: 0,
      metadataDropped: 0,
      pendingBodies: new Set(),
      segments: [],
      steps: [],
      intercepts: new Map(), // requestId → rule that answered it before its entry existed
      waiters: new Set(),
      closed: false,
      stopped: false,
    };
    _segment(s, opts.label);
    _sessions.set(tabId, s);
    const send = (m, p) => _deps.sendCommand(tabId, m, p);
    try {
      // Re-enable so request bodies are delivered (capture starts with 0).
      await send("Network.enable", { maxPostDataSize: MAX_POST_DATA });
      await send("Page.enable");
      const tree = await send("Page.getFrameTree");
      s.mainFrameId = tree?.frameTree?.frame?.id || null;
      const f = tree?.frameTree?.frame;
      if (f?.url && /^https?:/.test(f.url)) _openPage(s, f.url, Date.now(), null);
    } catch (err) {
      // Network events can arrive while Page setup is still pending.
      if (_sessions.get(tabId) === s) await stop(tabId, { waitForBodiesMs: 0 });
      throw err;
    }
    return { started: true, segment: { index: 0, label: s.segments[0].label } };
  }

  // ─── AutoDOM tool calls ────────────────────────────────────
  // The service worker reports each page-changing tool call; requests that
  // start while it runs, or within TRIGGER_WINDOW_MS after, are credited to it.
  function noteAction(tabId, { callId, tool, target } = {}) {
    const s = _sessions.get(tabId);
    if (!s) return null;
    if (s.steps.length >= MAX_ENTRIES) {
      s.metadataDropped += 1;
      return null;
    }
    const at = target ? String(target) : "";
    const step = {
      step: s.steps.length + 1,
      segment: s.segments.length - 1,
      tool: String(tool || ""),
      ...(callId != null && { callId: String(callId) }),
      ...(at && { target: (/^https?:/i.test(at) ? _url(s, at) : at).slice(0, 200) }),
      startedMs: Date.now(),
      endedMs: null,
      requests: 0,
    };
    s.steps.push(step);
    return step.step;
  }

  // A network_rules rule answered this request (CDP networkId = requestId).
  function noteIntercept(tabId, requestId, info) {
    const s = _sessions.get(tabId);
    if (!s) return;
    const e = s.byRequest.get(requestId);
    if (e) e._autodom.intercept = info;
    else s.intercepts.set(requestId, info);
  }

  function endAction(tabId, stepNo) {
    const st = _sessions.get(tabId)?.steps[stepNo - 1];
    if (st && st.endedMs == null) st.endedMs = Date.now();
  }

  function _stepFor(s, startMs) {
    for (let i = s.steps.length - 1; i >= 0; i--) {
      const st = s.steps[i];
      if (st.startedMs > startMs) continue;
      if (st.endedMs == null || startMs <= st.endedMs) return { st, phase: "during" };
      return startMs - st.endedMs <= TRIGGER_WINDOW_MS ? { st, phase: "after" } : null;
    }
    return null;
  }

  function _openPage(s, url, wallMs, ts) {
    if (s.pages.length >= MAX_ENTRIES) {
      s.metadataDropped += 1;
      return s.currentPage;
    }
    const page = {
      id: `page_${s.pages.length + 1}`,
      title: _url(s, url),
      startedDateTime: new Date(wallMs).toISOString(),
      pageTimings: { onContentLoad: -1, onLoad: -1 },
      _ts: ts,
    };
    s.pages.push(page);
    s.currentPage = page;
    return page;
  }

  // CDP joins repeated headers (Set-Cookie) with "\n".
  function _headers(obj) {
    const out = [];
    for (const [name, value] of Object.entries(obj || {})) {
      for (const v of String(value).split("\n")) out.push({ name, value: v });
    }
    return out;
  }

  function _redactHeaders(s, list) {
    if (s.opts.includeSensitive) return list;
    return list.map((h) => {
      const secret = () => s.opts.redactHeaders.has(h.name.toLowerCase()) || _deps.capture.hasSecretWord(h.name);
      // An address can stand in Referer, Location, :path, ...
      const value = _orNote(() => (secret() ? "REDACTED" : _deps.capture.redactAddresses(h.value)));
      if (value === h.value) return h;
      s.redactions += 1;
      return { name: h.name, value };
    });
  }

  // What cannot be masked is not shown. The entry it belongs to stays.
  function _orNote(mask) {
    try {
      return mask();
    } catch (_) {
      return "[not shown: it could not be masked]";
    }
  }

  function _sensitiveKey(s, k) {
    const name = String(k).trim();
    return _deps.capture.isSensitiveName(name) || s.opts.redactKeys.has(name.toLowerCase());
  }

  // Under such a name a list or an object is masked whole. Under others (code, session, key, pin, pass)
  // it is walked like any other.
  function _secretWhole(s, k) {
    return _deps.capture.isWholeSecret(k) || s.opts.redactKeys.has(String(k).trim().toLowerCase());
  }

  function _requestCookies(s, headerValue, associated) {
    let list = [];
    if (Array.isArray(associated) && associated.length) {
      list = associated.filter((c) => !c.blockedReasons?.length && c.cookie).map((c) => ({ name: c.cookie.name, value: c.cookie.value }));
    } else if (headerValue) {
      list = String(headerValue)
        .split(/;\s*/)
        .filter(Boolean)
        .map((p) => {
          const i = p.indexOf("=");
          return i < 0 ? { name: p, value: "" } : { name: p.slice(0, i), value: p.slice(i + 1) };
        });
    }
    return s.opts.includeSensitive ? list : list.map((c) => ({ name: c.name, value: "REDACTED" }));
  }

  function _responseCookies(s, headers) {
    return headers
      .filter((h) => h.name.toLowerCase() === "set-cookie")
      .map((h) => {
        const [pair, ...attrs] = String(h.value).split(/;\s*/);
        const i = pair.indexOf("=");
        const c = { name: i < 0 ? pair : pair.slice(0, i), value: i < 0 ? "" : pair.slice(i + 1) };
        for (const a of attrs) {
          const [k, v] = a.split("=");
          const key = k.toLowerCase();
          if (key === "path") c.path = v;
          else if (key === "domain") c.domain = v;
          else if (key === "expires") c.expires = v;
          else if (key === "httponly") c.httpOnly = true;
          else if (key === "secure") c.secure = true;
        }
        return c;
      });
  }

  function _url(s, url) {
    return s.opts.includeSensitive ? url : _orNote(() => _deps.capture.redactUrl(url));
  }

  function _queryString(url) {
    try {
      return [...new URL(url).searchParams].map(([name, value]) => ({ name, value }));
    } catch (_) {
      return [];
    }
  }

  // ─── Secrets in bodies ─────────────────────────────────────
  // A page controls these texts, so what they look like decides, their type is only a hint, and every
  // pass is linear in their length. Each _mask function returns { text, masked }: text null when it
  // cannot be made safe, and the very text it was given when masked is 0.

  const JSON_ESCAPES = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f" };

  function _jsonDecoded(raw) {
    if (!raw.includes("\\")) return raw;
    return raw.replace(/\\(?:u([0-9a-f]{4})|([\s\S]))/gi, (_, hex, c) => (hex ? String.fromCharCode(parseInt(hex, 16)) : JSON_ESCAPES[c] ?? c));
  }

  const _formDecoded = (raw) => _deps.capture.decodeParam(raw);

  // Does a secret name stand before a colon anywhere? For text that cannot be read as JSON.
  function _namesSecret(s, raw, quotedOnly = false) {
    const text = _jsonDecoded(raw);
    const word = /[\w$.-]+/g;
    for (let m; (m = word.exec(text)); ) {
      const from = word.lastIndex;
      let i = from;
      while (i < text.length && /[\s"'\\\]]/.test(text[i])) i++;
      if (text[i] === ":" && (!quotedOnly || /["']/.test(text.slice(from, i))) && _sensitiveKey(s, m[0])) return true;
    }
    return false;
  }

  // The index after the string that opens at i, or -1 when the text ends inside it.
  function _stringEnd(text, i) {
    for (const quote = text[i++]; i < text.length; i++) {
      if (text[i] === "\\") i++;
      else if (text[i] === quote) return i + 1;
    }
    return -1;
  }

  // Masks the values of secret keys in place, also in JSON that is cut off, in JSON lines and in the
  // loose spelling of a script ('a', a trailing comma, a bare name). Any other fault ends the reading:
  // then nothing tells where a value ends, so the text is unsafe if it is JSON and names a secret.
  // known: its type says JSON. bareNames: false for GraphQL, whose own text looks like that. open: it ended inside a masked value.
  function _maskJson(s, text, start, { known = false, bareNames = true, depth = 0 } = {}) {
    const stack = [];
    const out = [];
    const space = /\s*/y;
    const bare = /[^\s{}[\]:,"']+/y;
    const object = /^[[\s]*\{/.test(text.slice(start, start + 64));
    const loose = depth === 0 && bareNames && (known || object);
    let kept = 0; // text before this index is in `out`
    let masked = 0;
    let keyed = false; // an object with a key, or "key": "value", was seen: this is no ordinary text
    let secret = false; // the value that comes next has a secret name
    let whole = false; // and is masked also when it is a list or an object
    let hiddenAt = -1; // the list or object being masked: its depth and start
    let hiddenFrom = 0;
    let open = false;
    let deep = false;
    let want = "value"; // key, colon, named (the value of a key), value, next (a comma or the end)
    const put = (from, to, value, count = 1) => {
      out.push(text.slice(kept, from), value);
      kept = to;
      masked += count;
    };
    const named = (key) => {
      secret = _sensitiveKey(s, key);
      whole = secret && _secretWhole(s, key);
    };
    const unsafe = () => ((known || keyed) && (masked || secret || hiddenAt >= 0 || _namesSecret(s, text))) || (object && _namesSecret(s, text, true));
    const unread = () => ({ text: unsafe() ? null : text, masked: 0 });
    for (let i = start; ; ) {
      space.lastIndex = i;
      space.test(text);
      i = space.lastIndex;
      if (i >= text.length) break;
      const c = text[i];
      const parent = stack[stack.length - 1];
      const value = want === "value" || want === "named" || (want === "next" && !parent);
      if (c === "{" || c === "[") {
        if (!value) return unread();
        if (secret && whole && hiddenAt < 0) {
          hiddenAt = stack.length;
          hiddenFrom = i;
        }
        secret = false;
        stack.push(c);
        deep ||= stack.length > MAX_DEPTH;
        want = c === "{" ? "key" : "value";
        i += 1;
      } else if (c === "}" || c === "]") {
        if (parent !== (c === "}" ? "{" : "[") || want === "colon" || want === "named") return unread();
        stack.pop();
        want = "next";
        i += 1;
        if (hiddenAt === stack.length) {
          put(hiddenFrom, i, '"REDACTED"');
          hiddenAt = -1;
        }
      } else if (c === ",") {
        if (want !== "next") return unread();
        want = parent === "{" ? "key" : "value";
        i += 1;
      } else if (c === ":") {
        if (want !== "colon") return unread();
        want = "named";
        i += 1;
      } else if (c === '"' || (c === "'" && loose)) {
        const end = _stringEnd(text, i);
        const to = end < 0 ? text.length : end;
        const raw = text.slice(i + 1, end < 0 ? to : end - 1);
        space.lastIndex = to;
        space.test(text);
        // A stray ' makes a string of the "key": "value" pairs after it.
        const stray = () => c === "'" && _namesSecret(s, raw, true);
        if (want === "key" || (!parent && value && text[space.lastIndex] === ":")) {
          if (stray()) return { text: null, masked: 0 };
          keyed ||= !!parent;
          named(_jsonDecoded(raw));
          want = "colon";
        } else if (value) {
          keyed ||= want === "named";
          if (hiddenAt < 0 && secret) {
            put(i, to, '"REDACTED"');
            open = end < 0;
          } else if (hiddenAt < 0) {
            const inner = _maskNested(s, raw, _jsonDecoded, depth);
            if (!inner && stray()) return { text: null, masked: 0 };
            if (inner) put(i, to, end < 0 ? JSON.stringify(inner.text).slice(0, -1) : JSON.stringify(inner.text), inner.masked);
          }
          secret = false;
          want = "next";
        } else return unread();
        i = to;
      } else {
        bare.lastIndex = i;
        const word = bare.exec(text)?.[0];
        if (!word) return unread();
        if (want === "key" && loose && /^[\w$-]+$/.test(word)) {
          keyed = true;
          named(word);
          want = "colon";
        } else if (want === "named" || (want === "value" && parent)) {
          if (secret && hiddenAt < 0) put(i, i + word.length, '"REDACTED"');
          secret = false;
          want = "next";
        } else return unread();
        i += word.length;
      }
    }
    if (hiddenAt >= 0) {
      put(hiddenFrom, text.length, '"REDACTED"');
      open = true;
    }
    return { text: masked ? out.join("") + text.slice(kept) : text, masked, open, deep };
  }

  // JSON inside a string of JSON or a form field: { text, masked, open } when something in it was masked.
  function _maskNested(s, raw, decode, depth) {
    const head = decode(raw.slice(0, 64)).trimStart();
    if (head ? !/^[[{"]/.test(head) : raw.length <= 64) return null;
    const text = decode(raw);
    const start = text.length - text.trimStart().length;
    if (depth >= MAX_NESTED) return _namesSecret(s, text) ? { text: "REDACTED", masked: 1 } : null;
    const inner = _maskJson(s, text, start, { depth: depth + 1 });
    if (inner.text === null) return { text: "REDACTED", masked: 1 };
    return inner.masked ? inner : null;
  }

  // Where the pairs of a text form begin: one per line or joined with "&". Its value may hold either, so
  // only a name and "=" begin one, and an empty value does not (base64 ends in "="). A name with a
  // space or a quote is as good as any where a browser wrote the form (\r\n after every value) or
  // a second pair follows; alone it is a sentence. [] when the text is no form.
  function _textPairs(text, byLine) {
    const next = byLine
      ? /\n(?:[^\r\n=]{0,199}[^\s=])=(?!=*(?:\r?\n|$))|&[^\n=&<>"'{}]{1,200}=(?!=*(?:&|\r?\n|$))/g
      : /(?:\n[^\s=&<>"'{}]{1,200}|&[^\n=&<>"'{}]{1,200})=(?!=*(?:&|\r?\n|$))/g;
    const starts = [0];
    for (const m of text.matchAll(next)) starts.push(m.index);
    if (/^\s*[^\s<>"'`{}=]{1,400}=/.test(text)) return starts;
    return /^[^\r\n=<>]{0,199}[^\s=<>]=/.test(text) && (byLine || starts.length > 1) ? starts : [];
  }

  // name=value pairs. A declared form ends a value at "&".
  function _maskForm(s, text, declared, cut) {
    // The last line end of a form that was cut off is gone.
    const browserForm = text.endsWith("\r\n") || (cut && text.includes("\r\n"));
    const starts = declared ? [0] : _textPairs(text, browserForm);
    if (declared) for (let i = text.indexOf("&"); i >= 0; i = text.indexOf("&", i + 1)) starts.push(i);
    const byLine = !declared && browserForm && text.indexOf("\n") < text.length - 1;
    const out = [];
    let masked = 0;
    let secretLine = false; // "&" does not end the value of a form with a pair per line
    for (let k = 0; k < starts.length; k++) {
      const pair = text.slice(starts[k], starts[k + 1]);
      const end = pair.slice(pair.trimEnd().length);
      if (pair[0] === "&" && secretLine) {
        out.push(end);
        continue;
      }
      secretLine = false;
      const eq = pair.indexOf("=");
      const from = k === 0 ? 0 : 1;
      const rawName = pair.slice(from, eq < 0 ? pair.length : eq);
      // The first name may follow an address: https://shop.test/?token=...
      const name = _formDecoded(rawName.slice(Math.max(rawName.lastIndexOf("?"), rawName.lastIndexOf("#")) + 1));
      const value = eq < 0 ? "" : pair.slice(eq + 1);
      if (eq >= 0 && _sensitiveKey(s, name) && (declared || !/^=*\s*$/.test(value))) {
        out.push(pair.slice(0, eq + 1), "REDACTED", end);
        masked += 1;
        secretLine = byLine && pair[0] !== "&";
        continue;
      }
      const inner = _maskNested(s, value, _formDecoded, 0);
      if (inner) {
        out.push(pair.slice(0, eq + 1), /[%+]/.test(value) ? encodeURIComponent(inner.text) : inner.text);
        masked += inner.masked;
        if (inner.open) break; // see below
      } else if (pair.includes('"') && _namesSecret(s, pair, true)) {
        // Unencoded JSON with an "&" in it: nothing tells where its secret ends, so the rest goes too.
        out.push(pair.slice(0, from), "REDACTED");
        masked += 1;
        break;
      } else {
        out.push(pair);
      }
    }
    return { text: masked ? out.join("") : text, masked };
  }

  // null: not multipart. A file part stays as the browser gave it.
  function _maskMultipart(s, mimeType, text) {
    const declared = /multipart\//i.test(mimeType);
    const told = declared && /boundary=(?:"([^"]{1,200})"|([^\s;",]{1,200}))/i.exec(mimeType);
    const first = /^\s*--([^\r\n]{1,200})\r?\n(?=content-)/i.exec(text)?.[1].trimEnd();
    const boundary = told && text.includes(`--${told[1] || told[2]}`) ? told[1] || told[2] : first;
    if (!boundary) {
      if (!declared) return null;
      for (const m of text.matchAll(/name\*?=["']?([^"'\s;]{1,200})/gi)) if (_sensitiveKey(s, m[1])) return { text: null, masked: 0 };
      return { text, masked: 0 };
    }
    let masked = 0;
    let unsafe = false;
    const parts = text.split(`\n--${boundary}`).map((part, i, all) => {
      const gap = /\r?\n\r?\n/.exec(part);
      const head = gap ? part.slice(0, gap.index) : part;
      const about = /^content-disposition:.*/im.exec(head)?.[0] || "";
      const named = /[;\s]name(\*?)=(?:"([^"]{0,1000})"|([^\s;]{1,1000}))/i.exec(about);
      if (/;\s*filename\*?=/i.test(about.replace(named?.[0], ""))) return part;
      const secret = !!named && _sensitiveKey(s, _formDecoded((named[2] ?? named[3]).replace(named[1] ? /^[\w-]*'[\w-]*'/ : "", "")));
      if (!gap) {
        unsafe ||= secret;
        return part;
      }
      const from = gap.index + gap[0].length;
      const value = part.slice(from);
      const inner = secret ? { text: "REDACTED", masked: 1 } : _maskNested(s, value, String, 0);
      if (!inner) return part;
      masked += inner.masked;
      return part.slice(0, from) + inner.text + (value.endsWith("\r") && i < all.length - 1 && !inner.text.endsWith("\r") ? "\r" : "");
    });
    if (unsafe) return { text: null, masked: 0 };
    return { text: masked ? parts.join(`\n--${boundary}`) : text, masked };
  }

  // cut: the text goes on in the body.
  function _maskBody(s, mimeType, text, cut = false) {
    try {
      return _maskAny(s, mimeType, text, cut);
    } catch (_) {
      return { text: null, masked: 0 };
    }
  }

  // form: the text was read as the form its type declares.
  function _maskAny(s, mimeType, text, cut) {
    const isJson = /json/i.test(mimeType);
    const isForm = /x-www-form-urlencoded/i.test(mimeType);
    // Servers put )]}' or a loop before JSON so that no other site can run it as a script.
    const start = /^\s*(?:(?:\)\]\}'?,?|while\(1\);|for\(;;\);)\s*)?/.exec(text)[0].length;
    let r = { text, masked: 0 };
    let form = false;
    let deep = false;
    if (/[[{"]/.test(text.charAt(start))) {
      r = _maskJson(s, text, start, { known: isJson, bareNames: isJson || !/graphql/i.test(mimeType) });
      deep = r.deep;
    }
    if (r.text !== null && !r.masked) r = _maskMultipart(s, mimeType, text) || r;
    if (r.text !== null && !r.masked && (isForm || isJson || !NOT_FORM.test(mimeType))) {
      r = _maskForm(s, text, isForm, cut);
      form = isForm;
    }
    if (r.text === null) return r;
    if (isJson) {
      if (!r.masked && !/[[{]/.test(text.charAt(start)) && _namesSecret(s, text, true)) return { text: null, masked: 0 };
      try {
        if (!deep) r.text = JSON.stringify(JSON.parse(r.text)); // JSON is stored without its white space
      } catch (_) {}
    }
    return { text: r.text, masked: r.masked, form };
  }

  function _postData(s, req) {
    const text = req.postData;
    if (text == null && !req.hasPostData) return undefined;
    // Spelled as the page did.
    const mimeType = Object.entries(req.headers || {})
      .filter(([name]) => name.toLowerCase() === "content-type")
      .map(([, value]) => value)
      .join(", ");
    if (text == null) return { mimeType, text: "", comment: "Body not delivered by the browser (too large or binary)." };
    if (s.opts.includeSensitive) return { mimeType, text };
    const body = _maskBody(s, mimeType, text);
    if (body.text === null) {
      s.bodySkipped += 1;
      return { mimeType, text: "", comment: UNSAFE };
    }
    s.redactions += body.masked;
    if (!body.form) return { mimeType, text: body.text };
    const params = new URLSearchParams(body.text);
    return { mimeType, text: params.toString(), params: [...params].map(([name, value]) => ({ name, value })) };
  }

  function _decoder(charset) {
    try {
      return new TextDecoder(charset);
    } catch (_) {
      return new TextDecoder(); // a name nobody knows
    }
  }

  // A response body as it may be stored. The browser hands some text over as base64, forms among
  // them; that is stored as text once something in it had to be masked.
  function _responseText(s, response, res) {
    const whole = res.body || "";
    const base64 = !!res.base64Encoded;
    if (s.opts.includeSensitive || !whole) return { text: whole, base64 };
    // No more is looked at than twice what may be stored. JSON gets more room, because it shrinks when
    // its white space goes and is only valid when it is whole.
    const isJson = /json/i.test(response.content.mimeType);
    const limit = isJson ? 4 * MAX_BODY_BYTES : Math.ceil((2 * s.opts.maxBodyBytes) / 4) * 4;
    const cut = whole.length > limit;
    let body = cut ? whole.slice(0, limit) : whole;
    if (cut && !base64) body = body.replace(/[\ud800-\udbff]$/, "");
    let plain = body;
    if (base64) {
      try {
        const type = response.headers.find((h) => h.name.toLowerCase() === "content-type")?.value;
        plain = _decoder(/charset\s*=\s*["']?([\w.:-]+)/i.exec(type)?.[1]).decode(Uint8Array.from(atob(body), (c) => c.charCodeAt(0)), { stream: cut });
      } catch (_) {
        return { text: body, base64, cut };
      }
    }
    const r = _maskBody(s, response.content.mimeType, plain, cut);
    s.redactions += r.masked;
    return base64 && r.text !== null && !r.masked ? { text: body, base64, cut } : { text: r.text, base64: false, cut };
  }

  function _kept(s, params) {
    const f = s.opts.filter;
    const url = params.request?.url || "";
    if (f.apiOnly && !API_TYPES.has(params.type)) return false;
    if (f.methods.size && !f.methods.has(String(params.request?.method || "GET").toUpperCase())) return false;
    if (f.include.length && !f.include.some((m) => m(url))) return false;
    if (f.exclude.some((m) => m(url))) return false;
    return true;
  }

  function _newEntry(s, params) {
    const req = params.request || {};
    const startedMs = params.wallTime ? params.wallTime * 1000 : Date.now();
    if (params.type === "Document" && params.frameId && params.frameId === s.mainFrameId) {
      _openPage(s, req.url, startedMs, params.timestamp);
      if (s.pageByLoader.size < MAX_ENTRIES || s.pageByLoader.has(params.loaderId)) {
        s.pageByLoader.set(params.loaderId, s.currentPage);
      }
    }
    if (!_kept(s, params)) {
      s.skipped += 1;
      return null;
    }
    // Reserve the entry slot at request start. Otherwise live/byRequest
    // and body fetches keep growing after the completed-entry cap is hit.
    if (s.entries.length + s.live.size >= MAX_ENTRIES) {
      s.dropped += 1;
      return null;
    }
    const page = s.pageByLoader.get(params.loaderId) || s.currentPage;
    const url = _url(s, req.url || "");
    const postData = _postData(s, req);
    const headers = _headers(req.headers);
    const cookieHeader = headers.find((h) => h.name.toLowerCase() === "cookie")?.value;
    const linked = _stepFor(s, startedMs);
    if (linked) linked.st.requests += 1;
    return {
      ...(page && { pageref: page.id }),
      startedDateTime: new Date(startedMs).toISOString(),
      time: 0,
      request: {
        method: req.method || "GET",
        url,
        httpVersion: "",
        cookies: _requestCookies(s, cookieHeader),
        headers: _redactHeaders(s, headers),
        queryString: _queryString(url),
        ...(postData && { postData }),
        headersSize: -1,
        bodySize: req.postData ? req.postData.length : 0,
      },
      response: null,
      cache: {},
      timings: { blocked: -1, dns: -1, connect: -1, send: 0, wait: 0, receive: 0, ssl: -1 },
      _resourceType: params.type || "Other",
      _initiator: params.initiator?.type,
      _autodom: {
        seq: ++s.seq,
        segment: s.segments.length - 1,
        ...(linked && {
          step: linked.st.step,
          tool: linked.st.tool,
          ...(linked.st.callId && { callId: linked.st.callId }),
          phase: linked.phase,
          sinceActionMs: Math.max(0, Math.round(startedMs - linked.st.startedMs)),
        }),
      },
      _ts: params.timestamp,
      _startMs: startedMs,
    };
  }

  function _response(s, r, encodedDataLength) {
    const headers = _headers(r.headers);
    return {
      status: r.status ?? 0,
      statusText: r.statusText || "",
      httpVersion: r.protocol || "",
      cookies: _redactCookieValues(s, _responseCookies(s, headers)),
      headers: _redactHeaders(s, headers),
      content: { size: encodedDataLength ?? -1, mimeType: r.mimeType || "" },
      redirectURL: "",
      headersSize: -1,
      bodySize: encodedDataLength ?? -1,
    };
  }

  function _redactCookieValues(s, list) {
    return s.opts.includeSensitive ? list : list.map((c) => ({ ...c, value: "REDACTED" }));
  }

  // Wire headers and cookies replace what the page set (no Cookie header,
  // no Set-Cookie on cross-site responses).
  function _applyExtra(s, e, extra) {
    if (extra.request) {
      const headers = _headers(extra.request.headers);
      const cookieHeader = headers.find((h) => h.name.toLowerCase() === "cookie")?.value;
      e.request.headers = _redactHeaders(s, headers);
      e.request.cookies = _requestCookies(s, cookieHeader, extra.request.associatedCookies);
    }
    if (extra.response && e.response) {
      const headers = _headers(extra.response.headers);
      e.response.headers = _redactHeaders(s, headers);
      e.response.cookies = _redactCookieValues(s, _responseCookies(s, headers));
      if (extra.response.headersText) e.response.headersSize = extra.response.headersText.length;
    }
  }

  function _extraFor(s, requestId, kind, value) {
    const e = s.byRequest.get(requestId);
    if (e && (kind === "request" || e.response)) {
      _applyExtra(s, e, { [kind]: value });
      return;
    }
    if (!e && s.entries.length + s.live.size >= MAX_ENTRIES) {
      s.metadataDropped += 1;
      return;
    }
    // Unknown/filtered requests may never get a matching event. Keep a
    // bounded early-event window without dropping late headers for entries.
    if (!s.extra.has(requestId) && s.extra.size >= MAX_PENDING_EXTRA) {
      s.extra.delete(s.extra.keys().next().value);
      s.metadataDropped += 1;
    }
    const pending = s.extra.get(requestId) || {};
    pending[kind] = value;
    s.extra.set(requestId, pending);
  }

  function _timings(entry, timing, endTs) {
    const totalMs = entry._ts != null && endTs != null ? Math.max(0, (endTs - entry._ts) * 1000) : 0;
    if (!timing) {
      entry.timings = { blocked: -1, dns: -1, connect: -1, send: 0, wait: totalMs, receive: 0, ssl: -1 };
      entry.time = totalMs;
      return;
    }
    const span = (a, b) => (a >= 0 && b >= 0 ? Math.max(0, b - a) : -1);
    const firstStart = [timing.dnsStart, timing.connectStart, timing.sendStart].find((v) => v >= 0) ?? 0;
    const queued = entry._ts != null ? Math.max(0, (timing.requestTime - entry._ts) * 1000) : 0;
    const t = {
      blocked: queued + Math.max(0, firstStart),
      dns: span(timing.dnsStart, timing.dnsEnd),
      connect: span(timing.connectStart, timing.connectEnd),
      ssl: span(timing.sslStart, timing.sslEnd),
      send: Math.max(0, span(timing.sendStart, timing.sendEnd)),
      wait: Math.max(0, span(timing.sendEnd, timing.receiveHeadersEnd)),
      receive: endTs != null ? Math.max(0, (endTs - timing.requestTime) * 1000 - timing.receiveHeadersEnd) : 0,
    };
    for (const k of Object.keys(t)) t[k] = Math.round(t[k] * 1000) / 1000;
    entry.timings = t;
    entry.time = Math.round((t.blocked + Math.max(0, t.dns) + Math.max(0, t.connect) + t.send + t.wait + t.receive) * 1000) / 1000;
  }

  function _finish(s, requestId, entry) {
    s.live.delete(requestId);
    if (s.entries.length >= MAX_ENTRIES) {
      s.dropped += 1;
      return;
    }
    s.entries.push(entry);
    s.extra.delete(requestId);
    for (const w of [...s.waiters]) w(entry);
  }

  // Scan only the retained prefix; never allocate an encoded copy of an
  // arbitrarily large CDP body. Avoid splitting Unicode or base64 quanta.
  function _copyPrefix(text, end) {
    if (end === text.length) return text;
    // V8 slices can retain the entire source string. Copy only the bounded
    // prefix so a small retained body doesn't keep a huge CDP body alive.
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(new TextEncoder().encode(text.slice(0, end)));
  }

  function _bodyPrefix(text, limit, base64) {
    if (base64) {
      const end = Math.min(text.length, Math.floor(limit / 4) * 4);
      return { text: _copyPrefix(text, end), bytes: end, truncated: end < text.length };
    }
    let end = 0;
    let bytes = 0;
    while (end < text.length) {
      const cp = text.codePointAt(end);
      const width = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
      if (bytes + width > limit) break;
      bytes += width;
      end += cp > 0xffff ? 2 : 1;
    }
    return { text: _copyPrefix(text, end), bytes, truncated: end < text.length };
  }

  function _fetchBody(s, tabId, requestId, entry) {
    const mime = entry.response?.content?.mimeType || "";
    const size = entry.response?.content?.size ?? 0;
    if (!s.opts.includeBodies || !TEXT_MIME.test(mime)) return;
    const skip = (comment) => {
      s.bodySkipped += 1;
      entry.response.content.comment = comment;
    };
    if (size > s.opts.maxBodyBytes * FETCH_OVER_LIMIT_FACTOR) {
      skip("Body not saved (over the size limit).");
      return;
    }
    if (_pendingBodies >= MAX_PENDING_BODIES) {
      skip("Body not saved (concurrent body fetch limit).");
      return;
    }
    const reserved = Math.min(
      s.opts.maxBodyBytes,
      DEFAULT_TOTAL_BODY_BYTES - s.bodyBytes - s.reservedBodyBytes,
      MAX_TOTAL_BODY_BYTES - _bodyBytes - _reservedBodyBytes,
    );
    if (reserved <= 0) {
      skip("Body not saved (over the size limit: body budget exhausted).");
      return;
    }
    s.reservedBodyBytes += reserved;
    _reservedBodyBytes += reserved;
    _pendingBodies += 1;
    let held = reserved;
    const releaseReservation = () => {
      s.reservedBodyBytes -= held;
      _reservedBodyBytes -= held;
      held = 0;
    };
    const p = Promise.resolve()
      .then(() => _deps.sendCommand(tabId, "Network.getResponseBody", { requestId }))
      .then((res) => {
        if (s.stopped || !res) return;
        const { text, base64, cut } = _responseText(s, entry.response, res);
        if (text === null) {
          skip(UNSAFE);
          return;
        }
        if (base64) entry.response.content.encoding = "base64";
        const saved = _bodyPrefix(text, reserved, base64);
        if (saved.truncated || cut) {
          entry.response.content.comment = `Body truncated to ${saved.bytes} UTF-8 bytes (stored encoding).`;
          entry._autodom.truncated = true;
        }
        releaseReservation();
        s.bodyBytes += saved.bytes;
        _bodyBytes += saved.bytes;
        entry.response.content.text = saved.text;
      })
      .catch(() => {
        if (!s.stopped) skip("Body no longer available from the browser.");
      })
      .finally(() => {
        releaseReservation();
        _pendingBodies -= 1;
        s.pendingBodies.delete(p);
        delete entry._body;
      });
    s.pendingBodies.add(p);
    entry._body = p;
  }

  function _onEvent(tabId, method, params) {
    const s = _sessions.get(tabId);
    if (!s || s.closed) return;
    switch (method) {
      case "Network.requestWillBeSent": {
        const prev = s.live.get(params.requestId);
        if (prev && params.redirectResponse) {
          prev.response = _response(s, params.redirectResponse, 0);
          prev.response.redirectURL = _url(s, params.request?.url || "");
          _timings(prev, params.redirectResponse.timing, params.timestamp);
          _finish(s, params.requestId, prev);
        }
        const e = _newEntry(s, params);
        if (!e) {
          s.extra.delete(params.requestId);
          break;
        }
        s.live.set(params.requestId, e);
        s.byRequest.set(params.requestId, e);
        if (s.intercepts.has(params.requestId)) {
          e._autodom.intercept = s.intercepts.get(params.requestId);
          s.intercepts.delete(params.requestId);
        }
        const pending = s.extra.get(params.requestId);
        if (pending?.request) {
          _applyExtra(s, e, { request: pending.request });
          delete pending.request;
          if (!pending.response) s.extra.delete(params.requestId);
        }
        break;
      }
      case "Network.requestWillBeSentExtraInfo":
        _extraFor(s, params.requestId, "request", params);
        break;
      case "Network.responseReceivedExtraInfo":
        _extraFor(s, params.requestId, "response", params);
        break;
      case "Network.responseReceived": {
        const e = s.live.get(params.requestId);
        if (!e) break;
        e.response = _response(s, params.response, null);
        e._timing = params.response?.timing;
        if (params.response?.remoteIPAddress) e.serverIPAddress = params.response.remoteIPAddress;
        if (params.response?.fromDiskCache) e.cache = { beforeRequest: null, comment: "from disk cache" };
        const pending = s.extra.get(params.requestId);
        if (pending?.response) {
          _applyExtra(s, e, { response: pending.response });
          s.extra.delete(params.requestId);
        }
        break;
      }
      case "Network.loadingFinished": {
        const e = s.live.get(params.requestId);
        if (!e) break;
        if (!e.response) e.response = _response(s, {}, params.encodedDataLength);
        e.response.content.size = params.encodedDataLength;
        e.response.bodySize = params.encodedDataLength;
        _timings(e, e._timing, params.timestamp);
        _fetchBody(s, tabId, params.requestId, e);
        _finish(s, params.requestId, e);
        break;
      }
      case "Network.loadingFailed": {
        const e = s.live.get(params.requestId);
        if (!e) break;
        if (!e.response) e.response = _response(s, { status: 0, statusText: "" }, 0);
        e._error = params.blockedReason || params.corsErrorStatus?.corsError || params.errorText || "failed";
        if (params.canceled) e._canceled = true;
        _timings(e, e._timing, params.timestamp);
        _finish(s, params.requestId, e);
        break;
      }
      case "Page.domContentEventFired":
      case "Page.loadEventFired": {
        const page = s.currentPage;
        if (!page || page._ts == null) break;
        const ms = Math.round((params.timestamp - page._ts) * 1000);
        if (method === "Page.loadEventFired") page.pageTimings.onLoad = ms;
        else page.pageTimings.onContentLoad = ms;
        break;
      }
      case "Page.frameNavigated": {
        if (params.frame && !params.frame.parentId && s.currentPage && params.frame.url) {
          s.currentPage.title = _url(s, params.frame.url);
        }
        break;
      }
      default:
        break;
    }
  }

  function _counts(s) {
    return {
      entries: s.entries.length,
      inFlight: s.live.size,
      pages: s.pages.length,
      dropped: s.dropped,
      ...(s.skipped && { filteredOut: s.skipped }),
      redactions: s.redactions,
      bodiesSkipped: s.bodySkipped,
      metadataDropped: s.metadataDropped,
      memory: {
        bodyBytes: s.bodyBytes,
        reservedBodyBytes: s.reservedBodyBytes,
        pendingBodies: s.pendingBodies.size,
        trackedRequests: s.byRequest.size,
        pendingExtraInfo: s.extra.size,
        globalBodyBytes: _bodyBytes,
        globalReservedBodyBytes: _reservedBodyBytes,
        globalPendingBodies: _pendingBodies,
      },
      durationMs: Date.now() - s.startedAt,
      ...(s.closed && { tabClosed: true }),
    };
  }

  function _segmentSummary(s, seg) {
    const entries = s.entries.filter((e) => e._autodom.segment === seg.index);
    const failed = entries.filter((e) => e._error || (e.response?.status || 0) >= 400).length;
    return { index: seg.index, label: seg.label, entries: entries.length, failed };
  }

  function status(tabId) {
    const s = _sessions.get(tabId);
    if (!s) return null;
    const recent = s.entries.slice(-10).map((e) => ({
      method: e.request.method,
      url: e.request.url,
      status: e.response?.status ?? null,
      type: e._resourceType,
    }));
    return { ..._counts(s), segments: s.segments.map((seg) => _segmentSummary(s, seg)), steps: s.steps.length, recent };
  }

  // ─── Queries for API assertions ────────────────────────────
  // Type skeleton of a JSON value: {"id":"number","items":[{"name":"string"}]}.
  function _shape(value, depth = 0) {
    if (value === null) return "null";
    if (Array.isArray(value)) return depth >= 4 ? "array" : value.length ? [_shape(value[0], depth + 1)] : [];
    if (typeof value === "object") {
      if (depth >= 4) return "object";
      const out = {};
      for (const k of Object.keys(value).slice(0, 40)) out[k] = _shape(value[k], depth + 1);
      return out;
    }
    return typeof value;
  }

  function _json(text) {
    if (typeof text !== "string" || !text) return undefined;
    try {
      return JSON.parse(text);
    } catch (_) {
      return undefined;
    }
  }

  // "data.items[0].id" → value.
  function _pick(value, path) {
    let cur = value;
    for (const part of String(path).replace(/\[(\d+)\]/g, ".$1").split(".").filter(Boolean)) {
      if (cur == null) return undefined;
      cur = cur[part];
    }
    return cur;
  }

  function _statusMatches(e, want) {
    if (want == null || want === "") return true;
    const code = e.response?.status ?? 0;
    if (want === "failed") return !!e._error;
    if (typeof want === "string" && /^[1-5]xx$/i.test(want)) return Math.floor(code / 100) === Number(want[0]);
    return code === Number(want);
  }

  function _filterFn(q = {}) {
    const url = q.urlPattern ? _matcher(q.urlPattern) : null;
    const method = q.method ? String(q.method).toUpperCase() : null;
    return (e) =>
      (!url || url(e.request.url)) &&
      (!method || e.request.method === method) &&
      _statusMatches(e, q.status) &&
      (!q.resourceType || e._resourceType === q.resourceType) &&
      (q.segment == null || e._autodom.segment === Number(q.segment)) &&
      (q.sinceMs == null || e._startMs >= q.sinceMs);
  }

  // One compact row per request; `detail` adds headers and a body excerpt.
  function row(e, { shape = true, detail = false, maxBodyChars = 2000, jsonPath } = {}) {
    const reqText = e.request.postData?.text;
    const resText = e.response?.content?.encoding ? undefined : e.response?.content?.text;
    const reqJson = _json(reqText);
    const resJson = _json(resText);
    const out = {
      seq: e._autodom.seq,
      method: e.request.method,
      url: e.request.url,
      status: e.response?.status ?? null,
      ...(e._error && { error: e._error }),
      ...(e._incomplete && { incomplete: true }),
      durationMs: Math.round(e.time),
      type: e._resourceType,
      reqBytes: e.request.bodySize,
      resBytes: e.response?.content?.size ?? -1,
      mimeType: e.response?.content?.mimeType || "",
      segment: e._autodom.segment,
      ...(e._autodom.step && { step: e._autodom.step, tool: e._autodom.tool, phase: e._autodom.phase }),
    };
    if (shape && reqJson !== undefined) out.requestShape = _shape(reqJson);
    if (shape && resJson !== undefined) out.responseShape = _shape(resJson);
    if (jsonPath && resJson !== undefined) out.picked = _pick(resJson, jsonPath);
    if (detail) {
      out.requestHeaders = e.request.headers;
      out.responseHeaders = e.response?.headers || [];
      if (reqText) out.requestBody = String(reqText).slice(0, maxBodyChars);
      if (resText) out.responseBody = String(resText).slice(0, maxBodyChars);
      if (e.response?.content?.comment) out.bodyNote = e.response.content.comment;
    }
    return out;
  }

  function query(tabId, q = {}) {
    const s = _sessions.get(tabId);
    if (!s) return null;
    if (q.seq != null) {
      const e = s.entries.find((x) => x._autodom.seq === Number(q.seq));
      return { rows: e ? [row(e, { ...q, detail: true })] : [], total: e ? 1 : 0 };
    }
    const match = _filterFn(q);
    const hits = s.entries.filter(match);
    const limit = Math.max(1, Math.min(200, Number(q.limit) || 30));
    return { rows: hits.slice(-limit).map((e) => row(e, q)), total: hits.length };
  }

  // When the latest AutoDOM action started (or the segment, or now).
  function sinceMs(tabId, since) {
    const s = _sessions.get(tabId);
    if (!s) return Date.now();
    if (typeof since === "number") return since;
    if (since === "now") return Date.now();
    if (since === "segment") return s.segments[s.segments.length - 1].startedMs;
    const last = s.steps[s.steps.length - 1];
    return last ? last.startedMs : s.segments[s.segments.length - 1].startedMs;
  }

  // Resolves with the first `count` finished requests matching `q` that
  // started at or after q.sinceMs, waiting up to timeoutMs for them.
  function waitFor(tabId, q, { count = 1, timeoutMs = 15000, signal } = {}) {
    const s = _sessions.get(tabId);
    if (!s) return Promise.resolve(null);
    const match = _filterFn(q);
    const found = s.entries.filter(match);
    if (found.length >= count) return Promise.resolve({ matched: true, entries: found.slice(0, count) });
    return new Promise((resolve) => {
      const done = (value) => {
        clearTimeout(timer);
        s.waiters.delete(onEntry);
        signal?.removeEventListener?.("abort", onAbort);
        resolve(value);
      };
      const onEntry = (e) => {
        if (e === null) return done({ matched: false, stopped: true, entries: found });
        if (!match(e)) return;
        found.push(e);
        if (found.length >= count) done({ matched: true, entries: found.slice(0, count) });
      };
      const onAbort = () => done({ matched: false, cancelled: true, entries: found });
      const timer = setTimeout(() => done({ matched: false, entries: found }), Math.max(0, timeoutMs));
      s.waiters.add(onEntry);
      signal?.addEventListener?.("abort", onAbort, { once: true });
    });
  }

  // Requests since `sinceMs` that share the pattern's path but differ in
  // method or status, else the latest API calls: what the caller may have
  // meant when nothing matched.
  function nearMisses(tabId, q) {
    const s = _sessions.get(tabId);
    if (!s) return [];
    const since = s.entries.filter((e) => q.sinceMs == null || e._startMs >= q.sinceMs);
    const url = q.urlPattern ? _matcher(q.urlPattern) : null;
    let list = url ? since.filter((e) => url(e.request.url)) : [];
    if (!list.length) list = since.filter((e) => API_TYPES.has(e._resourceType));
    return list.slice(-5).map((e) => row(e, { shape: false }));
  }

  async function bodyOf(entry, waitMs = 2000) {
    if (entry._body) {
      let timer;
      await Promise.race([entry._body, new Promise((r) => (timer = setTimeout(r, waitMs)))]);
      clearTimeout(timer);
    }
    return entry;
  }

  // Credit each entry to the latest user action that started at most
  // TRIGGER_WINDOW_MS before it, and count the requests per action.
  function _linkActions(s, entries, actions) {
    const list = actions.map((a, i) => ({
      index: i,
      action: a.action,
      ...(a.locator && { target: _describeLocator(a.locator) }),
      ...(a.value !== undefined && a.value !== "" && { value: String(a.value).slice(0, 200) }),
      ...(a.secret && { secret: true }),
      ...(a.key && { key: a.key }),
      ...(a.action === "navigate" && a.url && { url: _url(s, a.url) }),
      ...(a.implied && { implied: true }),
      pageUrl: a.url && _url(s, a.url),
      time: new Date(a.t).toISOString(),
      _t: a.t,
      requests: 0,
    }));
    let j = -1;
    const sorted = [...entries].sort((a, b) => a._startMs - b._startMs);
    for (const e of sorted) {
      while (j + 1 < list.length && list[j + 1]._t <= e._startMs) j += 1;
      if (j >= 0 && e._startMs - list[j]._t <= TRIGGER_WINDOW_MS) {
        e._triggeredBy = j;
        list[j].requests += 1;
      }
    }
    return list.map(({ _t, ...a }) => a);
  }

  // e.g. 'button "Sign in" (form > button.primary)' from a recorder locator.
  function _describeLocator(loc) {
    const parts = [];
    parts.push(loc.role || loc.tag || "element");
    const label = loc.accessibleName || loc.label || loc.text || loc.placeholder;
    if (label) parts.push(JSON.stringify(String(label).slice(0, 80)));
    if (loc.css) parts.push(`(${loc.css})`);
    return parts.join(" ");
  }

  // Ends the session and returns { har, summary }. actions: steps from the
  // workflow recorder ({ action, locator, value, url, t }).
  async function stop(tabId, { actions = [], creator, browser, waitForBodiesMs = 3000 } = {}) {
    const s = _sessions.get(tabId);
    if (!s) return null;
    _sessions.delete(tabId);
    // null tells waiters that the recording ended.
    for (const w of [...s.waiters]) w(null);
    if (s.pendingBodies.size) {
      let timer;
      await Promise.race([
        Promise.allSettled([...s.pendingBodies]),
        new Promise((r) => (timer = setTimeout(r, waitForBodiesMs))),
      ]);
      clearTimeout(timer);
    }
    // Late CDP completions must not mutate the returned HAR or reacquire
    // body budget after stop. Reservations remain until each fetch settles.
    s.stopped = true;
    _bodyBytes -= s.bodyBytes;
    for (const e of s.live.values()) {
      if (e._body) {
        e.response.content.comment = "Body not saved (recording stopped before fetch completed).";
        s.bodySkipped += 1;
      }
    }
    for (const e of s.entries) {
      if (e._body) {
        e.response.content.comment = "Body not saved (recording stopped before fetch completed).";
        s.bodySkipped += 1;
      }
    }
    // Requests still open at stop are kept, marked incomplete.
    for (const [, e] of s.live) {
      if (!e.response) e.response = _response(s, { status: 0, statusText: "" }, -1);
      e._incomplete = true;
      if (s.entries.length < MAX_ENTRIES) s.entries.push(e);
      else s.dropped += 1;
    }
    s.entries.sort((a, b) => a._startMs - b._startMs);
    const userActions = _linkActions(
      s,
      s.entries,
      (actions || []).filter((a) => a && a.t >= s.startedAt - 1000).sort((a, b) => a.t - b.t),
    );
    const segments = s.segments.map((seg) => ({
      ..._segmentSummary(s, seg),
      startedDateTime: new Date(seg.startedMs).toISOString(),
    }));
    const steps = s.steps.map(({ startedMs, endedMs, ...st }) => ({
      ...st,
      startedDateTime: new Date(startedMs).toISOString(),
      ...(endedMs != null && { durationMs: endedMs - startedMs }),
    }));
    const entries = s.entries.map(({ _ts, _startMs, _timing, _body, ...e }) => e);
    s.live.clear();
    s.byRequest.clear();
    s.extra.clear();
    s.pageByLoader.clear();
    const har = {
      log: {
        version: "1.2",
        creator: creator || { name: "AutoDOM", version: "" },
        ...(browser && { browser }),
        pages: s.pages.map(({ _ts, ...p }) => p),
        entries,
        comment:
          "Recorded by AutoDOM over the DevTools protocol." +
          (s.opts.includeSensitive ? "" : " Credentials, cookies and sensitive parameters are REDACTED; GraphQL text, XML, HTML and scripts are kept as they were."),
        _userActions: userActions,
        _autodom: { segments, steps },
        ...(s.dropped && { _droppedEntries: s.dropped }),
      },
    };
    const byStatus = {};
    for (const e of entries) {
      const k = e._error ? "failed" : String(e.response?.status ?? "none");
      byStatus[k] = (byStatus[k] || 0) + 1;
    }
    const result = {
      har,
      summary: {
        entries: entries.length,
        pages: s.pages.length,
        segments,
        steps: steps.length,
        userActions: userActions.length,
        byStatus,
        dropped: s.dropped,
        ...(s.skipped && { filteredOut: s.skipped }),
        redactions: s.redactions,
        truncatedBodies: entries.filter((e) => e._autodom.truncated).length,
        durationMs: Date.now() - s.startedAt,
        bodiesSavedBytes: s.bodyBytes,
        bodiesSkipped: s.bodySkipped,
        metadataDropped: s.metadataDropped,
        actions: userActions.map((a) => ({ index: a.index, action: a.action, target: a.target, requests: a.requests })),
      },
    };
    // Pending CDP promises can outlive stop. Their session closure must
    // not retain every completed request/body after its budget is released.
    s.entries.length = 0;
    s.pages.length = 0;
    s.steps.length = 0;
    s.segments.length = 0;
    s.currentPage = null;
    return result;
  }

  globalThis.AutoDOMHar = {
    init,
    start,
    stop,
    status,
    isActive,
    recordingTabs,
    noteAction,
    noteIntercept,
    endAction,
    query,
    row,
    sinceMs,
    waitFor,
    nearMisses,
    bodyOf,
    _onEvent,
    _sessions,
  };
})();
