/**
 * AutoDOM — Workflow engine ("teach a task")
 *
 * Record once, replay many times without an LLM, and self-heal when the
 * page changes. One recorder captures user and agent actions into a
 * workflow: an ordered list of steps whose targets are stored as a
 * *locator bundle* (testid, id, role + accessible name, label, placeholder,
 * text, css, xpath, bbox, shadow host path). Replay walks the bundle from
 * the most to the least stable strategy; if every strategy misses, a
 * heuristic matcher (and, when configured, the user's LLM) picks the
 * closest element and the healed locator is written back to the workflow,
 * so the next run is deterministic again.
 *
 * Exposed via globalThis.AutoDOMWorkflow = {
 *   makeEngine(ctx)  → { handlers, onRuntimeMessage, onNavigationCommitted,
 *                        onNavigationCompleted, noteAgentTool, hydrate,
 *                        runWorkflow, listWorkflows, ... }
 *   catalog          agent-surface catalog (risk tiers live in action-gate.js)
 *   pure helpers     extractVariables, substitute, toPlaywright, toMarkdown,
 *                    parseRoutine, validateWorkflow, scoreCandidate, ...
 *   _page            page-side functions (exported for unit tests)
 * }
 *
 * Page-side code runs in the extension's ISOLATED world so recorder events
 * can reach the service worker with chrome.runtime.sendMessage and so
 * nothing leaks into the page's own globals. The ISOLATED world shares the
 * DOM with the page, so element lookups and dispatched events behave the
 * same as the MAIN-world tools.
 */
(function () {
  // ─── Page-side library ───────────────────────────────────────────────
  // Serialized into the tab. Must be self-contained. Installs
  // globalThis.__autodomWfLib once per document (idempotent).
  function _pageWfLib() {
    // Keep in sync with WF_LIB_VERSION checks in the entry points below.
    const VERSION = 12;
    if (globalThis.__autodomWfLib && globalThis.__autodomWfLib.v === VERSION) {
      return { ok: true, cached: true };
    }
    const norm = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();
    const TESTID_ATTRS = ["data-testid", "data-test-id", "data-test", "data-qa", "data-cy"];
    const SENSITIVE_RE = /pass|pwd|secret|token|otp|one.?time|\bpin\b|cvv|cvc|ssn|card.?num|cc-?num|security.?code/i;
    const INTERACTIVE_SEL = [
      "a[href]", "button", "input:not([type=hidden])", "select", "textarea", "summary",
      "[role=button]", "[role=link]", "[role=checkbox]", "[role=radio]", "[role=switch]",
      "[role=tab]", "[role=menuitem]", "[role=menuitemcheckbox]", "[role=menuitemradio]",
      "[role=option]", "[role=combobox]", "[role=textbox]", "[role=searchbox]",
      "[role=slider]", "[role=spinbutton]", "[contenteditable=''],[contenteditable=true]",
      "[tabindex]:not([tabindex='-1'])", "[onclick]",
    ].join(",");
    const ROLE_SEL = {
      button: "button,input[type=button],input[type=submit],input[type=reset],input[type=image],summary,[role=button]",
      link: "a[href],[role=link]",
      textbox: "input:not([type]),input[type=text],input[type=email],input[type=tel],input[type=url],textarea,[role=textbox],[contenteditable=''],[contenteditable=true]",
      searchbox: "input[type=search],[role=searchbox]",
      checkbox: "input[type=checkbox],[role=checkbox]",
      radio: "input[type=radio],[role=radio]",
      combobox: "select,input[list],[role=combobox]",
      listbox: "select[multiple],select[size],[role=listbox]",
      spinbutton: "input[type=number],[role=spinbutton]",
      slider: "input[type=range],[role=slider]",
      option: "option,[role=option]",
      heading: "h1,h2,h3,h4,h5,h6,[role=heading]",
      img: "img,[role=img]",
    };

    const UI_SEL = '[id^="__autodom"],[id^="__bmcp"],[data-autodom-ui]';
    const looksDynamic = (s) =>
      /\d{3,}|[0-9a-f]{8,}|^:r[0-9a-z]*:?$|^(ember|ext-gen|mui-|radix-|headlessui-|react-select-)/i.test(
        String(s || ""),
      );
    const cssEsc = (s) =>
      globalThis.CSS && CSS.escape
        ? CSS.escape(String(s))
        : String(s).replace(/[^a-zA-Z0-9_-]/g, (c) => "\\" + c);
    const attrEsc = (s) => String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');

    const implicitRole = (el) => {
      const explicit = el.getAttribute && el.getAttribute("role");
      if (explicit) return explicit.split(/\s+/)[0];
      const tag = el.tagName.toLowerCase();
      const type = String(el.getAttribute("type") || "").toLowerCase();
      switch (tag) {
        case "button": case "summary": return "button";
        case "a": return el.hasAttribute("href") ? "link" : null;
        case "select": return el.multiple || el.size > 1 ? "listbox" : "combobox";
        case "textarea": return "textbox";
        case "option": return "option";
        case "img": return "img";
        case "h1": case "h2": case "h3": case "h4": case "h5": case "h6": return "heading";
        case "input":
          if (["button", "submit", "reset", "image"].includes(type)) return "button";
          if (type === "checkbox") return "checkbox";
          if (type === "radio") return "radio";
          if (type === "range") return "slider";
          if (type === "search") return "searchbox";
          if (type === "number") return "spinbutton";
          if (["", "text", "email", "tel", "url"].includes(type)) {
            return el.hasAttribute("list") ? "combobox" : "textbox";
          }
          return null;
        default:
          return el.isContentEditable ? "textbox" : null;
      }
    };

    const isField = (el) => {
      const tag = el.tagName.toLowerCase();
      if (tag === "textarea" || tag === "select") return true;
      if (tag !== "input") return false;
      const type = String(el.type || "").toLowerCase();
      return !["button", "submit", "reset", "image", "hidden"].includes(type);
    };
    const isTextField = (el) => {
      if (el.isContentEditable) return true;
      const tag = el.tagName.toLowerCase();
      if (tag === "textarea") return true;
      if (tag !== "input") return false;
      const type = String(el.type || "").toLowerCase();
      return !["button", "submit", "reset", "image", "hidden", "checkbox", "radio", "range", "color", "file"].includes(type);
    };

    const labelText = (el) => {
      try {
        if (el.labels && el.labels.length) {
          return norm(Array.from(el.labels).map((l) => l.innerText || l.textContent).join(" "));
        }
      } catch (_) {}
      const lab = el.closest && el.closest("label");
      return lab ? norm(lab.innerText || lab.textContent) : "";
    };

    const accName = (el) => {
      const aria = el.getAttribute("aria-label");
      if (aria && norm(aria)) return norm(aria);
      const lb = el.getAttribute("aria-labelledby");
      if (lb) {
        const root = el.getRootNode();
        const t = lb
          .split(/\s+/)
          .map((id) => {
            const n = (root.getElementById ? root.getElementById(id) : null) || document.getElementById(id);
            return n ? n.innerText || n.textContent : "";
          })
          .join(" ");
        if (norm(t)) return norm(t);
      }
      const tag = el.tagName.toLowerCase();
      if (tag === "input" || tag === "select" || tag === "textarea") {
        const type = String(el.type || "").toLowerCase();
        if (["button", "submit", "reset"].includes(type) && el.value) return norm(el.value);
        if (type === "image" && el.alt) return norm(el.alt);
        const l = labelText(el);
        if (l) return l;
        if (el.placeholder) return norm(el.placeholder);
        if (el.title) return norm(el.title);
        return "";
      }
      if (tag === "img") return norm(el.alt || el.title);
      const t = norm(el.innerText || el.textContent);
      if (t) return t.slice(0, 120);
      if (el.title) return norm(el.title);
      const img = el.querySelector && el.querySelector("img[alt]");
      return img ? norm(img.alt) : "";
    };

    // CSS path relative to the element's own root (document or shadow root).
    const cssPath = (el) => {
      const parts = [];
      let cur = el;
      while (cur && cur.nodeType === 1 && parts.length < 10) {
        if (cur.id && !looksDynamic(cur.id)) {
          parts.unshift("#" + cssEsc(cur.id));
          break;
        }
        let part = cur.nodeName.toLowerCase();
        const parent = cur.parentElement;
        if (parent) {
          const sibs = Array.from(parent.children).filter((n) => n.nodeName === cur.nodeName);
          if (sibs.length > 1) part += ":nth-of-type(" + (sibs.indexOf(cur) + 1) + ")";
        }
        parts.unshift(part);
        cur = parent;
      }
      return parts.join(" > ");
    };

    const xpathOf = (el) => {
      if (el.getRootNode() !== document) return null;
      const segs = [];
      let cur = el;
      while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
        const tag = cur.nodeName.toLowerCase();
        let i = 1;
        let sib = cur.previousElementSibling;
        while (sib) {
          if (sib.nodeName === cur.nodeName) i++;
          sib = sib.previousElementSibling;
        }
        segs.unshift(tag + "[" + i + "]");
        cur = cur.parentElement;
      }
      return "/html/" + segs.join("/");
    };

    const shadowHosts = (el) => {
      const hosts = [];
      let root = el.getRootNode();
      while (root && root.host) {
        hosts.unshift(cssPath(root.host));
        root = root.host.getRootNode();
      }
      return hosts;
    };

    const isSensitive = (el) => {
      if (String(el.type || "").toLowerCase() === "password") return true;
      const hay = [el.name, el.id, el.getAttribute("autocomplete"), el.getAttribute("aria-label"), el.placeholder]
        .filter(Boolean)
        .join(" ");
      return SENSITIVE_RE.test(hay);
    };

    const describe = (el, opts) => {
      const light = opts && opts.light;
      const tag = el.tagName.toLowerCase();
      const loc = { tag };
      for (const a of TESTID_ATTRS) {
        const v = el.getAttribute(a);
        if (v) { loc.testid = v; loc.testidAttr = a; break; }
      }
      if (el.id && !looksDynamic(el.id)) loc.id = el.id;
      const nameAttr = el.getAttribute("name");
      if (nameAttr && !looksDynamic(nameAttr)) loc.name = nameAttr;
      const role = implicitRole(el);
      if (role) loc.role = role;
      const an = accName(el);
      if (an) loc.accessibleName = an.slice(0, 120);
      if (isField(el)) {
        const l = labelText(el);
        if (l) loc.label = l.slice(0, 120);
        if (el.placeholder) loc.placeholder = el.placeholder;
        if (el.type) loc.inputType = String(el.type).toLowerCase();
      } else {
        const t = norm(el.innerText || el.textContent);
        if (t && t.length <= 80) loc.text = t;
      }
      loc.css = cssPath(el);
      if (!light) {
        const xp = xpathOf(el);
        if (xp) loc.xpath = xp;
      }
      const hosts = shadowHosts(el);
      if (hosts.length) loc.shadowHosts = hosts;
      const r = el.getBoundingClientRect();
      loc.bbox = {
        x: Math.round(r.x + (globalThis.scrollX || 0)),
        y: Math.round(r.y + (globalThis.scrollY || 0)),
        w: Math.round(r.width),
        h: Math.round(r.height),
      };
      return loc;
    };

    const visible = (el) => {
      try {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const cs = getComputedStyle(el);
        return cs.visibility !== "hidden" && cs.display !== "none";
      } catch (_) {
        return false;
      }
    };

    const rootFor = (loc) => {
      let root = document;
      for (const h of loc.shadowHosts || []) {
        let host = null;
        try { host = root.querySelector(h); } catch (_) {}
        if (!host || !host.shadowRoot) return null;
        root = host.shadowRoot;
      }
      return root;
    };
    const all = (root, sel) => {
      try { return Array.from(root.querySelectorAll(sel)); } catch (_) { return []; }
    };
    const center = (b) => (b ? { x: b.x + b.w / 2, y: b.y + b.h / 2 } : null);
    const distTo = (el, bbox) => {
      const c = center(bbox);
      if (!c) return 0;
      const r = el.getBoundingClientRect();
      const x = r.x + (globalThis.scrollX || 0) + r.width / 2;
      const y = r.y + (globalThis.scrollY || 0) + r.height / 2;
      return Math.hypot(x - c.x, y - c.y);
    };

    // Strategy chain, most stable first. Each returns candidate elements.
    const STRATEGIES = [
      ["testid", (root, l) => (l.testid ? all(root, "[" + (l.testidAttr || "data-testid") + '="' + attrEsc(l.testid) + '"]') : [])],
      ["id", (root, l) => (l.id ? all(root, "#" + cssEsc(l.id)) : [])],
      ["name", (root, l) => (l.name ? all(root, (l.tag || "") + '[name="' + attrEsc(l.name) + '"]') : [])],
      ["role", (root, l) => {
        if (!l.role || !l.accessibleName) return [];
        const want = norm(l.accessibleName);
        const pool = all(root, ROLE_SEL[l.role] || "[role=" + l.role + "]");
        const exact = pool.filter((e) => accName(e) === want);
        if (exact.length) return exact;
        const lw = want.toLowerCase();
        return pool.filter((e) => accName(e).toLowerCase() === lw);
      }],
      ["label", (root, l) => {
        if (!l.label) return [];
        const want = norm(l.label);
        return all(root, "input,select,textarea").filter((e) => labelText(e) === want);
      }],
      ["placeholder", (root, l) => (l.placeholder ? all(root, '[placeholder="' + attrEsc(l.placeholder) + '"]') : [])],
      ["text", (root, l) => {
        if (!l.text) return [];
        const want = norm(l.text);
        return all(root, l.tag || "*").filter((e) => norm(e.innerText || e.textContent) === want);
      }],
      ["css", (root, l) => {
        if (!l.css) return [];
        const found = all(root, l.css);
        return l.tag ? found.filter((e) => e.tagName.toLowerCase() === l.tag) : found;
      }],
      ["xpath", (root, l) => {
        if (!l.xpath || root !== document) return [];
        try {
          const n = document.evaluate(l.xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
          return n && (!l.tag || n.tagName.toLowerCase() === l.tag) ? [n] : [];
        } catch (_) { return []; }
      }],
    ];

    const resolve = (loc) => {
      if (!loc) return null;
      const root = rootFor(loc);
      if (!root) return null;
      let fallback = null;
      for (const [strategy, fn] of STRATEGIES) {
        let found = fn(root, loc);
        if (!found.length) continue;
        if (found.length > 1 && loc.tag) {
          const sameTag = found.filter((e) => e.tagName.toLowerCase() === loc.tag);
          if (sameTag.length) found = sameTag;
        }
        if (found.length > 1) {
          const vis = found.filter(visible);
          if (vis.length) found = vis;
        }
        if (found.length === 1) return { el: found[0], strategy, count: 1 };
        if (!fallback) {
          const best = found.slice().sort((a, b) => distTo(a, loc.bbox) - distTo(b, loc.bbox))[0];
          fallback = { el: best, strategy, count: found.length, ambiguous: true };
        }
      }
      return fallback;
    };

    // Interactive elements across the document and open shadow roots.
    const collectInteractive = (limit) => {
      const out = [];
      const visit = (root, depth) => {
        if (depth > 6 || out.length >= limit) return;
        for (const el of all(root, INTERACTIVE_SEL)) {
          if (out.length >= limit) return;
          if (el.closest && el.closest(UI_SEL)) continue;
          if (!visible(el) && !isField(el)) continue;
          out.push(el);
        }
        for (const host of all(root, "*")) {
          if (host.shadowRoot) visit(host.shadowRoot, depth + 1);
        }
      };
      visit(document, 0);
      return out;
    };

    let refSeq = 0;
    const refMap = new Map();
    const refOf = (el) => {
      let ref = el.getAttribute("data-autodom-ref");
      if (!ref || refMap.get(ref) !== el) {
        ref = "e" + ++refSeq;
        try { el.setAttribute("data-autodom-ref", ref); } catch (_) {}
        refMap.set(ref, el);
      }
      return ref;
    };
    const byRef = (ref) => {
      const key = String(ref || "").replace(/^@/, "");
      const el = refMap.get(key);
      return el && el.isConnected ? el : null;
    };

    const candidates = (limit) =>
      collectInteractive(limit || 300).map((el) => ({ ref: refOf(el), ...describe(el, { light: true }), visible: visible(el) }));

    const setNativeValue = (el, value) => {
      const proto =
        el.tagName === "TEXTAREA"
          ? HTMLTextAreaElement.prototype
          : el.tagName === "SELECT"
            ? HTMLSelectElement.prototype
            : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(el, value);
      else el.value = value;
    };
    const fire = (el, type, init) => el.dispatchEvent(new Event(type, { bubbles: true, composed: true, ...(init || {}) }));
    // Last element a synthetic hover landed on, so the next hover can send the
    // matching pointerout/mouseleave to it (a real pointer leaves the old target).
    let lastHover = null;
    const mouse = (el, type, extra) => {
      const r = el.getBoundingClientRect();
      const cx = r.x + r.width / 2;
      const cy = r.y + r.height / 2;
      const pressed = type === "pointerdown" || type === "mousedown";
      const released = type === "pointerup" || type === "mouseup";
      const isPointer = type.startsWith("pointer") && !!globalThis.PointerEvent;
      const opts = {
        bubbles: true, cancelable: true, composed: true, view: window,
        clientX: cx, clientY: cy,
        screenX: cx + (window.screenX || 0), screenY: cy + (window.screenY || 0),
        // Pointer events report button -1 when no button changed (moves, hover);
        // legacy mouse events always report 0.
        button: isPointer && !pressed && !released && type !== "pointercancel" ? -1 : 0,
        buttons: pressed ? 1 : 0,
        relatedTarget: (extra && extra.relatedTarget) || null,
      };
      if (isPointer) {
        // Libraries gate on pointerType === "mouse" and isPrimary; defaults are
        // "" and false, which makes them ignore the event.
        opts.pointerId = 1;
        opts.pointerType = "mouse";
        opts.isPrimary = true;
        opts.width = 1;
        opts.height = 1;
        opts.pressure = pressed ? 0.5 : 0;
      }
      const Ctor = isPointer ? PointerEvent : MouseEvent;
      el.dispatchEvent(new Ctor(type, opts));
    };
    // Scroll only when the element's centre is outside the viewport. An
    // unconditional scrollIntoView moves the background page behind a fixed
    // popup and shifts layout the caller just measured.
    const centreInView = (el) => {
      const r = el.getBoundingClientRect();
      const cx = r.x + r.width / 2;
      const cy = r.y + r.height / 2;
      return r.width > 0 && r.height > 0 && cx >= 0 && cy >= 0 && cx <= window.innerWidth && cy <= window.innerHeight;
    };

    // What an action touched, for the on-page cursor's label. Never what was
    // typed: an editable element (or any field) is named by its label, not its
    // content, and a button by its text.
    const cursorName = (el, action) => {
      let name = "";
      try {
        if (action === "fill" || action === "press" || el.isContentEditable || isField(el)) {
          name = norm(el.getAttribute("aria-label") || labelText(el) || el.placeholder || el.title || el.name || "");
        } else {
          name = accName(el);
        }
      } catch (_) {}
      return name.length > 40 ? name.slice(0, 39) + "\u2026" : name;
    };
    // The point the on-page cursor lands on, and what it should say it is doing.
    const ptr = (el, action, extra) => {
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, action, label: cursorName(el, action), ...(extra || {}) };
    };

    // ─── Fields: what fill_form does with each kind, wherever it is ───
    // A checkbox, radio or switch, also one that is only made to look like it.
    const boxOf = (el) => {
      if (el.tagName === "INPUT") return /^(checkbox|radio)$/.test(el.type) ? el.type : "";
      const role = (el.getAttribute("role") || "").toLowerCase();
      return /^(checkbox|switch|radio)$/.test(role) ? role : "";
    };
    const isOn = (el) => ("checked" in el ? !!el.checked : el.getAttribute("aria-checked") === "true");
    const hasState = (el) => "checked" in el || el.hasAttribute("aria-checked");
    const isDisabled = (el) => el.matches(":disabled") || !!el.closest('[aria-disabled="true"]');
    // Why a field cannot be set now, or "". The page may still change that, so it is waited for.
    const unusable = (el) => (isDisabled(el) ? "disabled" : el.readOnly && !boxOf(el) ? "read-only" : "");
    const YES = ["true", "on", "yes", "1", "checked"];
    const NO = ["false", "off", "no", "0", "unchecked", ""];
    // true, false, or undefined for a value that is neither. The box's own value stands for it; for
    // a radio before anything else ("no" may be the name of a choice).
    const wantedOf = (el, kind, value) => {
      const word = value.toLowerCase();
      const own = value !== "" && el.getAttribute("value") === value;
      if (own && kind === "radio") return true;
      return YES.includes(word) || (NO.includes(word) ? false : own || undefined);
    };
    // The step that sets this field: check, select or fill; or why there is none. Errors never
    // repeat the value: it may have been meant for a password field.
    const setStepOf = (el, step) => {
      const value = String(step.value == null ? "" : step.value);
      const kind = boxOf(el);
      const why = unusable(el);
      if (why) return { error: `the ${kind || "field"} is ${why}`, wait: true };
      if (!kind) return { ...step, action: el.tagName === "SELECT" ? "select" : "fill", value };
      const want = wantedOf(el, kind, value.trim());
      if (want !== undefined) return { ...step, action: "check", value: want };
      const own = kind !== "switch" && el.getAttribute("value");
      return { error: `a ${kind} does not take this value: use ${YES.join(" / ")}, or false / off / no / 0 / unchecked${own ? `, or its own value "${own}"` : ""}` };
    };
    // A page may put a box back, or change one of its own making, a moment after the click. So its
    // state is read again when the page had its turn.
    const turn = () => new Promise((r) => {
      const c = new MessageChannel();
      c.port1.onmessage = () => { c.port1.close(); r(); };
      c.port2.postMessage(0);
    });
    // The page may also confirm it only later, after a request for one. A hidden tab holds timers
    // back for 1 s, the page's and this one's, so there it is read about twice.
    const BOX_MS = 1500;
    const BOX_POLL_MS = 50;
    // mute: a box that had no state to read before the click, but may have one after it. maxMs: what
    // the call has left for waiting.
    const settled = async (el, step, res, mute, maxMs = BOX_MS) => {
      if (!res || !res.ok || step.action !== "check") return res;
      if (!hasState(el) && !mute) return res; // a label, for one
      const want = step.value !== false && step.value !== "false";
      const right = () => !el.isConnected || (hasState(el) && isOn(el) === want);
      const start = Date.now();
      await turn();
      await turn();
      while (!right() && Date.now() - start < Math.min(BOX_MS, maxMs)) await sleep(BOX_POLL_MS);
      if (right() || !hasState(el)) return res;
      return { ok: false, error: `the page did not take it: the ${boxOf(el) || "box"} is ${want ? "not ticked" : "still ticked"}. It may have put it back` };
    };
    // Does what setStepOf said, and says what came of it.
    const setField = async (el, how, maxMs) => {
      const mute = how.action === "check" && !hasState(el);
      const notKnown = (then) => ({ ok: false, error: `It is not known whether the ${boxOf(el)} is ticked: it does not say so (no aria-checked). ${then}` });
      if (mute && !how.value) return notKnown("Nothing was done; use click if it has to change.");
      const res = await settled(el, how, act(el, how), mute, maxMs);
      return mute && res.ok && el.isConnected && !hasState(el) ? notKnown("It was clicked once.") : res;
    };
    // Kinds of input that keep only certain values: the browser changes or drops any other.
    const KINDS = {
      date: "YYYY-MM-DD", time: "HH:MM", month: "YYYY-MM", week: "YYYY-Www", "datetime-local": "YYYY-MM-DDTHH:MM",
      color: "#rrggbb", number: "a number", range: "a number",
    };
    const took = (type, now, value) => {
      if (type === "color") return now.toLowerCase() === value.toLowerCase();
      if (type === "range" || type === "number") return value === "" ? now === "" : now !== "" && Number(now) === Number(value);
      return value === "" || now !== "";
    };

    const act = (el, step) => {
      try { if (!centreInView(el)) el.scrollIntoView({ block: "center", inline: "nearest" }); } catch (_) {}
      const action = step.action;
      if (action === "click" || action === "dblclick") {
        for (const t of ["pointerover", "mouseover", "pointerdown", "mousedown"]) mouse(el, t);
        try { el.focus({ preventScroll: true }); } catch (_) {}
        for (const t of ["pointerup", "mouseup"]) mouse(el, t);
        el.click();
        if (action === "dblclick") mouse(el, "dblclick");
        return { ok: true, _autodomPointer: ptr(el, action) };
      }
      if (action === "hover") {
        const prev = lastHover && lastHover !== el && lastHover.isConnected ? lastHover : null;
        if (prev) {
          for (const t of ["pointerout", "mouseout", "pointerleave", "mouseleave"]) mouse(prev, t, { relatedTarget: el });
        }
        for (const t of ["pointerover", "pointerenter", "mouseover", "mouseenter", "mousemove"]) mouse(el, t, { relatedTarget: prev });
        lastHover = el;
        return { ok: true, _autodomPointer: ptr(el, "hover") };
      }
      if (action === "fill") {
        const value = String(step.value == null ? "" : step.value);
        try { el.focus({ preventScroll: true }); } catch (_) {}
        if (el.isContentEditable && !isField(el)) {
          el.textContent = step.append ? (el.textContent || "") + value : value;
          fire(el, "input");
          return { ok: true, _autodomPointer: ptr(el, "fill") };
        }
        const type = el.tagName === "INPUT" ? el.type : "";
        if (boxOf(el)) return { ok: false, error: `a ${boxOf(el)} takes no text: use fill_form with true or false, or click` };
        if (type === "file") return { ok: false, error: "a file field takes no text: use upload_file" };
        if (/^(button|submit|reset|image)$/.test(type)) return { ok: false, error: "a button takes no text: use click" };
        if (!("value" in el)) return { ok: false, error: `Cannot type into <${el.tagName.toLowerCase()}>: it is not a text field` };
        const before = el.value;
        const next = step.append ? String(el.value || "") + value : value;
        setNativeValue(el, next);
        if (KINDS[type] && !took(type, el.value, next)) {
          setNativeValue(el, before);
          return { ok: false, error: `a field of type ${type} does not take this value: use ${KINDS[type]}${type === "range" ? ` from ${el.min || 0} to ${el.max || 100}, in steps of ${el.step || 1}` : ""}` };
        }
        fire(el, "input");
        fire(el, "change");
        return { ok: true, _autodomPointer: ptr(el, "fill") };
      }
      if (action === "select") {
        if (el.tagName !== "SELECT") {
          el.click();
          return { ok: true, note: "custom select clicked", _autodomPointer: ptr(el, "select") };
        }
        const opts = Array.from(el.options);
        const want = step.value == null ? "" : String(step.value);
        const wantText = norm(step.optionText || "");
        const opt =
          (step.index != null && opts[step.index]) ||
          (want !== "" && opts.find((o) => o.value === want)) ||
          (wantText && opts.find((o) => norm(o.text) === wantText)) ||
          (want !== "" && opts.find((o) => norm(o.text) === norm(want))) ||
          (want === "" && !wantText && step.index == null && opts.find((o) => o.value === ""));
        if (!opt) {
          const names = opts.slice(0, 8).map((o) => JSON.stringify(norm(o.text).slice(0, 40)));
          return { ok: false, error: `option not found. The list has ${names.length ? names.join(", ") : "no options"}${opts.length > names.length ? ` and ${opts.length - names.length} more` : ""}` };
        }
        setNativeValue(el, opt.value);
        fire(el, "input");
        fire(el, "change");
        return { ok: true, _autodomPointer: ptr(el, "select") };
      }
      if (action === "check") {
        const want = step.value !== false && step.value !== "false";
        const kind = boxOf(el);
        if (isOn(el) !== want) {
          if (isDisabled(el)) return { ok: false, error: `the ${kind || "box"} is disabled` };
          if (kind === "radio" && !want) return { ok: false, error: "a radio cannot be unticked: choose another one of its group" };
          el.click();
        }
        return { ok: true, _autodomPointer: ptr(el, "check") };
      }
      if (action === "press") {
        // "Control+Shift+A" style combinations; a lone "+" is the key itself.
        const parts = String(step.key || "Enter").split("+");
        const key = parts.pop() || "+";
        const has = (re) => parts.some((p) => re.test(p));
        const code = /^[a-z]$/i.test(key) ? "Key" + key.toUpperCase() : /^\d$/.test(key) ? "Digit" + key : key;
        const init = {
          key,
          code,
          bubbles: true,
          cancelable: true,
          composed: true,
          ctrlKey: has(/^(control|ctrl)$/i),
          shiftKey: has(/^shift$/i),
          altKey: has(/^alt$/i),
          metaKey: has(/^(meta|cmd|command)$/i),
        };
        try { el.focus({ preventScroll: true }); } catch (_) {}
        const down = new KeyboardEvent("keydown", init);
        const notCancelled = el.dispatchEvent(down);
        el.dispatchEvent(new KeyboardEvent("keypress", init));
        el.dispatchEvent(new KeyboardEvent("keyup", init));
        // Synthetic Enter does not submit forms natively.
        if (key === "Enter" && notCancelled && el.form && el.tagName === "INPUT") {
          try { el.form.requestSubmit ? el.form.requestSubmit() : el.form.submit(); } catch (_) {}
        }
        // Key names are fine to show; a lone character may be part of typed text.
        return { ok: true, _autodomPointer: ptr(el, "press", { key: String(step.key || "Enter").length > 1 ? String(step.key || "Enter") : "key" }) };
      }
      return { ok: false, error: "unsupported action: " + action };
    };

    const checkAssert = (a) => {
      if (!a) return { ok: true };
      const val = String(a.value == null ? "" : a.value);
      if (a.type === "url") return { ok: location.href.includes(val) };
      if (a.type === "text") return { ok: norm(document.body && document.body.innerText).includes(norm(val)) };
      if (a.type === "title") return { ok: document.title.includes(val) };
      if (a.type === "visible") {
        const hit = resolve(a.locator);
        return { ok: !!(hit && visible(hit.el)) };
      }
      if (a.type === "hidden") {
        const hit = resolve(a.locator);
        return { ok: !(hit && visible(hit.el)) };
      }
      return { ok: false, error: "unknown assert type: " + a.type };
    };

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    // What the field held before a step changed it, so a run can be undone.
    // Sensitive fields only record whether they were empty (never the value).
    // Longer values are not kept: restoring a cut-off prefix would delete
    // the rest of the text.
    const MAX_PREV_CHARS = 20000;
    const prevOf = (el, step) => {
      try {
        if (step.action === "fill") {
          const cur = el.isContentEditable && !isField(el) ? el.textContent || "" : String(el.value == null ? "" : el.value);
          if (isSensitive(el)) return cur === "" ? { kind: "value", value: "" } : { kind: "none", reason: "sensitive field had a value" };
          if (cur.length > MAX_PREV_CHARS) return { kind: "none", reason: `previous value too long to keep (${cur.length} characters)` };
          return { kind: "value", value: cur };
        }
        if (step.action === "select") return { kind: "value", value: String(el.value == null ? "" : el.value) };
        if (step.action === "check") {
          if (!hasState(el)) return { kind: "none", reason: "it does not say whether it was ticked" };
          if (boxOf(el) === "radio" && !isOn(el)) return { kind: "none", reason: el.type === "radio" ? "a radio cannot be unticked, and none was chosen before" : "a radio cannot be unticked" };
          return { kind: "check", value: isOn(el) };
        }
      } catch (_) {}
      return null;
    };

    // What a field holds now, as compared by undo (value, or checked state).
    const currentOf = (el, action) => {
      if (action === "check") return String(isOn(el));
      return el.isContentEditable && !isField(el) ? el.textContent || "" : String(el.value == null ? "" : el.value);
    };
    // FNV-1a: lets undo check "still what the call wrote" without keeping it.
    const hashOf = (str) => {
      let h = 0x811c9dc5;
      for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
      }
      return h.toString(16) + ":" + str.length;
    };
    // Choosing a radio is undone by choosing the one that was chosen before, not by unticking it.
    const chosenBefore = (el, step) => {
      if (step.action !== "check" || el.type !== "radio" || el.checked || !el.name) return null;
      return all(el.form || el.getRootNode(), "input[type=radio]").find((r) => r.checked && r.name === el.name && r.form === el.form) || null;
    };
    // What undoes a step, read before it is done: prev, and the element to put back when it is not el.
    const undoOf = (el, step) => {
      const other = chosenBefore(el, step);
      return other ? { other, prev: { kind: "check", value: true } } : { other: null, prev: prevOf(el, step) };
    };
    // Undo info for a run_code call: where it acted and what it left behind.
    const undoInfoOf = (el, step) => ({
      after: describe(el),
      origin: location.origin,
      afterHash: hashOf(currentOf(el, step.action)),
    });
    // Put a field back, but only on the same origin and only when it still
    // holds what the call wrote (otherwise the user or page changed it).
    const restoreField = async (origin, locator, expectedHash, step) => {
      if (origin && location.origin !== origin) return { ok: false, conflict: true, error: "page origin changed (" + location.origin + "); not restored" };
      const hit = resolve(locator);
      if (!hit) return { ok: false, error: "element not found" };
      if (expectedHash && hashOf(currentOf(hit.el, step.action)) !== expectedHash) {
        return { ok: false, conflict: true, error: "the field changed after the call; not restored" };
      }
      const res = await settled(hit.el, step, act(hit.el, step));
      return { ...res, strategy: hit.strategy };
    };

    // Resolve without acting (dry run). Reports what a run would do.
    const resolveOnly = (step) => {
      if (step.action === "assert") {
        const res = checkAssert(step.assert);
        return { ok: true, found: !!res.ok, note: res.ok ? "assertion holds now" : "assertion does not hold on the current page" };
      }
      if (!step.locator) return { ok: true, found: true, note: "no target" };
      const hit = resolve(step.locator);
      if (!hit) return { ok: true, found: false };
      return {
        ok: true,
        found: true,
        strategy: hit.strategy,
        ambiguous: !!hit.ambiguous,
        matches: hit.count,
        visible: visible(hit.el),
        target: describe(hit.el, { light: true }),
      };
    };

    // Vision fallback: number the on-screen interactive elements so a vision
    // model can name one. Boxes are removed again with clearMarks().
    const MARK_ID = "__autodom_wf_marks";
    const clearMarks = () => {
      const old = document.getElementById(MARK_ID);
      if (old) old.remove();
      return { ok: true };
    };
    // byRef labels each box with its @eN ref (annotated screenshots), so a
    // model can act on what it sees with click {ref}.
    const markCandidates = (limit, nearBbox, opts) => {
      const byRef = !!(opts && opts.byRef);
      const max = byRef ? Math.max(1, Math.min(150, Number(limit) || 60)) : 60;
      clearMarks();
      if (nearBbox && Number.isFinite(nearBbox.y)) {
        const top = Math.max(0, nearBbox.y - innerHeight / 2);
        if (Math.abs(top - (globalThis.scrollY || 0)) > innerHeight / 3) globalThis.scrollTo(0, top);
      }
      const layer = document.createElement("div");
      layer.id = MARK_ID;
      layer.setAttribute("data-autodom-ui", "");
      layer.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
      const marks = [];
      for (const el of collectInteractive(limit || 120)) {
        if (!visible(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) continue;
        const n = marks.length + 1;
        const ref = refOf(el);
        const box = document.createElement("div");
        box.style.cssText = "position:fixed;border:2px solid #e11d48;box-sizing:border-box;left:" + r.left + "px;top:" + r.top + "px;width:" + r.width + "px;height:" + r.height + "px;";
        const tag = document.createElement("span");
        tag.textContent = byRef ? ref : String(n);
        // Inside the box when there is no room above it.
        tag.style.cssText = "position:absolute;left:-2px;top:" + (r.top < 14 ? "0" : "-14px") + ";background:#e11d48;color:#fff;font:700 11px/12px system-ui,sans-serif;padding:0 3px;border-radius:2px;";
        box.appendChild(tag);
        layer.appendChild(box);
        marks.push({ n, ref, ...describe(el, { light: true }) });
        if (marks.length >= max) break;
      }
      document.documentElement.appendChild(layer);
      return { ok: true, marks, viewport: { w: innerWidth, h: innerHeight } };
    };

    // Remove storage keys a step added (undo). Only for the recorded origin.
    const removeStorage = (origin, local, session) => {
      if (origin && location.origin !== origin) return { ok: false, error: "page origin changed (" + location.origin + ")" };
      let removed = 0;
      for (const k of local || []) { try { localStorage.removeItem(k); removed++; } catch (_) {} }
      for (const k of session || []) { try { sessionStorage.removeItem(k); removed++; } catch (_) {} }
      return { ok: true, removed };
    };

    // Asks the worker, right before a step of a run touches the page, whether it still may. So a
    // cancelled run never acts late, and a step that did act is known even when the page cannot
    // answer any more. token: the run's step; without one there is no run to ask.
    const mayAct = async (token, about) => {
      if (!token) return true;
      try {
        return (await chrome.runtime.sendMessage({ type: "AUTODOM_WF_ACT", token, ...about }))?.go === true;
      } catch (_) {
        return false; // the worker, and the run with it, is gone
      }
    };
    const REFUSED = { ok: false, cancelled: true, error: "the run was cancelled" };
    const usable = (el) => visible(el) || isField(el);
    // The question for this element: "yes", "no", or "gone" when the page took the element away
    // meanwhile. The worker then knows that nothing was done.
    const askToAct = async (token, hit, step) => {
      const { other, prev } = undoOf(hit.el, step);
      const wasUsable = usable(hit.el);
      const about = { strategy: hit.strategy, after: describe(hit.el), ...(other ? { undoAt: describe(other) } : {}), ...(prev ? { prev, origin: location.origin } : {}) };
      if (!(await mayAct(token, about))) return "no";
      if (hit.el.isConnected && (usable(hit.el) || !wasUsable)) return "yes";
      return (await mayAct(token, { gone: true })) ? "gone" : "no";
    };

    // Resolve the step's target (polling until timeout) and act on it.
    const runStep = async (step, timeoutMs, token) => {
      const deadline = Date.now() + Math.max(200, timeoutMs || 5000);
      if (step.action === "assert") {
        let res;
        do {
          res = checkAssert(step.assert);
          if (res.ok || res.error) break;
          await sleep(150);
        } while (Date.now() < deadline);
        return res.ok ? { ok: true } : { ok: false, error: res.error || "assertion failed: " + JSON.stringify(step.assert) };
      }
      if (step.action === "scroll") {
        if (!(await mayAct(token, {}))) return REFUSED;
        globalThis.scrollTo(step.x || 0, step.y || 0);
        return { ok: true };
      }
      let hit;
      let wasGone = false; // then only one that can be used will do, also when the time is up
      for (;;) {
        do {
          if (step.ref) {
            const el = byRef(step.ref);
            hit = el ? { el, strategy: "ref", count: 1 } : null;
          } else {
            hit = resolve(step.locator);
          }
          // A box that is still disabled may be enabled within the step's time, unless it is right already.
          const waits = hit && step.action === "check" && isDisabled(hit.el) && !(hasState(hit.el) && isOn(hit.el) === (step.value !== false && step.value !== "false"));
          if (hit && usable(hit.el) && !waits) break;
          await sleep(150);
        } while (Date.now() < deadline);
        if (!hit || (wasGone && !usable(hit.el))) return { ok: false, notFound: true, error: "element not found" };
        const answer = await askToAct(token, hit, step);
        if (answer === "no") return REFUSED;
        if (answer === "yes") break;
        wasGone = true;
        if (Date.now() >= deadline) return { ok: false, notFound: true, error: "element not found" };
      }
      const { other, prev } = undoOf(hit.el, step);
      const res = await settled(hit.el, step, act(hit.el, step));
      return {
        ...res,
        ...(other ? { undoAt: describe(other) } : {}),
        ...(prev ? { origin: location.origin, afterHash: hashOf(currentOf(other || hit.el, step.action)) } : {}),
        strategy: hit.strategy,
        ambiguous: !!hit.ambiguous,
        matches: hit.count,
        after: describe(hit.el),
        ...(prev ? { prev } : {}),
      };
    };

    const actOnRef = (ref, step) => {
      const el = byRef(ref);
      if (!el) return { ok: false, error: "stale or unknown ref: " + ref };
      const { other, prev } = undoOf(el, step);
      const res = act(el, step);
      return { ...res, strategy: "ref", after: describe(el), ...(other ? { undoAt: describe(other) } : {}), ...(step.undo ? undoInfoOf(el, step) : {}), ...(prev ? { prev } : {}) };
    };
    // The same for a run, whose step this heals.
    const healOnRef = async (ref, step, token) => {
      const el = byRef(ref);
      const answer = el && (await askToAct(token, { el, strategy: "ref" }, step));
      if (answer === "no") return REFUSED;
      return answer === "yes" ? settled(el, step, actOnRef(ref, step)) : { ok: false, notFound: true, error: "stale or unknown ref: " + ref };
    };

    // Cheap page digest for before/after step diffs.
    const digest = () => {
      let h = 0;
      const text = (document.body && document.body.innerText) || "";
      for (let i = 0; i < text.length; i += 7) h = (h * 31 + text.charCodeAt(i)) | 0;
      let storageKeys = [];
      try { storageKeys = Object.keys(localStorage).slice(0, 200); } catch (_) {}
      let sessionKeys = [];
      try { sessionKeys = Object.keys(sessionStorage).slice(0, 200); } catch (_) {}
      const cookieNames = document.cookie
        ? document.cookie.split(";").map((c) => c.split("=")[0].trim()).filter(Boolean).slice(0, 200)
        : [];
      return {
        url: location.href,
        title: document.title,
        textHash: h,
        textLength: text.length,
        elementCount: document.getElementsByTagName("*").length,
        storageKeys,
        sessionKeys,
        cookieNames,
      };
    };

    // ── Recorder ──
    // Small non-interactive "● Recording workflow" chip (Features →
    // overlayRecordingIndicator). Closed shadow root so page CSS cannot
    // touch it, data-autodom-ui so the recorder and candidate scans skip
    // it, pointer-events:none so it never eats a click being recorded.
    const CHIP_ID = "__autodom_wf_rec_chip";
    const removeChip = () => {
      const old = document.getElementById(CHIP_ID);
      if (old) old.remove();
    };
    const showChip = () => {
      if (document.getElementById(CHIP_ID)) return;
      const host = document.createElement("div");
      host.id = CHIP_ID;
      host.setAttribute("data-autodom-ui", "");
      host.setAttribute("aria-hidden", "true");
      host.style.cssText = "all:initial;position:fixed;left:12px;bottom:12px;z-index:2147483646;pointer-events:none;";
      const root = host.attachShadow({ mode: "closed" });
      const style = document.createElement("style");
      style.textContent =
        ".chip{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;" +
        "background:rgba(17,24,39,.88);color:#fff;font:600 12px/16px system-ui,-apple-system,sans-serif;" +
        "box-shadow:0 2px 8px rgba(0,0,0,.25);pointer-events:none;user-select:none}" +
        ".dot{width:8px;height:8px;border-radius:50%;background:#ef4444;animation:p 1.4s ease-in-out infinite}" +
        "@keyframes p{50%{opacity:.35}}" +
        "@media (prefers-reduced-motion:reduce){.dot{animation:none}}";
      const chip = document.createElement("div");
      chip.className = "chip";
      const dot = document.createElement("span");
      dot.className = "dot";
      const label = document.createElement("span");
      label.textContent = "Recording workflow";
      chip.append(dot, label);
      root.append(style, chip);
      document.documentElement.appendChild(host);
    };
    let rec = null;
    const startRecording = (nonce, opts) => {
      const indicator = !opts || opts.indicator !== false;
      if (rec && rec.nonce === nonce) {
        if (indicator) showChip();
        else removeChip();
        return { ok: true, alreadyRunning: true };
      }
      if (rec) stopRecording();
      const lastFilled = new WeakMap();
      const send = (step) => {
        try {
          chrome.runtime.sendMessage({
            type: "AUTODOM_WF_STEP",
            nonce,
            step: { ...step, url: location.href, t: Date.now() },
          });
        } catch (_) {}
      };
      const deepTarget = (ev) => {
        const path = ev.composedPath ? ev.composedPath() : [];
        return path.find((n) => n && n.nodeType === 1) || ev.target;
      };
      const CLICKABLE =
        "button,a[href],[role=button],[role=link],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=tab],[role=option],[role=switch],[role=checkbox],[role=radio],input,select,textarea,label,summary,[data-testid],[onclick]";
      const fillStep = (el) => {
        const value = el.isContentEditable && !isField(el) ? norm(el.innerText) : String(el.value || "");
        if (lastFilled.get(el) === value) return null;
        lastFilled.set(el, value);
        const secret = isSensitive(el);
        return { action: "fill", locator: describe(el), ...(secret ? { secret: true, value: "" } : { value: value.slice(0, 4000) }) };
      };
      let lastClick = { el: null, at: 0 };
      const onClick = (ev) => {
        const raw = deepTarget(ev);
        if (!raw || !raw.closest) return;
        if (raw.closest(UI_SEL)) return;
        // Second click of a double-click is recorded by onDblClick.
        if (ev.detail === 2) return;
        const t = raw.closest(CLICKABLE) || raw;
        const tag = t.tagName.toLowerCase();
        // Fields are recorded from change/keydown; labels just forward focus/clicks.
        if (tag === "label" || tag === "option" || (isField(t) && tag !== "select" && !["checkbox", "radio"].includes(String(t.type).toLowerCase()))) return;
        if (tag === "select") return;
        if (tag === "input" && ["checkbox", "radio"].includes(String(t.type).toLowerCase())) return;
        // One user gesture can reach here twice (label forwarding): keep one.
        const now = Date.now();
        if (lastClick.el === t && now - lastClick.at < 400) return;
        lastClick = { el: t, at: now };
        send({ action: "click", locator: describe(t) });
      };
      const onDblClick = (ev) => {
        const raw = deepTarget(ev);
        if (!raw || !raw.closest || raw.closest(UI_SEL)) return;
        const t = raw.closest(CLICKABLE) || raw;
        send({ action: "dblclick", locator: describe(t), replacesPrevious: true });
      };
      const onChange = (ev) => {
        const t = deepTarget(ev);
        if (!t || !t.tagName || (t.closest && t.closest(UI_SEL))) return;
        const tag = t.tagName.toLowerCase();
        const type = String(t.type || "").toLowerCase();
        if (tag === "select") {
          const opt = t.options[t.selectedIndex];
          send({ action: "select", locator: describe(t), value: t.value, optionText: opt ? norm(opt.text) : "" });
        } else if (type === "checkbox" || type === "radio") {
          send({ action: "check", locator: describe(t), value: !!t.checked });
        } else if (type === "file") {
          send({ action: "upload", locator: describe(t), note: "file uploads are not replayed; use upload_file" });
        } else if (isTextField(t)) {
          const s = fillStep(t);
          if (s) send(s);
        }
      };
      const onKey = (ev) => {
        if (ev.key !== "Enter" && ev.key !== "Escape") return;
        const t = deepTarget(ev);
        if (!t || !t.tagName || (t.closest && t.closest(UI_SEL))) return;
        if (ev.key === "Enter" && !isTextField(t)) return;
        if (isTextField(t)) {
          const s = fillStep(t);
          if (s) send(s);
        }
        send({ action: "press", key: ev.key, locator: describe(t) });
      };
      const onFocusOut = (ev) => {
        const t = deepTarget(ev);
        if (t && t.isContentEditable && !isField(t)) {
          const s = fillStep(t);
          if (s) send(s);
        }
      };
      document.addEventListener("click", onClick, true);
      document.addEventListener("dblclick", onDblClick, true);
      document.addEventListener("change", onChange, true);
      document.addEventListener("keydown", onKey, true);
      document.addEventListener("focusout", onFocusOut, true);
      rec = {
        nonce,
        stop() {
          document.removeEventListener("click", onClick, true);
          document.removeEventListener("dblclick", onDblClick, true);
          document.removeEventListener("change", onChange, true);
          document.removeEventListener("keydown", onKey, true);
          document.removeEventListener("focusout", onFocusOut, true);
        },
      };
      if (indicator) {
        try { showChip(); } catch (_) {}
      }
      return { ok: true, started: true };
    };
    const stopRecording = () => {
      try { removeChip(); } catch (_) {}
      if (!rec) return { ok: true, wasRecording: false };
      try { rec.stop(); } catch (_) {}
      rec = null;
      return { ok: true, wasRecording: true };
    };

    // ─── Target lookup shared by the action tools ─────────────────────
    // Order: @eN ref, document, "host >>> inner" chain, open shadow roots,
    // visible text. The deep searches only run when the document misses.
    const queryShadow = (sel) => {
      const visit = (root, depth) => {
        for (const host of all(root, "*")) {
          const sr = host.shadowRoot;
          if (!sr) continue;
          const hit = sr.querySelector(sel) || (depth < 6 ? visit(sr, depth + 1) : null);
          if (hit) return hit;
        }
        return null;
      };
      return visit(document, 0);
    };
    const queryText = (text) => {
      const scan = (root, depth) => {
        const base = root.body || root;
        const walker = document.createTreeWalker(base, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const parent = walker.currentNode.parentElement;
          if (!parent || /^(SCRIPT|STYLE|NOSCRIPT)$/.test(parent.tagName) || parent.closest(UI_SEL)) continue;
          if (walker.currentNode.textContent.trim().includes(text)) return parent;
        }
        if (depth >= 6) return null;
        for (const host of all(base, "*")) {
          const hit = host.shadowRoot && scan(host.shadowRoot, depth + 1);
          if (hit) return hit;
        }
        return null;
      };
      return scan(document, 0);
    };
    // As visible() in pageScan (context-targets.js).
    const shows = (el) => visible(el) && (!el.checkVisibility || el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
    const acceptsAction = (el, action) => {
      if (!shows(el)) return false;
      if (el.closest("[inert]") || (action !== "hover" && el.closest(':disabled,[aria-disabled="true"]'))) return false;
      if (action === "fill") return !el.readOnly && (el.isContentEditable || el.matches("input,textarea,select"));
      return action !== "select" || el.localName === "select" || typeof el.click === "function";
    };
    // For fill_form. A box that is styled is often drawn by its label, with the input itself invisible.
    const isShownField = (el) =>
      !el.closest("[inert]") && (shows(el) || Array.from(el.labels || []).some(shows)) &&
      (el.isContentEditable || el.matches("input,textarea,select") || !!boxOf(el));
    const settable = (el) => isShownField(el) && !unusable(el);
    // Component libraries lay a transparent box over what they draw. It counts when nothing else does.
    const isClearBox = (el) => !!boxOf(el) && !isShownField(el) && !el.closest("[inert]") && visible(el) && (!el.checkVisibility || el.checkVisibility({ checkVisibilityCSS: true }));
    const accepts = (el, action) => (action === "set" ? settable(el) || (isClearBox(el) && !unusable(el)) : acceptsAction(el, action));
    // The shadow root at the end of these hosts, or { error }. Throws on an invalid selector.
    const rootAt = (hostPath) => {
      if (!Array.isArray(hostPath)) return { error: "hostPath must be an array of host selectors" };
      let root = document;
      for (const hostSelector of hostPath) {
        const hosts = root.querySelectorAll(hostSelector);
        if (hosts.length !== 1) return { error: "Missing or ambiguous shadow host: " + hostSelector };
        root = hosts[0].shadowRoot;
        if (!root) return { error: "Shadow root inaccessible or closed: " + hostSelector };
      }
      return { root };
    };
    // Throws on an invalid selector; runAction reports it.
    const find = (target, step) => {
      const t = target || {};
      if (t.hostPath !== undefined) {
        const { root, error } = rootAt(t.hostPath);
        if (error) return { error };
        let el;
        if (t.ref) {
          el = byRef(t.ref);
          if (el?.getRootNode() !== root) return null;
        } else if (t.active) {
          el = root.activeElement;
        } else if (t.selector) {
          const hits = root.querySelectorAll(t.selector);
          if (hits.length > 1) return { error: "Ambiguous selector in target root: " + t.selector };
          el = hits[0];
        } else if (t.text) {
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const parent = node.parentElement;
            if (!parent || parent.closest(UI_SEL + ",script,style,noscript") || !node.textContent.includes(t.text)) continue;
            if (el && el !== parent) return { error: "Ambiguous text in target root: " + t.text };
            el = parent;
          }
        }
        if (el && t.actionableOnly && !accepts(el, step?.action)) return { error: "Target no longer actionable" };
        return el ? { el, via: root === document ? "document" : "shadow" } : null;
      }
      if (t.checkContexts && !t.ref && !t.active) {
        // Pages with multiple roots need the worker's read-only cross-frame
        // probe. Flat pages can confirm uniqueness and act in this same call.
        if (window.frames.length || !t.selector || t.selector.includes(">>>")) return { needsContext: true };
        const nodes = document.createTreeWalker(document, NodeFilter.SHOW_ELEMENT);
        let visited = 0;
        for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
          if (++visited > 1800 || node.shadowRoot ||
              (node.localName.includes("-") && globalThis.chrome?.dom?.openOrClosedShadowRoot?.(node))) {
            return { needsContext: true };
          }
        }
        const hits = document.querySelectorAll(t.selector);
        if (hits.length > 1) return { needsContext: true };
        return hits.length && accepts(hits[0], step?.action) ? { el: hits[0], via: "document" } : null;
      }
      if (t.ref) {
        const el = byRef(t.ref);
        return el ? { el, via: "ref" } : null;
      }
      if (t.active) {
        let el = document.activeElement || document.body;
        while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
        return el ? { el, via: "document" } : null;
      }
      if (t.selector) {
        const sel = String(t.selector);
        if (sel.includes(">>>")) {
          const parts = sel.split(">>>").map((p) => p.trim());
          let root = document;
          let el = null;
          for (let i = 0; i < parts.length; i++) {
            el = root.querySelector(parts[i]);
            if (!el) return null;
            if (i < parts.length - 1) {
              if (!el.shadowRoot) return null;
              root = el.shadowRoot;
            }
          }
          return { el, via: "shadow" };
        }
        const el = document.querySelector(sel);
        if (el) return { el, via: "document" };
        const deep = queryShadow(sel);
        return deep ? { el: deep, via: "shadow" } : null;
      }
      if (t.text) {
        const el = queryText(String(t.text));
        return el ? { el, via: el.getRootNode() === document ? "document" : "shadow" } : null;
      }
      return null;
    };
    // miss:true tells the service worker to try the tab's other frames.
    const runAction = (target, step) => {
      let hit;
      try {
        hit = find(target, step);
      } catch (e) {
        return { ok: false, error: "Invalid selector: " + ((target && target.selector) || "") };
      }
      if (!hit) return { ok: false, miss: true };
      if (hit.needsContext || hit.error) return { ok: false, ...hit };
      const el = hit.el;
      // step.undo: also report what the field held before (run_code undo).
      const prev = step && step.undo ? prevOf(el, step) : null;
      const res = step && step.action ? act(el, step) : { ok: true };
      return {
        ...res,
        ...(step && step.undo ? { ...undoInfoOf(el, step), ...(prev ? { prev } : {}) } : {}),
        via: hit.via,
        tag: el.tagName,
        text: norm(el.textContent).slice(0, 100),
        ...("value" in el && !isSensitive(el) ? { value: String(el.value == null ? "" : el.value) } : {}),
        ...(el.tagName === "SELECT" && el.selectedIndex >= 0 ? { selectedText: el.options[el.selectedIndex].text } : {}),
        ...(hit.via === "shadow" ? { hosts: shadowHosts(el) } : {}),
      };
    };
    // The action "set": what fill_form does to one field. `did` is the action it came to.
    const runSet = async (target, step) => {
      let hit;
      try {
        hit = find(target, step);
      } catch (e) {
        return { ok: false, error: "Invalid selector: " + ((target && target.selector) || "") };
      }
      if (!hit) return { ok: false, miss: true };
      if (hit.needsContext || hit.error) return { ok: false, ...hit };
      const { el } = hit;
      const how = setStepOf(el, step);
      if (how.error) return { ok: false, ...(how.wait ? { miss: true, unusable: how.error } : { error: how.error }) };
      const { other, prev } = step.undo ? undoOf(el, how) : {};
      const res = await setField(el, how, step.maxMs);
      return {
        ...res,
        did: how.action,
        ...(step.undo ? { ...undoInfoOf(other || el, how), ...(prev ? { prev } : {}) } : {}),
        via: hit.via,
        tag: el.tagName,
        ...(hit.via === "shadow" ? { hosts: shadowHosts(el) } : {}),
      };
    };
    // fill_form in a frame or a shadow root: each field by its own selector in that root. A custom
    // element may have a value that only the page's own world sees: `custom`, for the worker.
    // Fields are done in their order, because later ones may depend on earlier ones. So it stops before a
    // custom element, before a field that is not ready (`waiting`; the worker, whose clock no hidden tab
    // holds back, asks again from there), and after one that took its time (`more`), so that a cancelled
    // call goes no further. giveUp: do not wait for the first one. maxMs: see settled.
    const ROUND_MS = 100;
    const fillFields = async (hostPath, fields, giveUp, maxMs) => {
      const start = Date.now();
      const { root, error } = rootAt(hostPath);
      if (error) return { error };
      const results = [];
      for (const { selector, value } of fields) {
        const hits = Array.from(root.querySelectorAll(selector));
        // The one that can be set, else one that shows but is not ready; a hidden one only when it is alone.
        const ready = hits.filter(settable);
        const clear = hits.filter(isClearBox);
        const el = ready[0] || hits.find(isShownField) || clear[0] || hits[0];
        const failed = ready.length > 1 || (hits.length > 1 && !isShownField(el) && clear.length !== 1) ? "Ambiguous field" : !el ? "Not found" : null;
        if (failed) { results.push({ selector, error: failed }); continue; }
        if (el.localName.includes("-") && !el.isContentEditable && !boxOf(el)) return { success: true, results, custom: true };
        const how = setStepOf(el, { action: "set", value });
        if (how.wait && !(giveUp && !results.length)) return { success: true, results, waiting: true };
        const res = how.error ? how : await setField(el, how, maxMs);
        results.push({ selector, ...(res.ok ? { success: true } : { error: res.error }) });
        if (Date.now() - start > ROUND_MS && results.length < fields.length) return { success: true, results, more: true };
      }
      return { success: true, results };
    };
    const runActions = (list) => list.map(([target, step]) => runAction(target, step));

    // Accessibility snapshot: the service worker tagged elements with
    // data-autodom-ax="<token>" over CDP. Give each an @eN ref (so click,
    // type_text, ... accept it) and drop the tag.
    const adoptAx = () => {
      const refs = {};
      const visit = (root, depth) => {
        for (const el of all(root, "[data-autodom-ax]")) {
          refs[el.getAttribute("data-autodom-ax")] = refOf(el);
          el.removeAttribute("data-autodom-ax");
        }
        if (depth >= 6) return;
        for (const host of all(root, "*")) if (host.shadowRoot) visit(host.shadowRoot, depth + 1);
      };
      visit(document, 0);
      return { ok: true, refs };
    };

    // ─── Post-action observation ──────────────────────────────────────
    // observeArm() remembers the overlays, toasts, invalid fields, URL and
    // title, then counts DOM mutations. observeCollect() says how long the
    // DOM has been quiet and, when final, what appeared or went away. There
    // are no timers here: background tabs throttle them, so the service
    // worker owns the clock.
    const OVERLAY_SEL =
      '[role="dialog"],[role="alertdialog"],[aria-modal="true"],dialog[open],.modal,.popup,.popover,.dialog,.dropdown-menu,[data-popup],[data-modal]';
    const TOAST_SEL =
      '[role="alert"],[role="status"],[aria-live="assertive"],[aria-live="polite"],.toast,.snackbar,.notification';
    const ownUi = (el) => !!(el.closest && el.closest(UI_SEL));
    // Visible page overlays, outermost only, largest first.
    const overlays = () => {
      const found = all(document, OVERLAY_SEL).filter(
        (el) => !ownUi(el) && visible(el) && (norm(el.textContent) || el.querySelector(INTERACTIVE_SEL)),
      );
      const area = (el) => {
        const r = el.getBoundingClientRect();
        return r.width * r.height;
      };
      return found
        .filter((el) => !found.some((o) => o !== el && o.contains(el)))
        .sort((a, b) => area(b) - area(a));
    };
    const overlayKind = (el) => {
      const role = el.getAttribute("role");
      if (role === "alertdialog") return "alertdialog";
      if (role === "menu" || el.matches(".dropdown-menu")) return "menu";
      if (el.matches(".popover")) return "popover";
      return "dialog";
    };
    const idsText = (ids) =>
      norm(ids.split(/\s+/).map((id) => (document.getElementById(id) || {}).textContent || "").join(" "));
    const overlayLabel = (el) => {
      const aria = norm(el.getAttribute("aria-label"));
      if (aria) return aria.slice(0, 120);
      const ids = el.getAttribute("aria-labelledby");
      const named = ids ? idsText(ids) : "";
      if (named) return named.slice(0, 120);
      const h = el.querySelector("h1,h2,h3,h4,h5,h6,[role=heading]");
      return h ? norm(h.textContent).slice(0, 120) : "";
    };
    const isModal = (el) => {
      if (el.getAttribute("aria-modal") === "true") return true;
      try { return el.matches(":modal"); } catch (_) { return false; }
    };
    const overlayInfo = (el) => ({
      kind: overlayKind(el),
      label: overlayLabel(el),
      text: norm(el.innerText || el.textContent).slice(0, 300),
      modal: isModal(el),
      buttons: all(el, ROLE_SEL.button + "," + ROLE_SEL.link)
        .filter(visible)
        .slice(0, 6)
        .map((b) => ({ ref: "@" + refOf(b), label: (accName(b) || norm(b.textContent)).slice(0, 60) })),
    });
    const invalidFields = () => {
      const set = new Set(all(document, '[aria-invalid="true"]'));
      for (const el of all(document, ":user-invalid")) set.add(el);
      return set;
    };
    const invalidMessage = (el) => {
      for (const attr of ["aria-errormessage", "aria-describedby"]) {
        const ids = el.getAttribute(attr);
        const t = ids ? idsText(ids) : "";
        if (t) return t.slice(0, 160);
      }
      return String(el.validationMessage || "").slice(0, 160);
    };

    let obs = null;
    const observeArm = () => {
      if (obs) obs.mo.disconnect();
      const state = {
        last: performance.now(),
        mutations: 0,
        url: location.href,
        title: document.title,
        overlays: new Set(overlays()),
        toasts: new Map(),
        flashed: new Map(),
        invalid: invalidFields(),
      };
      for (const el of all(document, TOAST_SEL)) {
        if (visible(el)) state.toasts.set(el, norm(el.textContent).slice(0, 300));
      }
      // Structure only: attribute and text churn (animations, clocks) must
      // not keep the page "busy".
      state.mo = new MutationObserver((records) => {
        // Drawing or expiring our pointer alone does not change page state.
        records = records.filter((rec) =>
          [...rec.addedNodes, ...rec.removedNodes].some((node) => node.id !== "__autodom_action_cursor")
        );
        if (!records.length) return;
        state.last = performance.now();
        state.mutations += records.length;
        // A toast can come and go inside one settle window.
        for (const rec of records) {
          for (const n of rec.addedNodes) {
            if (n.nodeType !== 1 || state.flashed.size >= 5) continue;
            const t = n.matches(TOAST_SEL) ? n : n.querySelector(TOAST_SEL);
            const text = t && !ownUi(t) ? norm(t.textContent) : "";
            if (text) state.flashed.set(t, text.slice(0, 300));
          }
        }
      });
      state.mo.observe(document.documentElement, { childList: true, subtree: true });
      obs = state;
      return { ok: true };
    };
    // final: false probes, true collects, "ifQuiet" collects only when the DOM
    // has been quiet for quietMs (probe and collect in one injection).
    const observeCollect = (final, quietMs) => {
      const s = obs;
      if (!s) return { ok: false, notArmed: true };
      const idleMs = Math.round(performance.now() - s.last);
      if (!final || (final === "ifQuiet" && idleMs < (quietMs || 0))) return { ok: true, idleMs, mutations: s.mutations };
      s.mo.disconnect();
      obs = null;
      const changes = {};
      if (location.href !== s.url) changes.navigation = { from: s.url, to: location.href, title: document.title };
      else if (document.title !== s.title) changes.title = { from: s.title, to: document.title };

      const list = [];
      const open = overlays();
      for (const el of open) {
        if (!s.overlays.has(el)) list.push({ change: "opened", ...overlayInfo(el) });
      }
      const toastTexts = new Set();
      const addToast = (text) => {
        if (!text || toastTexts.has(text)) return;
        toastTexts.add(text);
        list.push({ change: "opened", kind: "toast", text });
      };
      for (const el of all(document, TOAST_SEL)) {
        if (ownUi(el) || !visible(el) || open.some((o) => o.contains(el))) continue;
        const text = norm(el.textContent).slice(0, 300);
        if (s.toasts.get(el) !== text) addToast(text);
      }
      for (const text of s.flashed.values()) addToast(text);
      for (const el of s.overlays) {
        if (!open.includes(el)) list.push({ change: "closed", kind: overlayKind(el), label: overlayLabel(el) });
      }
      if (list.length) changes.overlays = list.slice(0, 3);

      const invalid = [];
      for (const el of invalidFields()) {
        if (invalid.length >= 5) break;
        if (s.invalid.has(el) || !visible(el)) continue;
        invalid.push({
          ref: "@" + refOf(el),
          label: (labelText(el) || accName(el) || el.getAttribute("name") || "").slice(0, 80),
          message: invalidMessage(el),
        });
      }
      if (invalid.length) changes.validation = invalid;
      return { ok: true, idleMs, mutations: s.mutations, changes };
    };

    // Arm the observer and run the action in one injection. The observer is
    // dropped again when the action did not happen, so nothing is left armed.
    const observeAct = async (kind, a, step) => {
      observeArm();
      const drop = () => {
        if (obs) obs.mo.disconnect();
        obs = null;
      };
      let res;
      try {
        res = await (kind === "ref" ? actOnRef(a, step) : step && step.action === "set" ? runSet(a, step) : runAction(a, step));
      } catch (err) {
        drop();
        throw err;
      }
      const keep = !!(res && (res.ok || res.needsContext));
      if (!keep) drop();
      return { ...res, armed: keep };
    };

    globalThis.__autodomWfLib = {
      v: VERSION,
      observeAct,
      norm,
      describe,
      resolve,
      accName,
      implicitRole,
      candidates,
      byRef,
      act,
      runSet,
      fillFields,
      actOnRef,
      healOnRef,
      runAction,
      runActions,
      adoptAx,
      observeArm,
      observeCollect,
      runStep,
      restoreField,
      resolveOnly,
      markCandidates,
      clearMarks,
      removeStorage,
      digest,
      startRecording,
      stopRecording,
      isRecording: () => !!rec,
    };
    return { ok: true };
  }

  // Thin entry points. They answer { needLib: true } when the library is
  // missing (new document) or from another build, and the engine injects
  // _pageWfLib and retries once — so the library is injected once per
  // document instead of before every step. The number they compare with must be
  // VERSION in _pageWfLib (each function is serialized on its own).
  function _pageWfStartRecording(nonce, opts) {
    const L = globalThis.__autodomWfLib;
    return L && L.v === 12 ? L.startRecording(nonce, opts) : { ok: false, needLib: true, error: "workflow lib not loaded" };
  }
  function _pageWfStopRecording() {
    const L = globalThis.__autodomWfLib;
    return L ? L.stopRecording() : { ok: true, wasRecording: false };
  }
  function _pageWfRunStep(step, timeoutMs, token) {
    const L = globalThis.__autodomWfLib;
    return L && L.v === 12 ? L.runStep(step, timeoutMs, token) : { ok: false, needLib: true, error: "workflow lib not loaded" };
  }
  function _pageWfRestoreField(origin, locator, expectedHash, step) {
    const L = globalThis.__autodomWfLib;
    return L && L.v === 12 && L.restoreField
      ? L.restoreField(origin, locator, expectedHash, step)
      : { ok: false, needLib: true, error: "workflow lib not loaded" };
  }
  // token: only for a step of a run (healing).
  function _pageWfActOnRef(ref, step, token) {
    const L = globalThis.__autodomWfLib;
    return L && L.v === 12 ? (token ? L.healOnRef(ref, step, token) : L.actOnRef(ref, step)) : { ok: false, needLib: true, error: "workflow lib not loaded" };
  }
  function _pageWfRunAction(target, step) {
    const L = globalThis.__autodomWfLib;
    return L && L.v === 12 ? (step && step.action === "set" ? L.runSet(target, step) : L.runAction(target, step)) : { ok: false, needLib: true, error: "workflow lib not loaded" };
  }
  function _pageWfFillFields(hostPath, fields, giveUp, maxMs) {
    const L = globalThis.__autodomWfLib;
    if (!L || L.v !== 12) return { ok: false, needLib: true, error: "workflow lib not loaded" };
    return L.fillFields(hostPath, fields, giveUp, maxMs ?? undefined).catch((e) => ({ error: e.message }));
  }
  function _pageWfRunActions(list) {
    const L = globalThis.__autodomWfLib;
    return L && L.v === 12 ? L.runActions(list) : { ok: false, needLib: true, error: "workflow lib not loaded" };
  }
  function _pageWfAdoptAx() {
    const L = globalThis.__autodomWfLib;
    return L && L.v === 12 ? L.adoptAx() : { ok: false, needLib: true, error: "workflow lib not loaded" };
  }
  function _pageWfObserveArm() {
    const L = globalThis.__autodomWfLib;
    return L && L.v === 12 ? L.observeArm() : { ok: false, needLib: true, error: "workflow lib not loaded" };
  }
  function _pageWfObserveCollect(final, quietMs) {
    const L = globalThis.__autodomWfLib;
    return L && L.v === 12 ? L.observeCollect(final, quietMs) : { ok: false, needLib: true, error: "workflow lib not loaded" };
  }
  function _pageWfObserveAct(kind, a, step) {
    const L = globalThis.__autodomWfLib;
    return L && L.v === 12 ? L.observeAct(kind, a, step) : { ok: false, needLib: true, error: "workflow lib not loaded" };
  }
  function _pageWfCandidates(limit) {
    const L = globalThis.__autodomWfLib;
    return L && L.v === 12 ? { ok: true, candidates: L.candidates(limit) } : { ok: false, needLib: true, error: "workflow lib not loaded" };
  }
  function _pageWfResolveOnly(step) {
    const L = globalThis.__autodomWfLib;
    return L && L.v === 12 ? L.resolveOnly(step) : { ok: false, needLib: true, error: "workflow lib not loaded" };
  }
  function _pageWfMark(limit, nearBbox, opts) {
    const L = globalThis.__autodomWfLib;
    return L && L.v === 12 ? L.markCandidates(limit, nearBbox, opts) : { ok: false, needLib: true, error: "workflow lib not loaded" };
  }
  function _pageWfClearMarks() {
    const L = globalThis.__autodomWfLib;
    return L ? L.clearMarks() : { ok: true };
  }
  function _pageWfRemoveStorage(origin, local, session) {
    const L = globalThis.__autodomWfLib;
    return L && L.v === 12 ? L.removeStorage(origin, local, session) : { ok: false, needLib: true, error: "workflow lib not loaded" };
  }
  // Undo of a run_code set_storage call. Self-contained (no page library).
  function _pageWfRestoreStorageValue(origin, area, key, previous) {
    if (origin && location.origin !== origin) return { ok: false, error: "page origin changed (" + location.origin + ")" };
    try {
      const st = area === "session" ? sessionStorage : localStorage;
      if (previous === null || previous === undefined) st.removeItem(key);
      else st.setItem(key, previous);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }
  // Undo of a run_code set_attribute call. Self-contained (no page library).
  function _pageWfRestoreAttribute(origin, selector, attribute, previous) {
    if (origin && location.origin !== origin) return { ok: false, error: "page origin changed (" + location.origin + ")" };
    let el;
    try { el = document.querySelector(selector); } catch (_) { return { ok: false, error: "invalid selector" }; }
    if (!el) return { ok: false, error: "element not found: " + selector };
    if (previous === null || previous === undefined) el.removeAttribute(attribute);
    else el.setAttribute(attribute, previous);
    return { ok: true };
  }
  function _pageWfDigest() {
    const L = globalThis.__autodomWfLib;
    return L && L.v === 12 ? L.digest() : { needLib: true };
  }
  // Fast-mode settle: resolve once the DOM has been quiet for idleMs (no
  // mutations), or after capMs at the latest. Self-contained, no library.
  function _pageWfQuiet(idleMs, capMs) {
    return new Promise((resolve) => {
      const started = Date.now();
      let idleTimer = null;
      let done = false;
      let obs = null;
      const finish = (quiet) => {
        if (done) return;
        done = true;
        clearTimeout(idleTimer);
        clearTimeout(capTimer);
        try { obs && obs.disconnect(); } catch (_) {}
        resolve({ ok: true, quiet, waitedMs: Date.now() - started });
      };
      const arm = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => finish(true), idleMs);
      };
      const capTimer = setTimeout(() => finish(false), capMs);
      try {
        obs = new MutationObserver(arm);
        obs.observe(document.documentElement || document, { subtree: true, childList: true, attributes: true, characterData: true });
      } catch (_) {}
      arm();
    });
  }

  // ─── Pure helpers (SW side, unit tested) ─────────────────────────────

  const ACTIONS = new Set([
    "navigate", "click", "dblclick", "hover", "fill", "select", "check", "press",
    "wait", "assert", "scroll", "upload",
  ]);
  const LOCATOR_ACTIONS = new Set(["click", "dblclick", "hover", "fill", "select", "check", "press", "upload"]);
  const VAR_RE = /\{\{\s*([A-Za-z_][\w]*)\s*\}\}/g;
  const HAS_VAR = /\{\{\s*[A-Za-z_][\w]*\s*\}\}/;
  const SECRET_NAME_RE = /pass|pwd|secret|token|otp|pin|cvv|cvc|ssn|card/i;

  function newId(prefix) {
    return prefix + "_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function slugify(s, fallback) {
    const out = String(s || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 32)
      .replace(/_+$/g, "");
    if (!out) return fallback || "value";
    return /^[a-z_]/.test(out) ? out : "v_" + out;
  }

  function describeTarget(loc) {
    if (!loc) return "element";
    const role = loc.role || loc.tag || "element";
    const name = loc.accessibleName || loc.label || loc.placeholder || loc.text || loc.testid || loc.name || loc.id;
    return name ? `${role} "${String(name).slice(0, 60)}"` : loc.css ? `${role} \`${loc.css}\`` : role;
  }

  // Turn literal typed values into {{variables}}. Mutates and returns steps.
  function extractVariables(steps, existing) {
    const variables = Array.isArray(existing) ? existing.slice() : [];
    const used = new Set(variables.map((v) => v.name));
    for (const step of steps) {
      if (step.action !== "fill") continue;
      if (typeof step.value === "string" && HAS_VAR.test(step.value)) continue;
      const loc = step.locator || {};
      const cssId = /#([A-Za-z][\w-]*)/.exec(loc.css || "");
      let base = slugify(loc.label || loc.accessibleName || loc.placeholder || loc.name || loc.id || loc.testid || (cssId && cssId[1]), "value");
      let name = base;
      for (let i = 2; used.has(name); i++) name = `${base}_${i}`;
      used.add(name);
      const secret = !!step.secret || SECRET_NAME_RE.test(name) || loc.inputType === "password";
      variables.push({
        name,
        type: "string",
        secret,
        default: secret ? "" : String(step.value == null ? "" : step.value),
        description: `Value for ${describeTarget(loc)}`,
      });
      step.value = `{{${name}}}`;
      if (secret) step.secret = true;
    }
    return { steps, variables };
  }

  function referencedVariables(wf) {
    const names = new Set();
    const scan = (v) => {
      if (typeof v !== "string") return;
      for (const m of v.matchAll(VAR_RE)) names.add(m[1]);
    };
    for (const s of wf.steps || []) {
      scan(s.value);
      scan(s.url);
      if (s.assert) scan(s.assert.value);
    }
    return names;
  }

  function resolveVariables(wf, provided) {
    const values = {};
    const missing = [];
    const declared = new Map((wf.variables || []).map((v) => [v.name, v]));
    for (const name of referencedVariables(wf)) {
      const decl = declared.get(name);
      const given = provided && Object.prototype.hasOwnProperty.call(provided, name) ? provided[name] : undefined;
      const value = given !== undefined && given !== null ? String(given) : decl && decl.default != null ? String(decl.default) : "";
      if (value === "" && (!decl || decl.secret || decl.required)) missing.push(name);
      values[name] = value;
    }
    return { values, missing };
  }

  function substitute(value, values) {
    if (typeof value !== "string") return value;
    return value.replace(VAR_RE, (_, name) => (values && values[name] != null ? String(values[name]) : ""));
  }

  function validateWorkflow(wf) {
    const errors = [];
    if (!wf || typeof wf !== "object") return ["workflow must be an object"];
    if (!Array.isArray(wf.steps) || wf.steps.length === 0) errors.push("workflow.steps must be a non-empty array");
    if (Array.isArray(wf.steps) && wf.steps.length > 500) errors.push("workflow has more than 500 steps");
    (wf.steps || []).forEach((s, i) => {
      if (!s || !ACTIONS.has(s.action)) errors.push(`step ${i + 1}: unknown action ${s && s.action}`);
      else if (s.action === "navigate" && !s.url) errors.push(`step ${i + 1}: navigate needs url`);
      else if (LOCATOR_ACTIONS.has(s.action) && !s.locator && !s.ref) errors.push(`step ${i + 1}: ${s.action} needs locator`);
      else if (s.action === "assert" && (!s.assert || !s.assert.type)) errors.push(`step ${i + 1}: assert needs assert.type`);
    });
    for (const v of wf.variables || []) {
      if (!/^[A-Za-z_][\w]*$/.test(String(v && v.name))) errors.push(`invalid variable name: ${v && v.name}`);
    }
    return errors;
  }

  // Collapse noise from raw recorder output into replayable steps.
  function compactSteps(raw) {
    const out = [];
    for (const step of raw) {
      const prev = out[out.length - 1];
      const sameTarget = prev && prev.locator && step.locator && prev.locator.css === step.locator.css && (prev.locator.shadowHosts || []).join() === (step.locator.shadowHosts || []).join();
      if (step.action === "fill" && prev && prev.action === "fill" && sameTarget) {
        out[out.length - 1] = step;
        continue;
      }
      if (step.action === "navigate" && prev && prev.action === "navigate" && prev.url === step.url) continue;
      // A click that navigated: the follow-up committed navigation is implied.
      if (step.action === "navigate" && step.implied && prev && LOCATOR_ACTIONS.has(prev.action)) continue;
      out.push(step);
    }
    return out.map((s) => {
      const { t, implied, ...rest } = s;
      return rest;
    });
  }

  function buildDraft({ steps, startUrl, name, description, source }) {
    const compacted = compactSteps(steps);
    if (startUrl && (!compacted.length || compacted[0].action !== "navigate")) {
      compacted.unshift({ action: "navigate", url: startUrl });
    }
    const { variables } = extractVariables(compacted);
    const now = Date.now();
    return {
      id: newId("wf"),
      name: name || `Recorded workflow ${new Date(now).toISOString().slice(0, 16).replace("T", " ")}`,
      description: description || "",
      version: 1,
      createdAt: now,
      updatedAt: now,
      createdFrom: source || "recording",
      startUrl: startUrl || (compacted.find((s) => s.action === "navigate") || {}).url || "",
      variables,
      steps: compacted,
      stats: { runs: 0, passes: 0, heals: 0 },
    };
  }

  // Session-log (start_recording) → workflow. Agent tool calls carry their
  // params, so selector-based calls become css locators.
  function fromSessionRecording(actions, opts) {
    const steps = [];
    for (const a of actions || []) {
      if (a.type !== "tool_call") continue;
      const d = a.details || {};
      const tool = String(a.description || "").split("(")[0];
      const css = d.selector || d.target || d.element;
      const loc = css ? { css: String(css) } : null;
      switch (tool) {
        case "navigate": case "browser_navigate":
          if (d.url) steps.push({ action: "navigate", url: d.url });
          break;
        case "click": case "browser_click": case "force_click":
          if (loc) steps.push({ action: d.dblClick || d.doubleClick ? "dblclick" : "click", locator: loc });
          else if (d.text) steps.push({ action: "click", locator: { text: String(d.text) } });
          break;
        case "double_click":
          if (loc) steps.push({ action: "dblclick", locator: loc });
          break;
        case "hover": case "browser_hover":
          if (loc) steps.push({ action: "hover", locator: loc });
          break;
        case "type_text": case "browser_type":
          if (loc) {
            const secret = d.text === "[REDACTED]";
            steps.push({ action: "fill", locator: loc, value: secret ? "" : d.text, ...(secret ? { secret: true } : {}) });
            if (d.submit) steps.push({ action: "press", key: "Enter", locator: loc });
          }
          break;
        case "select_option": case "browser_select_option":
          if (loc) steps.push({ action: "select", locator: loc, value: Array.isArray(d.values) ? d.values[0] : d.value, optionText: d.text });
          break;
        case "press_key": case "browser_press_key":
          steps.push({ action: "press", key: d.key || "Enter", locator: loc || { css: ":focus" } });
          break;
        case "wait_for_text": case "browser_wait_for":
          if (d.text) steps.push({ action: "assert", assert: { type: "text", value: d.text } });
          break;
        default:
          break;
      }
    }
    return buildDraft({ steps, name: opts && opts.name, description: opts && opts.description, source: "session_recording" });
  }

  // ── Heuristic heal: score page candidates against the recorded bundle ──
  function tokens(s) {
    return new Set(String(s || "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1));
  }
  function similarity(a, b) {
    if (!a || !b) return 0;
    const x = String(a).toLowerCase().trim();
    const y = String(b).toLowerCase().trim();
    if (x === y) return 1;
    if (x.length > 2 && y.length > 2 && (x.includes(y) || y.includes(x))) return 0.8;
    const ta = tokens(x);
    const tb = tokens(y);
    if (!ta.size || !tb.size) return 0;
    let inter = 0;
    for (const t of ta) if (tb.has(t)) inter++;
    return inter / (ta.size + tb.size - inter);
  }
  function scoreCandidate(loc, cand) {
    let score = 0;
    if (loc.testid && cand.testid === loc.testid) score += 0.45;
    if (loc.id && cand.id === loc.id) score += 0.3;
    if (loc.name && cand.name === loc.name) score += 0.2;
    if (loc.tag && cand.tag === loc.tag) score += 0.1;
    if (loc.role && cand.role === loc.role) score += 0.15;
    if (loc.inputType && cand.inputType === loc.inputType) score += 0.05;
    score += 0.35 * similarity(loc.accessibleName, cand.accessibleName);
    score += 0.15 * Math.max(similarity(loc.label, cand.label), similarity(loc.placeholder, cand.placeholder), similarity(loc.text, cand.text));
    if (loc.bbox && cand.bbox) {
      const d = Math.hypot(loc.bbox.x - cand.bbox.x, loc.bbox.y - cand.bbox.y);
      score += 0.1 * Math.max(0, 1 - d / 600);
    }
    return Math.round(score * 1000) / 1000;
  }
  function pickHeuristic(loc, candidates, opts) {
    const minScore = (opts && opts.minScore) || 0.5;
    const margin = (opts && opts.margin) || 0.08;
    const ranked = (candidates || [])
      .map((c) => ({ c, s: scoreCandidate(loc || {}, c) }))
      .sort((a, b) => b.s - a.s);
    if (!ranked.length || ranked[0].s < minScore) return null;
    if (ranked[1] && ranked[0].s - ranked[1].s < margin) return null;
    return { candidate: ranked[0].c, score: ranked[0].s, runnerUp: ranked[1] ? ranked[1].s : 0 };
  }

  function compactLine(c) {
    const role = c.role || c.tag;
    const name = c.accessibleName || c.label || c.placeholder || c.text || "";
    const extra = [];
    if (c.inputType && c.inputType !== c.role && !["text", "submit", "button", "checkbox", "radio", "select-one", "select-multiple", "search", "number", "range"].includes(c.inputType)) {
      extra.push(c.inputType);
    }
    if (c.testid) extra.push(`testid=${c.testid}`);
    if (Array.isArray(c.states)) extra.push(...c.states);
    return `${c.ref ? `@${c.ref} ` : ""}${role}${name ? ` "${String(name).slice(0, 80)}"` : ""}${extra.length ? ` [${extra.join(" ")}]` : ""}`;
  }

  // Undo ops for one run_code tool call, from what the service worker saw
  // around it: field values the page library reported (fields), state read
  // before the call (pre: cookies / storage value / attribute), and page
  // digests before and after. Same op shapes as workflow runs, plus cookie,
  // storage_value and attribute.
  const UNDO_FIELD_ACTIONS = new Set(["fill", "select", "check"]);
  function undoOpsForToolCall({ tool, params, fields, pre, before, after }) {
    const ops = [];
    const notes = [];
    const origin = (u) => { try { return new URL(u).origin; } catch (_) { return ""; } };
    const pathOf = (u) => { try { return new URL(u).pathname; } catch (_) { return ""; } };
    if (pre && pre.error) notes.push(pre.error);
    for (const f of fields || []) {
      if (!UNDO_FIELD_ACTIONS.has(f.action) || !f.after) continue;
      if (f.frameId != null && f.frameId !== 0) { notes.push("field inside a frame"); continue; }
      if (!f.prev || f.prev.kind === "none") { notes.push((f.prev && f.prev.reason) || "previous value unknown"); continue; }
      ops.push({
        type: "field",
        step: { action: f.action, locator: f.after, value: f.prev.value },
        ...(f.origin ? { origin: f.origin } : {}),
        ...(f.afterHash ? { expectedHash: f.afterHash } : {}),
      });
    }
    const store = pre && pre.storeId ? { storeId: pre.storeId } : {}; // the tab's cookie store, where it has one
    for (const c of (pre && pre.cookies) || []) ops.push({ type: "cookie", url: c.url, name: c.name, previous: c.previous || null, ...store });
    if (pre && pre.storage) ops.push({ type: "storage_value", ...pre.storage });
    if (pre && pre.attribute) ops.push({ type: "attribute", ...pre.attribute });
    const diff = diffDigest(before, after);
    const sameOrigin = before && after && origin(before.url) && origin(before.url) === origin(after.url);
    if (diff && sameOrigin) {
      // The tool's own pre-read already covers what it changed.
      const skipStorage = tool === "set_storage";
      const skipCookies = tool === "set_cookie" || tool === "delete_cookie" || tool === "clear_cookies";
      const local = skipStorage ? [] : (diff.localStorage && diff.localStorage.added) || [];
      const session = skipStorage ? [] : (diff.sessionStorage && diff.sessionStorage.added) || [];
      if (local.length || session.length) ops.push({ type: "storage", origin: origin(after.url), local, session });
      // document.cookie only shows cookies whose path matches the URL, so a
      // path change makes existing cookies look new: infer nothing then. Nor when their
      // store is not known (pre.error).
      const samePath = pathOf(before.url) === pathOf(after.url);
      const names = skipCookies || !samePath || (pre && pre.error) ? [] : (diff.cookies && diff.cookies.added) || [];
      if (names.length) ops.push({ type: "cookies", url: after.url, names, ...store });
    }
    if (diff && diff.url) {
      const action = params && params.action;
      if (tool === "navigate" && action === "reload") {
        // Nothing to step back to.
      } else {
        ops.push({ type: "navigation", from: diff.url.from, to: diff.url.to, ...(tool === "navigate" && action === "back" ? { direction: "forward" } : {}) });
      }
    }
    if (["click", "double_click", "press_key", "drag_and_drop", "type_by_index", "upload_file"].includes(tool)) {
      notes.push(tool === "type_by_index" ? "type_by_index has no stable locator (type_text with a ref can be undone)"
        : tool === "upload_file" ? "file inputs cannot be reset" : "clicks and key presses cannot be undone automatically");
    }
    if (tool === "set_storage" && !(pre && pre.storage)) notes.push("only single-key local/session storage writes can be undone");
    if (tool === "clear_cookies" && !((pre && pre.cookies) || []).length) notes.push("no cookies were captured before clearing");
    return { ops, ...(notes.length ? { irreversible: [...new Set(notes)].join("; ") } : {}) };
  }

  function diffDigest(before, after) {
    if (!before || !after) return null;
    const delta = (a, b) => ({
      added: (b || []).filter((k) => !(a || []).includes(k)),
      removed: (a || []).filter((k) => !(b || []).includes(k)),
    });
    const out = {};
    if (before.url !== after.url) out.url = { from: before.url, to: after.url };
    if (before.title !== after.title) out.title = { from: before.title, to: after.title };
    out.contentChanged = before.textHash !== after.textHash;
    out.elementDelta = (after.elementCount || 0) - (before.elementCount || 0);
    for (const [key, label] of [["storageKeys", "localStorage"], ["sessionKeys", "sessionStorage"], ["cookieNames", "cookies"]]) {
      const d = delta(before[key], after[key]);
      if (d.added.length || d.removed.length) out[label] = d;
    }
    return out;
  }

  // ── Exporters ──
  function jsString(s) {
    return JSON.stringify(String(s == null ? "" : s));
  }
  function valueExpr(value) {
    if (typeof value !== "string" || !HAS_VAR.test(value)) return jsString(value);
    if (/^\{\{\s*[A-Za-z_]\w*\s*\}\}$/.test(value)) return "vars." + value.replace(/[{}\s]/g, "");
    const body = value
      .replace(/\\/g, "\\\\")
      .replace(/`/g, "\\`")
      .replace(/\$\{/g, "\\${")
      .replace(VAR_RE, (_, n) => "${vars." + n + "}");
    return "`" + body + "`";
  }
  function playwrightLocator(loc) {
    if (!loc) return "page.locator(':focus')";
    if (loc.testid) {
      return !loc.testidAttr || loc.testidAttr === "data-testid"
        ? `page.getByTestId(${jsString(loc.testid)})`
        : `page.locator(${jsString(`[${loc.testidAttr}="${loc.testid}"]`)})`;
    }
    if (loc.role && loc.accessibleName) {
      return `page.getByRole(${jsString(loc.role)}, { name: ${jsString(loc.accessibleName)}, exact: true })`;
    }
    if (loc.label) return `page.getByLabel(${jsString(loc.label)}, { exact: true })`;
    if (loc.placeholder) return `page.getByPlaceholder(${jsString(loc.placeholder)}, { exact: true })`;
    if (loc.id) return `page.locator(${jsString("#" + loc.id.replace(/([^a-zA-Z0-9_-])/g, "\\$1"))})`;
    if (loc.name) return `page.locator(${jsString(`${loc.tag || ""}[name="${loc.name}"]`)})`;
    if (loc.text) return `page.getByText(${jsString(loc.text)}, { exact: true })`;
    if (loc.css) return `page.locator(${jsString(loc.css)})`;
    if (loc.xpath) return `page.locator(${jsString("xpath=" + loc.xpath)})`;
    return "page.locator(':focus')";
  }
  function envName(name) {
    return "AUTODOM_" + String(name).toUpperCase();
  }
  function toPlaywright(wf) {
    const lines = [];
    lines.push("// Generated by AutoDOM from workflow " + jsString(wf.name) + " (" + wf.id + ")");
    lines.push("import { test, expect } from '@playwright/test';");
    lines.push("");
    const vars = wf.variables || [];
    if (vars.length) {
      lines.push("const vars = {");
      for (const v of vars) {
        const def = v.secret ? '""' : jsString(v.default == null ? "" : v.default);
        lines.push(`  ${v.name}: process.env.${envName(v.name)} ?? ${def},${v.secret ? " // secret: set " + envName(v.name) : ""}`);
      }
      lines.push("};");
      lines.push("");
    }
    lines.push(`test(${jsString(wf.name)}, async ({ page }) => {`);
    for (const s of wf.steps || []) {
      const L = playwrightLocator(s.locator);
      switch (s.action) {
        case "navigate": lines.push(`  await page.goto(${valueExpr(s.url)});`); break;
        case "click": lines.push(`  await ${L}.click();`); break;
        case "dblclick": lines.push(`  await ${L}.dblclick();`); break;
        case "hover": lines.push(`  await ${L}.hover();`); break;
        case "fill": lines.push(`  await ${L}.fill(${valueExpr(s.value)});`); break;
        case "select":
          lines.push(`  await ${L}.selectOption(${s.value != null && s.value !== "" ? valueExpr(s.value) : `{ label: ${jsString(s.optionText)} }`});`);
          break;
        case "check": lines.push(`  await ${L}.${s.value === false ? "uncheck" : "check"}();`); break;
        case "press": lines.push(`  await ${L}.press(${jsString(s.key || "Enter")});`); break;
        case "wait": lines.push(`  await page.waitForTimeout(${Number(s.ms) || 500});`); break;
        case "scroll": lines.push(`  await page.mouse.wheel(0, ${Number(s.y) || 0});`); break;
        case "upload": lines.push(`  // TODO: upload — await ${L}.setInputFiles('path/to/file');`); break;
        case "assert": {
          const a = s.assert || {};
          if (a.type === "url") lines.push(`  await expect(page).toHaveURL(new RegExp(${jsString(String(a.value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))}));`);
          else if (a.type === "title") lines.push(`  await expect(page).toHaveTitle(new RegExp(${jsString(String(a.value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))}));`);
          else if (a.type === "text") lines.push(`  await expect(page.getByText(${valueExpr(a.value)}).first()).toBeVisible();`);
          else if (a.type === "visible") lines.push(`  await expect(${playwrightLocator(a.locator)}).toBeVisible();`);
          else if (a.type === "hidden") lines.push(`  await expect(${playwrightLocator(a.locator)}).toBeHidden();`);
          break;
        }
        default: lines.push(`  // unsupported step: ${s.action}`);
      }
    }
    lines.push("});");
    lines.push("");
    return lines.join("\n");
  }

  function stepSentence(s) {
    const target = `**${describeTarget(s.locator)}**`;
    const val = (v) => "`" + String(v == null ? "" : v).replace(/`/g, "'") + "`";
    switch (s.action) {
      case "navigate": return `Open ${val(s.url)}`;
      case "click": return `Click ${target}`;
      case "dblclick": return `Double-click ${target}`;
      case "hover": return `Hover over ${target}`;
      case "fill": return `Fill ${target} with ${s.secret && !/\{\{/.test(s.value || "") ? "`<secret>`" : val(s.value)}`;
      case "select": return `Select ${val(s.optionText || s.value)} in ${target}`;
      case "check": return `${s.value === false ? "Uncheck" : "Check"} ${target}`;
      case "press": return `Press ${val(s.key || "Enter")} in ${target}`;
      case "wait": return `Wait ${Number(s.ms) || 500} ms`;
      case "scroll": return `Scroll to ${s.x || 0}, ${s.y || 0}`;
      case "upload": return `Upload a file to ${target} (manual)`;
      case "assert": {
        const a = s.assert || {};
        if (a.type === "url") return `Verify the URL contains ${val(a.value)}`;
        if (a.type === "title") return `Verify the title contains ${val(a.value)}`;
        if (a.type === "text") return `Verify the page shows ${val(a.value)}`;
        if (a.type === "visible") return `Verify **${describeTarget(a.locator)}** is visible`;
        if (a.type === "hidden") return `Verify **${describeTarget(a.locator)}** is hidden`;
        return `Verify ${a.type}`;
      }
      default: return `${s.action}`;
    }
  }

  function toMarkdown(wf) {
    const out = [];
    out.push(`# ${wf.name}`);
    out.push("");
    if (wf.description) {
      out.push(wf.description);
      out.push("");
    }
    out.push(`- **Workflow ID:** \`${wf.id}\``);
    if (wf.startUrl) out.push(`- **Start URL:** ${wf.startUrl}`);
    if (wf.createdAt) out.push(`- **Recorded:** ${new Date(wf.createdAt).toISOString().slice(0, 10)}`);
    if (wf.stats) out.push(`- **Runs:** ${wf.stats.runs || 0} (passed ${wf.stats.passes || 0}, self-healed ${wf.stats.heals || 0})`);
    out.push("");
    const vars = wf.variables || [];
    if (vars.length) {
      out.push("## Variables");
      out.push("");
      out.push("| Name | Default | Secret | Notes |");
      out.push("| --- | --- | --- | --- |");
      for (const v of vars) {
        const cell = (x) => String(x == null ? "" : x).replace(/\|/g, "\\|").replace(/\n/g, " ");
        out.push(`| \`${v.name}\` | ${v.secret ? "—" : cell(v.default)} | ${v.secret ? "yes" : "no"} | ${cell(v.description)} |`);
      }
      out.push("");
    }
    out.push("## Steps");
    out.push("");
    (wf.steps || []).forEach((s, i) => out.push(`${i + 1}. ${stepSentence(s)}${s.optional ? " _(optional)_" : ""}`));
    out.push("");
    out.push("<details><summary>Machine-readable workflow (AutoDOM can re-import this file)</summary>");
    out.push("");
    out.push("```json");
    out.push(JSON.stringify(stripRuntime(wf), null, 2));
    out.push("```");
    out.push("");
    out.push("</details>");
    out.push("");
    return out.join("\n");
  }

  function stripRuntime(wf) {
    const { lastRun, ...rest } = wf;
    return rest;
  }

  // Accepts a workflow object, its JSON text, or a Markdown routine that
  // embeds the JSON (as produced by toMarkdown).
  function parseRoutine(input) {
    if (input && typeof input === "object") return input;
    const text = String(input || "").trim();
    if (!text) throw new Error("empty workflow");
    if (text.startsWith("{")) return JSON.parse(text);
    const m = text.match(/```json\s*([\s\S]*?)```/);
    if (!m) throw new Error("no ```json block found in Markdown routine");
    return JSON.parse(m[1]);
  }

  function summarize(wf) {
    return {
      id: wf.id,
      name: wf.name,
      description: wf.description || "",
      startUrl: wf.startUrl || "",
      steps: (wf.steps || []).length,
      variables: (wf.variables || []).map((v) => ({ name: v.name, secret: !!v.secret, default: v.secret ? undefined : v.default })),
      updatedAt: wf.updatedAt,
      stats: wf.stats || { runs: 0, passes: 0, heals: 0 },
      lastRun: wf.lastRun || null,
    };
  }

  // ─── Engine (service-worker side) ────────────────────────────────────
  const WF_KEY = "autodom.workflows";
  const RUNS_KEY = "autodom.workflowRuns";
  const REC_KEY = "autodom.wf.recording";
  const DRAFT_KEY = "autodom.wf.lastDraft"; // the user's
  const SESSION_DRAFTS_KEY = "autodom.wf.sessionDrafts"; // session id → its last draft
  const MAX_RUNS = 200; // hard ceiling; features.runHistoryLimit picks the real cap
  const UNDO_KEY = "autodom.runUndo";
  const MAX_UNDO_RUNS = 20;
  const MAX_DRAFTS = 50;
  const CODE_UNDO_KEY = "autodom.codeRunUndo";
  const UNDO_GROUP = {
    field: "fields", storage: "storage", cookies: "cookies", navigation: "navigation",
    cookie: "cookies", storage_value: "storage", attribute: "fields",
  };
  const MAY_CHANGE_PAGE = new Set(["click", "dblclick", "press"]);
  // Finished runs / batches stay in memory for live run_get views, then
  // fall back to the persisted history.
  const MAX_FINISHED_LIVE = 20;
  const FINISHED_TTL_MS = 5 * 60 * 1000;
  const RUNS_WRITE_DEBOUNCE_MS = 300;
  const REC_PERSIST_DEBOUNCE_MS = 150;
  const REC_PERSIST_MAX_WAIT_MS = 1000;
  // Used when the SW does not pass getFeatures (unit tests, old callers).
  // Mirrors the engine-relevant subset of feature-flags.js DEFAULTS.
  const FEATURE_DEFAULTS = {
    visionHeal: "auto",
    defaultRunMode: "heal",
    undoTracking: true,
    parallelConcurrency: 3,
    runHistoryLimit: 50,
    perfMode: "fast",
    overlayVisionMarks: true,
    overlayRecordingIndicator: true,
  };

  function unrefTimer(t) {
    try { if (t && typeof t.unref === "function") t.unref(); } catch (_) {}
    return t;
  }

  function makeEngine(ctx) {
    const storage = ctx.storage || (globalThis.chrome && chrome.storage);
    const log = ctx.log || (() => {});
    // Not of an incognito tab or session: see mayStore() in tab-isolation.js.
    const mayStore = ctx.mayStore || (() => true);
    const mayKeep = ctx.mayKeep || (() => true); // the same for what a call asks to be saved
    const notSaved = (what) => ({
      ok: false,
      code: "INCOGNITO_NOT_SAVED",
      error: `INCOGNITO_NOT_SAVED: ${what} Nothing was saved. For something to keep, use a session that works in a normal window.`,
    });
    const SAYS_PRIVATE = "This names an incognito tab, or comes from a session that worked in one, or was shown one before AutoDOM was started again, and AutoDOM keeps nothing about those.";
    const exec = (tabId, fn, args) => ctx.executeInTab(tabId, fn, args || [], "ISOLATED");
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    let rec = null; // { nonce, tabId, steps, startedAt, startUrl, agentNavUrls }
    const drafts = new Map(); // session id, null for the user → last unsaved draft
    const runs = new Map(); // runId → live run
    const batches = new Map(); // batchId → parallel batch
    let persistChain = Promise.resolve(); // serialises stats read-modify-write across parallel runs
    let currentRunId = null; // newest running run, mirrored to the chat toolbar

    // ── feature flags + hooks ──
    async function features() {
      let flags = null;
      if (typeof ctx.getFeatures === "function") {
        try { flags = await ctx.getFeatures(); } catch (_) {}
      }
      return { ...FEATURE_DEFAULTS, ...(flags && typeof flags === "object" ? flags : {}) };
    }
    // Vision self-heal: "off" never, "on" whenever a vision picker exists,
    // "auto" only when the SW says an AI provider is enabled and usable.
    // A per-call vision:false always wins.
    async function visionAllowed(params, flags) {
      if (params && params.vision === false) return false;
      if (typeof ctx.visionPick !== "function") return false;
      const mode = (flags || (await features())).visionHeal;
      if (mode === "off") return false;
      if (mode === "on") return true;
      if (typeof ctx.visionAvailable === "function") {
        try { return !!(await ctx.visionAvailable()); } catch (_) { return false; }
      }
      return true;
    }
    function broadcast(patch) {
      if (typeof ctx.broadcastState !== "function") return;
      try { ctx.broadcastState(patch); } catch (_) {}
    }
    // A workflow was written to storage outside the MCP save tools (chat
    // /teach, self-heal): the SW forwards it to the bridge so the server's
    // ~/.autodom/workflows mirror stays current.
    function emitSaved(wf, reason, callCtx) {
      if (typeof ctx.onWorkflowSaved !== "function" || !wf) return;
      try { ctx.onWorkflowSaved(JSON.parse(JSON.stringify(wf)), { reason, origin: (callCtx && callCtx.origin) || null }); } catch (_) {}
    }

    // ── storage ──
    async function loadAll() {
      const got = await storage.local.get(WF_KEY);
      return (got && got[WF_KEY]) || {};
    }
    async function saveAll(map) {
      await storage.local.set({ [WF_KEY]: map });
    }
    async function getWorkflow(id) {
      const map = await loadAll();
      return map[id] || null;
    }
    async function putWorkflow(wf) {
      const map = await loadAll();
      wf.updatedAt = Date.now();
      map[wf.id] = wf;
      await saveAll(map);
      return wf;
    }
    async function findWorkflow(ref) {
      if (!ref) return null;
      const map = await loadAll();
      if (map[ref]) return map[ref];
      const lower = String(ref).toLowerCase();
      return Object.values(map).find((w) => String(w.name).toLowerCase() === lower) || null;
    }

    // Run history: an in-memory copy of autodom.workflowRuns serves reads;
    // writes are debounced (300 ms) and flushed at the end of a batch.
    let runsCache = null;
    let runsLoading = null;
    let runsWriteTimer = null;
    let runsWriteChain = Promise.resolve();
    let runsWrittenSig = null;
    const runsSig = (list) => (list || []).map((r) => r && r.runId).join(",");
    async function loadRuns() {
      if (runsCache) return runsCache;
      if (!runsLoading) {
        runsLoading = (async () => {
          try {
            const got = await storage.local.get(RUNS_KEY);
            const list = (got && got[RUNS_KEY]) || [];
            if (!runsCache) runsCache = Array.isArray(list) ? list : [];
          } catch (_) {
            if (!runsCache) runsCache = [];
          }
          return runsCache;
        })().finally(() => { runsLoading = null; });
      }
      return runsLoading;
    }
    function flushRuns() {
      clearTimeout(runsWriteTimer);
      runsWriteTimer = null;
      if (!runsCache) return runsWriteChain;
      const snapshot = runsCache.filter((r) => !r.unsaved);
      runsWrittenSig = runsSig(snapshot);
      runsWriteChain = runsWriteChain
        .then(() => storage.local.set({ [RUNS_KEY]: snapshot }))
        .catch((err) => log("[AutoDOM WF] write run history failed:", err && err.message));
      return runsWriteChain;
    }
    // `session` stays in the stored history; publicRun() takes it off again.
    // The browser writes the history to disk: it names a session by its tag.
    const tagOf = async (session) => (ctx.sessionTag ? ctx.sessionTag(session) : session);
    async function pushRun(report, flags, owner) {
      const session = owner && (await tagOf(owner));
      const list = await loadRuns();
      const limit = Math.max(1, Math.min(MAX_RUNS, Number((flags || {}).runHistoryLimit) || FEATURE_DEFAULTS.runHistoryLimit));
      const slim = { ...report, ...(session ? { session } : {}), steps: report.steps.map(({ screenshot, ...s }) => s) };
      if (!mayStore({ tabId: report.tabId, clientId: owner || "user", data: slim })) slim.unsaved = true; // in memory only
      if (slim.unsaved) report.saved = false;
      runsCache = [slim, ...list.filter((r) => r.runId !== report.runId)].slice(0, limit);
      clearTimeout(runsWriteTimer);
      runsWriteTimer = setTimeout(flushRuns, RUNS_WRITE_DEBOUNCE_MS);
    }
    // Popup → Storage → "Clear run history". The SW removes the storage
    // key; this drops the in-memory copy and any queued write so the old
    // history is not written back. Running runs are kept (they land in the
    // emptied history when they finish); finished ones leave memory.
    async function clearRunHistory() {
      clearTimeout(runsWriteTimer);
      runsWriteTimer = null;
      runsCache = [];
      runsWrittenSig = "";
      // A write that was already in flight could land after the SW's
      // remove: wait for it, then make sure the key is gone.
      try { await runsWriteChain; } catch (_) {}
      try {
        if (typeof storage.local.remove === "function") await storage.local.remove(RUNS_KEY);
        else await storage.local.set({ [RUNS_KEY]: [] });
      } catch (_) {}
      let dropped = 0;
      for (const [id, l] of [...runs.entries()]) {
        if (l.report.status !== "running") { runs.delete(id); dropped++; }
      }
      for (const [id, b] of [...batches.entries()]) {
        if (b.finishedAt) { batches.delete(id); dropped++; }
      }
      return { ok: true, dropped };
    }
    // Popup → Storage → "Clear workflow drafts" (the SW removes the session copy).
    async function clearDrafts() {
      const had = drafts.size > 0;
      drafts.clear();
      return { ok: true, cleared: had };
    }
    async function storeDrafts() {
      try {
        if (!storage.session) return;
        const kept = [...drafts].filter(([owner, draft]) => mayStore({ clientId: owner ?? "user", data: draft }));
        const { null: user = null, ...ofSessions } = Object.fromEntries(kept);
        await storage.session.set({ [DRAFT_KEY]: user, [SESSION_DRAFTS_KEY]: ofSessions });
      } catch (_) {}
    }
    async function keepDraft(owners, draft) {
      await ready; // or the stored ones would be written over
      for (const owner of owners) {
        drafts.delete(owner); // to the end
        drafts.set(owner, draft);
      }
      // A session's goes when it ends. Other clients just stop coming.
      const spare = [...drafts.keys()].filter((owner) => owner !== null);
      for (const owner of spare.slice(0, -MAX_DRAFTS)) drafts.delete(owner);
      await storeDrafts();
    }

    // Someone else changed the history (popup "Clear run history"): adopt it.
    try {
      if (storage && storage.onChanged && typeof storage.onChanged.addListener === "function") {
        storage.onChanged.addListener((changes, area) => {
          if (area !== "local" || !changes || !changes[RUNS_KEY]) return;
          const next = changes[RUNS_KEY].newValue;
          if (runsSig(next) === runsWrittenSig) return; // our own write
          runsCache = Array.isArray(next) ? next.slice() : [];
          runsWrittenSig = runsSig(runsCache);
        });
      }
    } catch (_) {}

    // In-flight recording state lives in session storage so a SW restart
    // keeps recording. Writes are debounced for bursts but never starved:
    // a pending change is written at least once a second, and start/stop
    // write immediately.
    let recPersistTimer = null;
    let recLastWrite = 0;
    function writeRecNow() {
      clearTimeout(recPersistTimer);
      recPersistTimer = null;
      recLastWrite = Date.now();
      try {
        if (!storage.session) return Promise.resolve();
        const value = rec && mayStore({ tabId: rec.tabId, clientId: rec.startedBy ?? "user", data: rec.steps }) ? { ...rec, steps: rec.steps.slice() } : null;
        return Promise.resolve(storage.session.set({ [REC_KEY]: value })).catch(() => {});
      } catch (_) {
        return Promise.resolve();
      }
    }
    function schedulePersistRec() {
      if (Date.now() - recLastWrite >= REC_PERSIST_MAX_WAIT_MS) {
        writeRecNow();
        return;
      }
      if (recPersistTimer) return; // a write within 150 ms is already queued
      recPersistTimer = setTimeout(writeRecNow, REC_PERSIST_DEBOUNCE_MS);
    }

    // Recorder events (step messages, navigations) that arrive while the
    // SW is still reading the in-flight recording back from session
    // storage are queued and replayed once it is known.
    let hydrated = false;
    const earlyEvents = [];
    async function doHydrate() {
      try {
        if (storage.session) {
          const got = await storage.session.get(REC_KEY);
          if (!rec && got && got[REC_KEY] && got[REC_KEY].nonce) rec = got[REC_KEY];
          const kept = await storage.session.get([DRAFT_KEY, SESSION_DRAFTS_KEY]);
          if (kept && kept[DRAFT_KEY]) drafts.set(null, kept[DRAFT_KEY]);
          for (const [id, draft] of Object.entries((kept && kept[SESSION_DRAFTS_KEY]) || {})) drafts.set(id, draft);
        }
      } catch (_) {}
      hydrated = true;
      const queued = earlyEvents.splice(0);
      for (const fn of queued) {
        try { fn(); } catch (_) {}
      }
      if (rec) broadcast({ wfRecording: true });
    }
    const ready = doHydrate();
    function hydrate() {
      return ready;
    }
    function whenHydrated(fn) {
      if (hydrated) return fn();
      if (earlyEvents.length < 2000) earlyEvents.push(fn);
      return undefined;
    }

    // ── page calls with lazy library injection ──
    async function injectLib(tabId) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await exec(tabId, _pageWfLib, []);
          return true;
        } catch (err) {
          if (attempt === 2) throw err;
          await Promise.resolve(ctx.waitForTabComplete(tabId, 8000)).catch(() => {});
          await sleep(250);
        }
      }
      return false;
    }
    // Call a page entry point; inject the library only when the page says
    // it is missing (first call on a new document) and retry once. A call
    // that throws (document replaced mid-call) waits for the tab, injects
    // and retries once too, unless `acted(err)` says that the first try may
    // have acted: then nobody knows, and the reply says so.
    // beforeRetry: the new document may not be one the call is meant for.
    async function execLib(tabId, fn, args, { acted, beforeRetry } = {}) {
      for (let last = false; ; last = true) {
        let res;
        try {
          res = await exec(tabId, fn, args);
        } catch (err) {
          if (acted && acted(err)) return notKnown(err && err.message);
          if (last) throw err;
          await injectLib(tabId);
          if (beforeRetry) await beforeRetry();
          continue;
        }
        if (last || !res || !res.needLib) return res;
        await injectLib(tabId);
        if (beforeRetry) await beforeRetry();
      }
    }
    const notKnown = (why) => ({
      ok: false,
      unknown: true,
      error: `It is not known whether this step acted: ${why || "the page went away before it answered"}. Look at the page before you do it again.`,
    });
    // The browser's words for a call that never got into a page. ctx.isRefusal knows more where a
    // page's own words can come back.
    const neverRan = (err) => ctx.isRefusal ? ctx.isRefusal(err) : /^(cannot (access|inject)|missing host permission|no (tab|frame) with id|invalid (tab|frame) id)/i.test(String((err && err.message) || err));

    // A step of a run, in the page. The page asks before it acts (mayAct), so without a yes
    // nothing was done, and the step can go on in the page that came instead, unless
    // beforeRetry throws because that one is not the run's.
    async function actInPage(live, tabId, fn, args, beforeRetry) {
      const acted = () => !!live.acted;
      const ask = () => {
        const work = execLib(tabId, fn, [...args, live.token], { acted, beforeRetry });
        work.catch(() => {}); // nobody may be waiting for it any more
        return ctx.whileOurs ? ctx.whileOurs(tabId, work) : work;
      };
      const res = await ask();
      if (res && res.unknown && beforeRetry) await beforeRetry();
      if (res != null || live.cancel) return res; // null: the page went away, or its code failed
      if (beforeRetry) await beforeRetry();
      if (acted()) return notKnown();
      live.token += "+"; // the page that went away may come back, and still ask
      await Promise.resolve(ctx.waitForTabComplete(tabId, 8000)).catch(() => {});
      if (beforeRetry) await beforeRetry();
      const again = await ask();
      if (again == null && !live.cancel && beforeRetry) await beforeRetry();
      return again == null && acted() && !live.cancel ? notKnown() : again;
    }

    async function injectRecorder(tabId) {
      const flags = await features();
      return execLib(tabId, _pageWfStartRecording, [rec.nonce, { indicator: flags.overlayRecordingIndicator !== false }]);
    }

    // ── recorder ──
    async function recordStart(params, callCtx) {
      await ready;
      if (rec) {
        return {
          ok: false,
          error: ownsRecording(callCtx)
            ? "A workflow recording is already running. Call workflow_record_stop first."
            : "A workflow recording is already running, and it is not this session's. Only one can run at a time: try again later, or ask the user.",
          ...(ownsRecording(callCtx) ? { tabId: rec.tabId } : {}),
        };
      }
      const tab = params && params.tabId != null ? await chrome.tabs.get(params.tabId) : await ctx.getActiveTab(callCtx);
      if (!mayKeep(callCtx, { tabId: tab.id })) return notSaved("A recording is written down as it goes, and AutoDOM keeps nothing about incognito tabs.");
      if (params && params.url) {
        await chrome.tabs.update(tab.id, { url: params.url });
        await ctx.waitForTabComplete(tab.id);
      }
      const fresh = await chrome.tabs.get(tab.id);
      rec = {
        nonce: newId("rec"),
        tabId: tab.id,
        steps: [],
        startedAt: Date.now(),
        startUrl: fresh.url || (params && params.url) || "",
        startedBy: sessionOf(callCtx),
      };
      writeRecNow();
      try {
        await injectRecorder(tab.id);
      } catch (err) {
        const msg = String((err && err.message) || err);
        rec = null;
        writeRecNow();
        return { ok: false, error: `Could not start recorder on this page: ${msg}` };
      }
      broadcast({ wfRecording: true });
      return {
        ok: true,
        recording: true,
        tabId: tab.id,
        startUrl: rec.startUrl,
        hint: "Interact with the page (or drive it with tools). Navigation, clicks, typing, selects, checkboxes and Enter/Escape are captured. Call workflow_record_stop when done.",
      };
    }

    // The draft is whose the recording was, and the one's who stopped it.
    async function storeDraft(r, params, callCtx) {
      const draft = buildDraft({
        steps: r.steps,
        startUrl: r.startUrl,
        name: params && params.name,
        description: params && params.description,
        source: "recording",
      });
      await keepDraft(new Set([r.startedBy || null, ...(callCtx ? [sessionOf(callCtx)] : [])]), draft);
      return draft;
    }

    const PAGE_TIDY_MS = 1000;
    async function recordStop(params, callCtx, { released = false } = {}) {
      await ready;
      if (!rec) return { ok: false, error: "No workflow recording in progress" };
      const r = rec;
      if (ctx.recordingEnds) await ctx.recordingEnds(r.tabId, { released }); // while it still counts as one
      rec = null;
      await writeRecNow();
      broadcast({ wfRecording: false });
      // Only tidies the page, which can do that later if a dialog holds it now.
      await Promise.race([exec(r.tabId, _pageWfStopRecording, []).catch(() => {}), sleep(PAGE_TIDY_MS)]);
      const draft = await storeDraft(r, params, callCtx);
      let saved = false;
      const may = !(params && params.save) || mayKeep(callCtx, { tabId: r.tabId, data: draft });
      if (params && params.save && may) {
        await putWorkflow(draft);
        saved = true;
        emitSaved(draft, "record", callCtx);
      }
      return {
        ok: true,
        saved,
        workflow: draft,
        markdown: toMarkdown(draft),
        ...(!may && { note: `INCOGNITO_NOT_SAVED: ${SAYS_PRIVATE}` }),
        hint: saved
          ? `Saved as ${draft.id}. Run it with workflow_run { id: "${draft.id}" }.`
          : "Review the draft, then call workflow_save (optionally with name/description or an edited workflow) to keep it.",
      };
    }

    // Another session is not told which tab is recorded.
    function ownsRecording(callCtx) {
      const session = sessionOf(callCtx);
      return !session || rec.startedBy === session;
    }

    // The session gives these tabs up: what the user does there from now on is
    // not for its recording. What it has stays as a draft, as after a stop.
    async function endRecordingOf(sessionId, tabIds) {
      await ready;
      if (rec && rec.startedBy === sessionId && tabIds.includes(rec.tabId)) await recordStop(undefined, undefined, { released: true });
    }

    // The recording tab was closed: keep what was captured as an unsaved
    // draft (workflow_save picks it up) and end the recording.
    async function onTabRemoved(tabId) {
      await ready;
      for (const live of runs.values()) {
        if (live.report.status === "running" && live.report.tabId === tabId) live.tabClosed = true;
      }
      if (!rec || rec.tabId !== tabId) return null;
      const r = rec;
      rec = null;
      await writeRecNow();
      broadcast({ wfRecording: false });
      const draft = await storeDraft(r, { description: "Recording ended because its tab was closed." });
      log("[AutoDOM WF] recording tab closed; kept draft", draft.id);
      return draft;
    }

    function pushStep(step) {
      if (!rec) return;
      if (step.replacesPrevious) {
        delete step.replacesPrevious;
        const prev = rec.steps[rec.steps.length - 1];
        if (prev && prev.action === "click" && prev.locator && step.locator && prev.locator.css === step.locator.css) rec.steps.pop();
      }
      rec.steps.push(step);
      if (rec.steps.length > 2000) rec.steps.shift();
      schedulePersistRec();
    }

    function handleStepMessage(message, sender) {
      if (!rec || message.nonce !== rec.nonce) return;
      if (sender && sender.tab && sender.tab.id !== rec.tabId) return;
      const step = message.step || {};
      if (!ACTIONS.has(step.action)) return;
      pushStep(step);
    }

    // Synchronous (the SW's onMessage listener returns right away). Steps
    // that arrive before hydrate() finished are buffered, not dropped.
    function onRuntimeMessage(message, sender) {
      if (!message || message.type !== "AUTODOM_WF_STEP") return false;
      whenHydrated(() => handleStepMessage(message, sender));
      return true;
    }

    // Typed / bookmarked / agent-driven navigations become navigate steps;
    // link clicks and form submits are implied by the step that caused them.
    function onNavigationCommitted(details) {
      whenHydrated(() => {
        if (!rec || details.tabId !== rec.tabId || details.frameId !== 0) return;
        const tt = details.transitionType || "";
        const q = details.transitionQualifiers || [];
        if (/^(chrome|about|chrome-extension|devtools):/.test(details.url || "")) return;
        if (q.includes("forward_back")) return;
        const explicit = ["typed", "auto_bookmark", "generated", "keyword", "keyword_generated"].includes(tt) || q.includes("from_address_bar");
        pushStep({ action: "navigate", url: details.url, t: Date.now(), ...(explicit ? {} : { implied: true }) });
      });
    }

    async function onNavigationCompleted(details) {
      await ready;
      if (!rec || details.tabId !== rec.tabId || details.frameId !== 0) return;
      try {
        await injectRecorder(details.tabId);
      } catch (err) {
        log("[AutoDOM WF] re-inject recorder failed:", err && err.message);
      }
    }

    // tabId: where the tool works, when only that tab's steps belong here.
    function noteAgentTool(tool, params, tabId = null) {
      whenHydrated(() => {
        if (!rec || (tabId != null && tabId !== rec.tabId)) return;
        if ((tool === "navigate" || tool === "browser_navigate") && params && params.url) {
          pushStep({ action: "navigate", url: String(params.url), t: Date.now() });
        }
      });
    }

    // ── runner ──
    async function safeDigest(tabId) {
      try {
        const d = await execLib(tabId, _pageWfDigest, []);
        return d && !d.needLib ? d : null;
      } catch (_) {
        return null;
      }
    }

    async function waitIfLoading(tabId) {
      try {
        const tab = await chrome.tabs.get(tabId);
        if (tab.status === "loading") await ctx.waitForTabComplete(tabId, 15000);
        return true;
      } catch (_) {
        return false;
      }
    }

    // After an action. balanced: fixed wait (250 ms default) then the load.
    // fast: 50 ms, then the load if one started, else until the DOM has
    // been quiet for 100 ms (capped at 250 ms). An explicit step.waitMs is
    // always a plain wait.
    async function settle(tabId, ms, opts) {
      if (opts && opts.fast) {
        await sleep(50);
        try {
          const tab = await chrome.tabs.get(tabId);
          if (tab.status === "loading") {
            await ctx.waitForTabComplete(tabId, 15000);
            return;
          }
        } catch (_) {
          return;
        }
        try { await exec(tabId, _pageWfQuiet, [100, 250]); } catch (_) {}
        await waitIfLoading(tabId);
        return;
      }
      await sleep(ms);
      await waitIfLoading(tabId);
    }

    // Navigate and wait for the load. The onUpdated listener is registered
    // before tabs.update so a fast load cannot be missed.
    function navigateAndWait(tabId, url, timeoutMs) {
      const onUpdated = globalThis.chrome && chrome.tabs && chrome.tabs.onUpdated;
      if (!onUpdated || typeof onUpdated.addListener !== "function") {
        return Promise.resolve(chrome.tabs.update(tabId, { url })).then(() => settle(tabId, 300));
      }
      return new Promise((resolve, reject) => {
        let done = false;
        let sawLoading = false;
        const finish = (err) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          try { onUpdated.removeListener(listener); } catch (_) {}
          if (err) reject(err);
          else resolve();
        };
        const listener = (id, info) => {
          if (id !== tabId || !info) return;
          if (info.status === "loading") sawLoading = true;
          if (info.status === "complete" && sawLoading) finish();
        };
        const timer = setTimeout(() => finish(), Math.max(1000, timeoutMs || 15000));
        onUpdated.addListener(listener);
        Promise.resolve(chrome.tabs.update(tabId, { url })).then(
          async () => {
            // Same-document navigations (hash change) may never report a load.
            await sleep(300);
            if (done || sawLoading) return;
            try {
              const tab = await chrome.tabs.get(tabId);
              if (tab.status !== "loading") finish();
            } catch (_) {
              finish();
            }
          },
          (err) => finish(err),
        );
      });
    }

    async function llmPickCandidate(step, list) {
      if (typeof ctx.llmPick !== "function") return null;
      const prompt =
        "A recorded browser automation step no longer matches the page. Pick the element that best fulfils the step.\n" +
        `Step: ${stepSentence(step)}\n` +
        `Recorded target: ${JSON.stringify({ ...step.locator, xpath: undefined, css: undefined })}\n` +
        "Candidates (one per line, ref first):\n" +
        list.slice(0, 150).map(compactLine).join("\n") +
        '\nAnswer with only the ref (e.g. "@e12"), or "none" if no candidate fits.';
      try {
        const answer = String((await ctx.llmPick(prompt)) || "");
        const m = answer.match(/@?(e\d+)/);
        return m ? list.find((c) => c.ref === m[1]) || null : null;
      } catch (err) {
        log("[AutoDOM WF] llm heal failed:", err && err.message);
        return null;
      }
    }

    // Last resort: screenshot with numbered boxes on every on-screen control;
    // a vision model names the box that fulfils the step. The boxes are
    // needed in the screenshot itself, so with Features → overlayVisionMarks
    // off they are still drawn but removed right after the capture instead
    // of staying up while the model answers.
    async function visionPickCandidate(tabId, step, opts) {
      if (typeof ctx.visionPick !== "function" || typeof ctx.captureScreenshot !== "function") return null;
      const keepMarks = !(opts && opts.showMarks === false);
      try {
        const marked = await execLib(tabId, _pageWfMark, [120, (step.locator && step.locator.bbox) || null]);
        if (!marked || !marked.ok || !marked.marks.length) return null;
        let image;
        try {
          image = await ctx.captureScreenshot(tabId, opts.startedBy);
        } finally {
          if (!keepMarks) {
            try { await exec(tabId, _pageWfClearMarks, []); } catch (_) {}
          }
        }
        if (!image) return null;
        const lines = marked.marks.map((m) => {
          const name = m.accessibleName || m.label || m.placeholder || m.text || "";
          return `${m.n}: ${m.role || m.tag}${name ? ` "${String(name).slice(0, 60)}"` : ""}`;
        });
        const prompt =
          "The screenshot has red numbered boxes on the page's interactive elements. A recorded browser step no longer matches the page.\n" +
          `Step: ${stepSentence(step)}\n` +
          `Recorded target: ${JSON.stringify({ role: step.locator && step.locator.role, name: step.locator && (step.locator.accessibleName || step.locator.label || step.locator.text), tag: step.locator && step.locator.tag })}\n` +
          "Boxes:\n" + lines.join("\n") +
          '\nWhich box is the element the step should act on? Answer with only its number, or "none".';
        const answer = String((await ctx.visionPick({ prompt, image })) || "").trim();
        if (/^none\b/i.test(answer)) return null;
        const m = answer.match(/\b(\d{1,3})\b/);
        return m ? marked.marks.find((x) => x.n === Number(m[1])) || null : null;
      } catch (err) {
        log("[AutoDOM WF] vision heal failed:", err && err.message);
        return null;
      } finally {
        if (keepMarks) {
          try { await exec(tabId, _pageWfClearMarks, []); } catch (_) {}
        }
      }
    }

    async function healStep(tabId, step, opts, live) {
      const res = await execLib(tabId, _pageWfCandidates, [300]);
      const list = (res && res.candidates) || [];
      if (!list.length) return null;
      const pool = step.action === "fill" ? list.filter((c) => ["input", "textarea"].includes(c.tag) || c.role === "textbox") : list;
      const heuristic = pickHeuristic(step.locator || {}, pool.length ? pool : list);
      let chosen = heuristic && { candidate: heuristic.candidate, via: "heuristic", score: heuristic.score };
      if (!chosen) {
        const viaLlm = await llmPickCandidate(step, pool.length ? pool : list);
        if (viaLlm) chosen = { candidate: viaLlm, via: "llm" };
      }
      if (!chosen && opts && opts.vision === true) {
        const viaVision = await visionPickCandidate(tabId, step, { showMarks: opts.showMarks, startedBy: opts.startedBy });
        if (viaVision) chosen = { candidate: viaVision, via: "vision" };
      }
      if (!chosen || live.cancel) return null;
      live.healedVia = chosen.via;
      const acted = await actInPage(live, tabId, _pageWfActOnRef, [chosen.candidate.ref, step], opts && opts.beforeRetry);
      if (acted && acted.unknown) return acted;
      if (!acted || !acted.ok) {
        if (acted) live.acted = null; // it answered that nothing was done
        return null;
      }
      return { ...acted, healedVia: chosen.via, score: chosen.score };
    }

    function serialized(fn) {
      const next = persistChain.then(fn, fn);
      persistChain = next.catch(() => {});
      return next;
    }

    const originOf = (url) => {
      try { return new URL(url).origin; } catch (_) { return ""; }
    };

    // What would reverse this step. Storage and cookie deltas only count when
    // the page stayed on the same origin (a new origin's keys are not ours).
    // storeOf: resolves to the tab's cookie store; it throws when that is not known.
    async function undoOpsFor(step, res, before, after, diff, storeOf) {
      const ops = [];
      if (["fill", "select", "check"].includes(step.action) && res && res.prev && res.prev.kind !== "none") {
        ops.push({
          type: "field",
          step: { action: step.action, locator: (res.undoAt || res.after || step.locator), value: res.prev.value },
          ...(res.origin ? { origin: res.origin } : {}),
          ...(res.afterHash ? { expectedHash: res.afterHash } : {}),
        });
      }
      const sameOrigin = before && after && originOf(before.url) && originOf(before.url) === originOf(after.url);
      if (diff && sameOrigin) {
        const local = (diff.localStorage && diff.localStorage.added) || [];
        const session = (diff.sessionStorage && diff.sessionStorage.added) || [];
        if (local.length || session.length) ops.push({ type: "storage", origin: originOf(after.url), local, session });
        const pathOf = (u) => { try { return new URL(u).pathname; } catch (_) { return ""; } };
        const names = pathOf(before.url) === pathOf(after.url) ? (diff.cookies && diff.cookies.added) || [] : [];
        if (names.length) {
          try {
            const storeId = await storeOf();
            ops.push({ type: "cookies", url: after.url, names, ...(storeId && { storeId }) });
          } catch (_) {}
        }
      }
      if (diff && diff.url) ops.push({ type: "navigation", from: diff.url.from, to: diff.url.to });
      return ops;
    }

    // Undo data is RAM-only (session storage): it can hold earlier field values. That of an
    // incognito tab or session is only here, and gone when this worker stops.
    const unsavedUndo = new Map(); // runId → info
    function keepUndoHere(runId, info) {
      unsavedUndo.delete(runId);
      unsavedUndo.set(runId, info);
      if (unsavedUndo.size > MAX_UNDO_RUNS) unsavedUndo.delete(unsavedUndo.keys().next().value);
    }
    async function saveUndo(runId, info) {
      if (!mayStore({ tabId: info.tabId, clientId: info.session ?? "user", data: info })) return keepUndoHere(runId, info);
      if (!storage.session) return;
      const got = await storage.session.get(UNDO_KEY);
      const map = (got && got[UNDO_KEY]) || {};
      map[runId] = { ...info, createdAt: Date.now() };
      const keep = Object.entries(map).sort((a, b) => b[1].createdAt - a[1].createdAt).slice(0, MAX_UNDO_RUNS);
      await storage.session.set({ [UNDO_KEY]: Object.fromEntries(keep) });
    }
    // `reader`: a call context that may not see it gets null.
    async function getUndo(runId, reader) {
      const here = unsavedUndo.get(runId);
      if (here) return (await mayRead(here.session, reader)) ? here : null;
      if (!storage.session) return null;
      const key = isCodeRun(runId) ? CODE_UNDO_KEY : UNDO_KEY;
      const got = await storage.session.get(key);
      const info = ((got && got[key]) || {})[runId];
      return info && (await mayRead(info.session, reader)) ? info : null;
    }
    /** The tabs run_undo would write to. None when the caller may not read the run. */
    async function undoTabs(runId, reader) {
      const info = await getUndo(runId, reader);
      if (!info) return [];
      return [...new Set([info.tabId, ...info.steps.map((step) => step.tabId)].filter((id) => id != null))];
    }
    const isCodeRun = (runId) => /^code_[a-z0-9]+_[a-z0-9]+$/.test(String(runId || ""));

    // run_code scripts: one undo step per tool call, appended as calls run.
    // RAM only (session storage), like workflow undo; their own 20-run cap.
    let codeUndoChain = Promise.resolve();
    function appendCodeUndo(runId, step, session) {
      if (!storage.session || !isCodeRun(runId)) return Promise.resolve(false);
      const write = async () => {
        const got = await storage.session.get(CODE_UNDO_KEY);
        const map = (got && got[CODE_UNDO_KEY]) || {};
        const info = unsavedUndo.get(runId) || map[runId] || { kind: "code", steps: [], createdAt: Date.now() };
        if (session) info.session = session;
        info.steps = info.steps.filter((st) => st.index !== step.index).concat([step]).sort((a, b) => a.index - b.index);
        info.tabId = step.tabId;
        if (unsavedUndo.has(runId) || !mayStore({ tabId: step.tabId, clientId: session ?? "user", data: step })) {
          keepUndoHere(runId, info);
          if (!map[runId]) return true;
          delete map[runId]; // its earlier steps
        } else map[runId] = info;
        const keep = Object.entries(map).sort((a, b) => b[1].createdAt - a[1].createdAt).slice(0, MAX_UNDO_RUNS);
        await storage.session.set({ [CODE_UNDO_KEY]: Object.fromEntries(keep) });
        return true;
      };
      // Serialized: parallel calls of one script must not lose each other's steps.
      const next = codeUndoChain.then(write, write);
      codeUndoChain = next.catch(() => {});
      return next;
    }

    // ── cancelling ──
    // run_cancel ends a run within about a second, also in the middle of a step: every wait
    // of the run goes through unlessCancelled. Nothing can take back what a step has done, so
    // one that acted is still reported as done, with what is needed to undo it.
    const ANSWER_MS = 500; // how long a cancelled run still waits for the page

    function newLive(report, wf, { startedBy = null, session = null } = {}) {
      const live = { report, cancel: false, paused: false, heldBack: false, wf, token: null, acted: null, healedVia: null, startedBy, session };
      live.whenCancelled = new Promise((resolve) => { live.onCancel = resolve; });
      return live;
    }

    // What the promise gives, or undefined once the run is cancelled and graceMs have passed.
    function unlessCancelled(live, promise, graceMs) {
      promise = Promise.resolve(promise);
      promise.catch(() => {}); // nobody may be waiting for it any more
      return Promise.race([promise, live.whenCancelled.then(() => (graceMs ? sleep(graceMs) : undefined))]);
    }

    // The result of a step's work in the page.
    async function stepResult(live, work) {
      let res = await unlessCancelled(live, work);
      if (res == null && live.cancel) {
        if (live.acted) res = await unlessCancelled(live, work, ANSWER_MS);
        // Asked again: the page may have told meanwhile that the element was gone.
        if (res == null && live.acted) return { ok: true, ...live.acted, note: "The page had not answered yet when the run was cancelled." };
      }
      if (live.cancel && (res == null || res.cancelled)) res = { ok: false, error: "cancelled before it did anything" };
      if (res && !res.ok) live.acted = null;
      return res;
    }

    // A page asks right before a step acts in it, or tells that the element was gone after the
    // yes: see askToAct.
    function mayAct(message, sender) {
      const { token, gone, prev, after, undoAt, origin, strategy } = message || {};
      const live = token ? [...runs.values()].find((l) => l.token === token) : null;
      if (!live || !sender || !sender.tab || sender.tab.id !== live.report.tabId) return { go: false };
      if (gone) live.acted = null;
      if (live.cancel || live.report.status !== "running") return { go: false };
      if (live.paused) {
        live.heldBack = true;
        return { go: false };
      }
      if (!gone) live.acted = { strategy, after, ...(undoAt ? { undoAt } : {}), ...(prev ? { prev, origin } : {}), ...(live.healedVia ? { healedVia: live.healedVia } : {}) };
      return { go: true };
    }

    // The user took the tab over (or the run was paused) during a step that has not acted, by
    // its result or before it began: once the tab is handed back, the step is done from its start.
    // A check never acts.
    const heldBack = (live, step, res) =>
      !live.cancel && !live.acted && (live.paused || live.heldBack) && (!res || (!res.ok && (res.cancelled || res.notFound || step.action === "assert")));

    // ── live run bookkeeping ──
    function trackRun(live) {
      runs.set(live.report.runId, live);
      currentRunId = live.report.runId;
      broadcast({ activeRunId: currentRunId });
    }
    // Finished runs stay in memory for 5 minutes (at most 20 of them);
    // run_get then reads the persisted history.
    function retireRun(runId) {
      unrefTimer(setTimeout(() => {
        const l = runs.get(runId);
        if (l && l.report.status !== "running") runs.delete(runId);
      }, FINISHED_TTL_MS));
      const finished = [...runs.entries()].filter(([, l]) => l.report.status !== "running");
      if (finished.length > MAX_FINISHED_LIVE) {
        finished.sort((a, b) => (a[1].report.finishedAt || 0) - (b[1].report.finishedAt || 0));
        for (const [id] of finished.slice(0, finished.length - MAX_FINISHED_LIVE)) runs.delete(id);
      }
      if (currentRunId === runId) {
        const still = [...runs.values()].filter((l) => l.report.status === "running");
        currentRunId = still.length ? still[still.length - 1].report.runId : null;
        broadcast({ activeRunId: currentRunId });
      }
    }
    function retireBatch(batchId) {
      unrefTimer(setTimeout(() => {
        const b = batches.get(batchId);
        if (b && b.finishedAt) batches.delete(batchId);
      }, FINISHED_TTL_MS));
      const finished = [...batches.entries()].filter(([, b]) => b.finishedAt);
      if (finished.length > MAX_FINISHED_LIVE) {
        finished.sort((a, b) => a[1].finishedAt - b[1].finishedAt);
        for (const [id] of finished.slice(0, finished.length - MAX_FINISHED_LIVE)) batches.delete(id);
      }
    }

    async function tabAlive(tabId) {
      try { await chrome.tabs.get(tabId); return true; } catch (_) { return false; }
    }

    // Dry run: resolve every step against the page without acting. Stops
    // checking once a step could change the page (click / key press) because
    // later targets may not exist yet; checkAll:true keeps going best-effort.
    async function runDry(wf, params, tab, values, closeIfOwned, flags, guard) {
      const runId = newId("run");
      const report = {
        runId,
        workflowId: wf.id,
        workflowName: wf.name,
        trigger: params.trigger || "manual",
        ...(params.batchId ? { batchId: params.batchId } : {}),
        mode: "dry",
        status: "running",
        tabId: tab.id,
        startedAt: Date.now(),
        finishedAt: null,
        durationMs: null,
        healed: 0,
        steps: [],
        summary: null,
        error: null,
        note: "Dry run: nothing was clicked, typed or changed. Page loads at the start of the workflow are performed.",
      };
      const live = newLive(report, wf, params);
      trackRun(live);
      const visionLater = await visionAllowed(params, flags);
      const promise = (async () => {
        try {
          let canCheck = true;
          let leading = true;
          const timeout = Math.max(300, Math.min(15000, Number(params.stepTimeoutMs) || 1500));
          for (let i = 0; i < wf.steps.length; i++) {
            if (live.cancel) { report.status = "cancelled"; break; }
            if (live.tabClosed) { report.status = "failed"; report.error = "The run's tab was closed."; break; }
            const raw = wf.steps[i];
            const step = { ...raw, value: substitute(raw.value, values), url: substitute(raw.url, values) };
            if (raw.assert) step.assert = { ...raw.assert, value: substitute(raw.assert.value, values) };
            const entry = { index: i, action: step.action, target: step.action === "navigate" ? step.url : describeTarget(step.locator), ok: true };
            report.steps.push(entry);
            if (step.action === "navigate") {
              if (canCheck && leading && params.load !== false) {
                const stop = ctx.checkTab ? await ctx.checkTab(tab.id, live.startedBy, { ownTab: !!(params.newTab && params.tabId == null) }) : null;
                if (stop) { Object.assign(report, { status: "failed", error: stop.error, code: stop.code, stop: true }); break; }
                const refused = guard && (await guard(tab.id, step));
                if (refused) throw new Error(refused);
                if (live.cancel) { report.status = "cancelled"; break; }
                const endStep = ctx.beginStep ? ctx.beginStep(tab.id, "navigate", { url: step.url }) : () => {};
                await unlessCancelled(live, navigateAndWait(tab.id, step.url)).finally(endStep);
                entry.note = live.cancel ? "the page was still loading when the run was cancelled" : "page loaded";
              } else {
                entry.unchecked = "navigates away; later steps depend on it";
                canCheck = params.checkAll === true ? canCheck : false;
              }
              continue;
            }
            if (["wait", "upload", "scroll"].includes(step.action)) continue;
            leading = false;
            if (!canCheck) { entry.unchecked = "depends on an earlier step that changes the page"; continue; }
            let found = null;
            const deadline = Date.now() + timeout;
            do {
              found = await unlessCancelled(live, execLib(tab.id, _pageWfResolveOnly, [step]));
              if (live.cancel || (found && found.found)) break;
              await unlessCancelled(live, sleep(250));
            } while (Date.now() < deadline && !live.cancel);
            if (live.cancel) { entry.unchecked = "the run was cancelled"; continue; }
            if (found && found.found) {
              entry.strategy = found.strategy;
              if (found.ambiguous) entry.ambiguous = true;
              if (found.note) entry.note = found.note;
              if (found.visible === false) entry.note = "found but not visible";
            } else {
              entry.ok = false;
              entry.error = step.action === "assert" ? (found && found.note) || "assertion does not hold" : "element not found";
              if (step.action !== "assert" && step.locator) {
                const cands = await unlessCancelled(live, execLib(tab.id, _pageWfCandidates, [300]));
                const pick = pickHeuristic(step.locator, (cands && cands.candidates) || []);
                if (pick) {
                  entry.wouldHealTo = describeTarget(pick.candidate);
                  entry.healScore = pick.score;
                } else if (visionLater) {
                  entry.maybeHealable = "no confident match; a vision model would be asked at run time";
                }
              }
            }
            if (MAY_CHANGE_PAGE.has(step.action) && params.checkAll !== true) canCheck = false;
          }
          const checked = report.steps.filter((s) => !s.unchecked && !["navigate", "wait", "upload", "scroll"].includes(s.action));
          const missing = checked.filter((s) => !s.ok);
          const healable = missing.filter((s) => s.wouldHealTo);
          report.summary = {
            steps: report.steps.length,
            checked: checked.length,
            unchecked: report.steps.filter((s) => s.unchecked).length,
            found: checked.length - missing.length,
            missing: missing.length,
            healable: healable.length,
          };
          if (report.status === "running" && live.cancel) report.status = "cancelled";
          if (report.status === "running") {
            report.status = !missing.length ? "dry_ok" : missing.length === healable.length ? "dry_needs_heal" : "dry_broken";
            if (missing.length) {
              report.error = `${missing.length} of ${checked.length} checked steps would not find their target` +
                (healable.length ? ` (${healable.length} could self-heal)` : "") + ".";
            }
          }
        } catch (err) {
          report.status = "failed";
          report.error = String((err && err.message) || err);
        } finally {
          report.finishedAt = Date.now();
          report.durationMs = report.finishedAt - report.startedAt;
          try { await serialized(() => pushRun(report, flags, live.session)); } catch (_) {}
          retireRun(runId);
          await closeIfOwned();
          if (typeof params.onDone === "function") {
            try { params.onDone(report); } catch (_) {}
          }
        }
        return report;
      })();
      live.promise = promise;
      return { ok: true, runId, promise, report };
    }

    // callCtx is the SW call context of the tool call that started the run.
    // It is only used to pick the tab here — never kept on the run, which
    // outlives the call.
    async function resolveRunTab(params, callCtx) {
      if (params && params.tabId != null) return chrome.tabs.get(params.tabId);
      if (params && params.newTab && typeof ctx.openRunTab === "function") return ctx.openRunTab(params.session ?? null);
      return ctx.getActiveTab(callCtx);
    }

    // Resolves (with null) when the calling tool call is cancelled, so a
    // handler that waits on a run can return early; the run keeps going.
    function whenAborted(signal) {
      if (!signal) return new Promise(() => {});
      if (signal.aborted) return Promise.resolve(null);
      return new Promise((r) => signal.addEventListener("abort", () => r(null), { once: true }));
    }

    async function runWorkflow(wf, params, callCtx) {
      params = params || {};
      const errors = validateWorkflow(wf);
      if (errors.length) return { ok: false, error: "Invalid workflow", details: errors };
      const flags = await features();
      const requested = params.mode == null || params.mode === "" ? flags.defaultRunMode : params.mode;
      const mode = requested === "strict" ? "strict" : requested === "dry" ? "dry" : "heal";
      const { values, missing } = resolveVariables(wf, params.variables || {});
      // A dry run never types anything, so secrets are not needed for it.
      if (missing.length && mode !== "dry") {
        return { ok: false, error: `Missing values for variables: ${missing.join(", ")}`, missing };
      }
      const stepTimeoutMs = Math.max(500, Math.min(60000, Number(params.stepTimeoutMs) || 8000));
      let tab;
      try {
        tab = await resolveRunTab(params, callCtx);
      } catch (err) {
        return { ok: false, error: `Could not get a tab for the run: ${String((err && err.message) || err)}` };
      }
      if (!tab || tab.id == null) return { ok: false, error: "Could not get a tab for the run" };
      const openedHere = !!(params.newTab && params.tabId == null);
      const closeIfOwned = async () => {
        if (openedHere && !params.keepTab && typeof ctx.closeRunTab === "function") {
          try { await ctx.closeRunTab(tab.id); } catch (_) {}
        }
      };
      // Domain limits of the caller, checked before each step (null: none).
      const guard = typeof ctx.stepGuard === "function" ? ctx.stepGuard(callCtx) : null;
      if (mode === "dry") return runDry(wf, params, tab, values, closeIfOwned, flags, guard);
      const fast = flags.perfMode !== "balanced";
      const vision = mode === "heal" && (await visionAllowed(params, flags));
      const undoTracking = flags.undoTracking !== false;
      const runId = newId("run");
      const report = {
        runId,
        workflowId: wf.id,
        workflowName: wf.name,
        trigger: params.trigger || "manual",
        ...(params.batchId ? { batchId: params.batchId } : {}),
        mode,
        status: "running",
        tabId: tab.id,
        startedAt: Date.now(),
        finishedAt: null,
        durationMs: null,
        healed: 0,
        steps: [],
        error: null,
        note: "Stopping a run does not undo steps that already ran.",
      };
      const live = newLive(report, wf, params);
      trackRun(live);
      const undoSteps = [];
      const promise = (async () => {
        let dirty = false;
        let storedForMirror = null;
        // Step i's "after" digest doubles as step i+1's "before" (nothing
        // runs in between), except after a pause, when the user may have
        // changed the page.
        let carried = null;
        // Why the run must not touch its tab any more. During a pause the user may
        // go to another page: the run goes on there.
        const stopNow = async (paused = false) => {
          const stop = ctx.checkTab ? await ctx.checkTab(tab.id, live.startedBy, { paused, ownTab: openedHere }) : null;
          return paused && stop && stop.code === "TAB_NAVIGATED" && !stop.theirs ? null : stop;
        };
        const endWith = (stop) => Object.assign(report, { status: "failed", error: stop.error, code: stop.code, stop: true });
        const orStop = async () => {
          const stop = await stopNow();
          if (stop) throw Object.assign(new Error(stop.error), { stop });
        };
        try {
          for (let i = 0; i < wf.steps.length; i++) {
            const paused = live.paused && !live.cancel;
            if (paused) {
              carried = null;
              while (live.paused && !live.cancel && !live.tabClosed) {
                await sleep(250);
                if (!(await tabAlive(tab.id))) live.tabClosed = true;
              }
            }
            if (live.cancel) {
              report.status = "cancelled";
              break;
            }
            const stop = await stopNow(paused);
            if (stop) {
              endWith(stop);
              break;
            }
            if (live.tabClosed) {
              report.status = "failed";
              report.error = `The run's tab was closed before step ${i + 1}.`;
              break;
            }
            const raw = wf.steps[i];
            const step = { ...raw, value: substitute(raw.value, values), url: substitute(raw.url, values) };
            if (raw.assert) step.assert = { ...raw.assert, value: substitute(raw.assert.value, values) };
            const started = Date.now();
            const entry = { index: i, action: step.action, target: step.action === "navigate" ? step.url : describeTarget(step.locator), ok: false };
            report.steps.push(entry);
            if (typeof params.onProgress === "function") params.onProgress(report);
            const before = params.diffs === false ? null : carried || (await unlessCancelled(live, safeDigest(tab.id)));
            carried = null;
            live.token = `${runId}:${i}`;
            live.acted = null;
            live.healedVia = null;
            live.heldBack = false;
            let res;
            let again = false;
            // Before the step counts as the session's own doing: one that is refused is not.
            const refused = guard && (await guard(tab.id, step));
            const endStep = ctx.beginStep && !refused ? ctx.beginStep(tab.id, step.action, { url: step.url }) : () => {};
            let stopped = null;
            try {
              if (refused) {
                res = { ok: false, error: refused };
              } else if (live.cancel) {
                res = { ok: false, error: "cancelled before it did anything" };
              } else if (heldBack(live, step)) {
                again = true;
              } else if (step.action === "navigate") {
                await orStop(); // never away from a page the user has just opened
                // Once begun it is done: the browser goes there whatever becomes of the run.
                await unlessCancelled(live, navigateAndWait(tab.id, step.url));
                res = { ok: true, ...(live.cancel && { note: "The page was still loading when the run was cancelled." }) };
              } else if (step.action === "wait") {
                await unlessCancelled(live, sleep(Math.min(60000, Number(step.ms) || 500)));
                res = live.cancel ? { ok: false, error: "cancelled before its time was up" } : { ok: true };
              } else if (step.action === "upload") {
                res = { ok: true, skipped: true, note: raw.note || "file upload steps are not replayed" };
              } else {
                res = await stepResult(live, actInPage(live, tab.id, _pageWfRunStep, [step, step.timeoutMs || stepTimeoutMs], orStop));
                again = heldBack(live, step, res);
                if (!res) res = { ok: false, error: "the page was left while the step ran, so there is no answer from it" };
                if (res.notFound && !again) await orStop();
                if (!again && !live.cancel && !res.ok && res.notFound && mode === "heal" && step.locator) {
                  const healed = await stepResult(live, healStep(tab.id, step, { vision, showMarks: flags.overlayVisionMarks !== false, startedBy: live.startedBy, beforeRetry: orStop }, live));
                  again = heldBack(live, step, healed || res);
                  if (healed && !healed.ok) {
                    res = healed;
                  } else if (healed) {
                    res = healed;
                    entry.healed = healed.healedVia;
                    report.healed++;
                    if (healed.after) {
                      raw.locator = { ...healed.after, healedAt: Date.now(), previous: { ...(raw.locator || {}), previous: undefined } };
                      dirty = true;
                    }
                  }
                }
                if (!again) await unlessCancelled(live, Number(step.waitMs) > 0 ? settle(tab.id, Number(step.waitMs)) : settle(tab.id, 250, { fast }));
              }
            } catch (err) {
              stopped = (err && err.stop) || null;
              res = { ok: false, error: String((err && err.message) || err) };
            } finally {
              endStep(!again); // held back: it did nothing
            }
            if (stopped) {
              entry.error = stopped.error;
              endWith(stopped);
              break;
            }
            if (again) {
              report.steps.pop();
              i--;
              continue;
            }
            entry.ok = !!(res && res.ok);
            entry.strategy = res && res.strategy;
            if (res && res.ambiguous) entry.ambiguous = true;
            if (res && res.skipped) entry.skipped = true;
            if (res && res.note && live.cancel) entry.note = res.note;
            entry.durationMs = Date.now() - started;
            const after = params.diffs === false ? null : (await unlessCancelled(live, safeDigest(tab.id), ANSWER_MS / 2)) || null;
            carried = after;
            const diff = diffDigest(before, after);
            if (diff) entry.diff = diff;
            if (entry.ok && !entry.skipped && undoTracking) {
              const ops = await undoOpsFor(step, res, before, after, diff, async () => ctx.cookieStoreOf?.(tab));
              if (ops.length) {
                undoSteps.push({ index: i, label: stepSentence(raw), ops });
                entry.undoable = ops.map((o) => o.type);
              } else if (res && res.prev && res.prev.kind === "none") {
                entry.irreversible = res.prev.reason;
              } else if (MAY_CHANGE_PAGE.has(step.action)) {
                entry.irreversible = "clicks and key presses cannot be undone automatically";
              }
            }
            if (!entry.ok) {
              entry.error = (res && res.error) || "step failed";
              if (live.cancel) {
                report.status = "cancelled";
                break;
              }
              if (step.optional) {
                if (!(res && res.unknown)) entry.skipped = true;
                continue;
              }
              if (typeof ctx.captureScreenshot === "function") {
                try { entry.screenshot = await unlessCancelled(live, ctx.captureScreenshot(tab.id)); } catch (_) {}
              }
              report.status = "failed";
              report.error = `Step ${i + 1} (${stepSentence(raw)}) failed: ${entry.error}`;
              break;
            }
          }
          const last = report.status === "running" && !live.cancel ? await stopNow() : null;
          // Closing its tab may be what the last step was for.
          if (last && last.code !== "TAB_CLOSED") endWith(last);
          if (report.status === "running") report.status = live.cancel ? "cancelled" : "passed";
        } catch (err) {
          report.status = "failed";
          report.error = String((err && err.message) || err);
        } finally {
          report.finishedAt = Date.now();
          report.durationMs = report.finishedAt - report.startedAt;
          try {
            await serialized(async () => {
              const may = mayStore({ tabId: tab.id, clientId: live.session ?? "user", data: dirty ? wf.steps : "" });
              const stored = wf.id && may ? await getWorkflow(wf.id) : null;
              if (stored) {
                stored.stats = stored.stats || { runs: 0, passes: 0, heals: 0 };
                stored.stats.runs++;
                if (report.status === "passed") stored.stats.passes++;
                stored.stats.heals += report.healed;
                stored.lastRun = { runId, status: report.status, at: report.finishedAt, durationMs: report.durationMs };
                if (dirty) {
                  stored.steps = wf.steps;
                  storedForMirror = stored;
                }
                await putWorkflow(stored);
              }
              await pushRun(report, flags, live.session);
            });
            if (undoSteps.length && undoTracking) {
              await saveUndo(runId, { tabId: tab.id, workflowName: wf.name, steps: undoSteps, ...(live.session ? { session: live.session } : {}) });
            }
          } catch (err) {
            log("[AutoDOM WF] persist run failed:", err && err.message);
          }
          if (storedForMirror) emitSaved(storedForMirror, "heal", null);
          retireRun(runId);
          // Stopped: the user took the tab, or it is still the session's and shows a
          // page something else opened, which the session is told to look at.
          if (!report.stop) await closeIfOwned();
          if (typeof params.onDone === "function") {
            try { params.onDone(report); } catch (_) {}
          }
        }
        return report;
      })();
      live.promise = promise;
      return { ok: true, runId, promise, report };
    }

    // ── tool handlers ──
    async function wfSave(params, callCtx) {
      params = params || {};
      const session = sessionOf(callCtx);
      let wf;
      if (params.workflow || params.markdown) {
        wf = parseRoutine(params.workflow || params.markdown);
      } else {
        await ready;
        wf = drafts.get(session);
        if (!wf) return { ok: false, error: "Nothing to save: record a workflow first or pass `workflow`." };
      }
      wf = JSON.parse(JSON.stringify(wf));
      if (!mayKeep(callCtx, { data: [wf, params.name, params.description] })) return notSaved(SAYS_PRIVATE);
      if (!wf.id) wf.id = newId("wf");
      if (params.name) wf.name = params.name;
      if (params.description != null) wf.description = params.description;
      if (!wf.name) wf.name = "Untitled workflow";
      if (!Array.isArray(wf.variables)) wf.variables = [];
      if (params.parameterize !== false) extractVariables(wf.steps || [], wf.variables);
      wf.createdAt = wf.createdAt || Date.now();
      wf.stats = wf.stats || { runs: 0, passes: 0, heals: 0 };
      const errors = validateWorkflow(wf);
      if (errors.length) return { ok: false, error: "Invalid workflow", details: errors };
      await putWorkflow(wf);
      if (drafts.get(session)?.id === wf.id) {
        drafts.delete(session);
        await storeDrafts();
      }
      emitSaved(wf, "save", callCtx);
      return { ok: true, saved: true, workflow: summarize(wf), full: wf };
    }

    async function wfRun(params, callCtx) {
      params = params || {};
      let wf = null;
      if (params.workflow) {
        wf = parseRoutine(params.workflow);
      } else {
        wf = await findWorkflow(params.id || params.name);
      }
      if (!wf) return { ok: false, error: `Workflow not found: ${params.id || params.name || "(none given)"}` };
      let started;
      try {
        started = await runWorkflow(wf, { ...params, trigger: params.trigger || "mcp", startedBy: sessionOf(callCtx), session: ownerOf(callCtx) }, callCtx);
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err) };
      }
      if (!started.ok) return started;
      const waitMs = params.wait === false ? 0 : Math.max(0, Math.min(Number(params.waitMs) || 25000, 120000));
      if (!waitMs) return { ok: true, runId: started.runId, status: "running", hint: "Poll run_get { runId } for progress." };
      let timer;
      const timeout = new Promise((r) => { timer = setTimeout(() => r(null), waitMs); });
      const done = await Promise.race([started.promise, timeout, whenAborted(callCtx && callCtx.signal)]);
      clearTimeout(timer);
      if (!done) {
        return {
          ok: true,
          runId: started.runId,
          status: "running",
          progress: progressOf(started.report),
          hint: `Still running after ${waitMs} ms. Poll run_get { runId: "${started.runId}" }, or run_cancel to stop it.`,
        };
      }
      return { ok: ["passed", "dry_ok", "dry_needs_heal"].includes(done.status), ...done };
    }

    function progressOf(report) {
      const total = (runs.get(report.runId) && runs.get(report.runId).wf.steps.length) || report.steps.length;
      return { done: report.steps.filter((s) => s.ok).length, total, current: report.steps.length };
    }

    function batchView(b) {
      const items = b.items.map((it) => {
        const live = it.runId ? runs.get(it.runId) : null;
        const r = live ? live.report : it.report;
        return {
          index: it.index,
          workflow: it.workflow,
          runId: it.runId || null,
          status: r ? r.status : it.status,
          durationMs: r ? r.durationMs : null,
          healed: r ? r.healed : 0,
          error: (r && r.error) || it.error || null,
        };
      });
      const count = (st) => items.filter((i) => i.status === st).length;
      const running = items.filter((i) => i.status === "running" || i.status === "queued").length;
      const failed = items.filter((i) => ["failed", "dry_broken"].includes(i.status)).length;
      return {
        batchId: b.batchId,
        status: running ? "running" : b.cancel ? "cancelled" : failed ? "failed" : "passed",
        concurrency: b.concurrency,
        total: items.length,
        passed: count("passed") + count("dry_ok") + count("dry_needs_heal"),
        failed,
        running,
        runs: items,
      };
    }

    async function runMany(params, callCtx) {
      params = params || {};
      const specs = Array.isArray(params.runs) ? params.runs : [];
      if (!specs.length) return { ok: false, error: "runs must list at least one { id, variables? } entry" };
      if (specs.length > 20) return { ok: false, error: "At most 20 runs per batch" };
      const flags = await features();
      const concurrency = Math.max(1, Math.min(5, Number(params.concurrency) || Number(flags.parallelConcurrency) || 3));
      const batch = { batchId: newId("batch"), startedAt: Date.now(), concurrency, cancel: false, items: [], startedBy: sessionOf(callCtx), session: ownerOf(callCtx) };
      specs.forEach((sp, index) =>
        batch.items.push({ index, workflow: String((sp && (sp.id || sp.name)) || "?"), status: "queued", runId: null }),
      );
      batches.set(batch.batchId, batch);
      let next = 0;
      // One item failing (workflow missing, no tab, a thrown error) marks
      // just that item failed; the batch always runs to the end.
      const runItem = async (i) => {
        const sp = specs[i] || {};
        const item = batch.items[i];
        try {
          const wf = await findWorkflow(sp.id || sp.name);
          if (!wf) { item.status = "failed"; item.error = `Workflow not found: ${item.workflow}`; return; }
          item.workflow = wf.name;
          const started = await runWorkflow(wf, {
            variables: { ...(params.variables || {}), ...(sp.variables || {}) },
            mode: sp.mode || params.mode,
            vision: params.vision,
            stepTimeoutMs: params.stepTimeoutMs,
            newTab: true,
            keepTab: params.keepTabs === true,
            trigger: "parallel",
            batchId: batch.batchId,
            startedBy: batch.startedBy,
            session: batch.session,
          }, callCtx);
          if (!started.ok) { item.status = "failed"; item.error = started.error; return; }
          item.runId = started.runId;
          item.status = "running";
          if (batch.cancel) setRunState({ runId: item.runId }, { cancel: true, paused: false }); // it came while this one was being set up
          item.report = await started.promise;
          item.status = item.report.status;
        } catch (err) {
          item.status = "failed";
          item.error = String((err && err.message) || err);
        }
      };
      const worker = async () => {
        while (!batch.cancel && next < specs.length) await runItem(next++);
      };
      batch.promise = Promise.allSettled(Array.from({ length: Math.min(concurrency, specs.length) }, worker)).then(async () => {
        batch.finishedAt = Date.now();
        // Runs that never started because the batch was cancelled.
        for (const it of batch.items) if (it.status === "queued" || it.status === "running") it.status = it.status === "queued" ? "cancelled" : "failed";
        try { await flushRuns(); } catch (_) {}
        retireBatch(batch.batchId);
      });
      const waitMs = params.wait === false ? 0 : Math.max(0, Math.min(Number(params.waitMs) || 25000, 120000));
      if (waitMs) {
        let timer;
        const timeout = new Promise((r) => { timer = setTimeout(r, waitMs); });
        await Promise.race([batch.promise, timeout, whenAborted(callCtx && callCtx.signal)]);
        clearTimeout(timer);
      }
      const view = batchView(batch);
      return {
        ok: view.status !== "failed",
        ...view,
        ...(view.status === "running"
          ? { hint: `Still running. Poll run_get { batchId: "${batch.batchId}" } or stop it with run_cancel { batchId }.` }
          : {}),
      };
    }

    async function runUndo(params, callCtx) {
      // A run that has just ended may still be saving its undo data.
      const ended = runs.get(params && params.runId);
      if (ended && ended.report.status !== "running") await ended.promise;
      const info = await getUndo(params && params.runId, callCtx);
      if (!info) {
        return { ok: false, error: "No undo data for this run. It is kept in memory for the 20 most recent runs and is lost when the browser closes." };
      }
      const codeRun = isCodeRun(params.runId);
      const tabAlive = async (id) => { try { await chrome.tabs.get(id); return true; } catch (_) { return false; } };
      const tabId = params.tabId != null ? params.tabId : info.tabId;
      if (!codeRun && !(await tabAlive(tabId))) {
        return { ok: false, error: "The tab this run used is gone, so its changes cannot be reversed from here." };
      }
      const wanted = new Set(["fields", "storage", "cookies"]);
      if (params.navigation === true) wanted.add("navigation");
      if (Array.isArray(params.include)) { wanted.clear(); params.include.forEach((x) => wanted.add(x)); }
      const only = Array.isArray(params.steps) ? new Set(params.steps.map(Number)) : null;
      const plan = info.steps.filter((st) => !only || only.has(st.index)).slice().reverse();
      const results = [];
      for (const st of plan) {
        // A script can use several tabs: each call keeps its own.
        const stTab = params.tabId != null ? params.tabId : st.tabId != null ? st.tabId : tabId;
        const alive = codeRun ? await tabAlive(stTab) : true;
        const refused = alive && ctx.checkUndoTarget ? await ctx.checkUndoTarget(stTab, callCtx, { ownedOnly: true }) : null;
        for (const op of st.ops) {
          const group = UNDO_GROUP[op.type];
          const item = { step: st.index + 1, what: st.label, type: op.type };
          if (!wanted.has(group)) { results.push({ ...item, status: "skipped", reason: `${group} not included` }); continue; }
          if (refused) { results.push({ ...item, status: "refused", reason: refused }); continue; }
          if (params.dryRun === true) { results.push({ ...item, status: "would_undo" }); continue; }
          const tabId = stTab;
          // A private store is emptied with its windows, and the next ones have the same ID.
          if (/^cookies?$/.test(op.type) && ctx.isPrivateStore?.(op.storeId ?? op.previous?.storeId) && !(await tabAlive(st.tabId ?? info.tabId))) {
            results.push({ ...item, status: "failed", reason: "the incognito tab these cookies were from is gone" });
            continue;
          }
          if (!alive && op.type !== "cookie" && op.type !== "cookies") { results.push({ ...item, status: "failed", reason: "the tab this call used is gone" }); continue; }
          try {
            if (op.type === "field") {
              // Bound ops restore only on their origin and only an unchanged
              // field; older ones (no origin) replay as before.
              const mayHave = (err) => !neverRan(err);
              const r = op.origin || op.expectedHash
                ? await execLib(tabId, _pageWfRestoreField, [op.origin || "", op.step.locator, op.expectedHash || null, { action: op.step.action, value: op.step.value }], { acted: mayHave })
                : await execLib(tabId, _pageWfRunStep, [op.step, 2000], { acted: mayHave });
              results.push({
                ...item,
                status: r && r.ok ? "undone" : r && r.conflict ? "conflict" : "failed",
                ...(r && r.ok ? {} : { reason: (r || notKnown()).error || "target not found" }),
              });
            } else if (op.type === "storage") {
              const r = await execLib(tabId, _pageWfRemoveStorage, [op.origin, op.local, op.session]);
              results.push({ ...item, status: r && r.ok ? "undone" : "failed", detail: r && r.ok ? `${r.removed} key(s) removed` : (r && r.error) });
            } else if (op.type === "cookies") {
              let removed = 0;
              for (const name of op.names) {
                try { if (await chrome.cookies.remove({ url: op.url, name, ...(op.storeId && { storeId: op.storeId }) })) removed++; } catch (_) {}
              }
              results.push({ ...item, status: removed ? "undone" : "failed", detail: `${removed}/${op.names.length} cookie(s) removed` });
            } else if (op.type === "navigation") {
              const direction = op.direction === "forward" ? "forward" : "back";
              const endStep = ctx.beginStep ? ctx.beginStep(tabId, "navigate", {}) : () => {};
              try {
                const r = await ctx.stepHistory(tabId, direction);
                if (!r.success || r.interrupted) { results.push({ ...item, status: "failed", reason: r.hint || r.error || r.note }); continue; }
                await settle(tabId, 300);
              } finally {
                endStep();
              }
              results.push({ ...item, status: "undone", detail: `${direction} from ${op.to}` });
            } else if (op.type === "cookie") {
              const p = op.previous;
              if (!p) {
                await chrome.cookies.remove({ url: op.url, name: op.name, ...(op.storeId && { storeId: op.storeId }) });
                results.push({ ...item, status: "undone", detail: `cookie ${op.name} removed` });
              } else {
                const host = String(p.domain || "").replace(/^\./, "");
                const url = `${p.secure ? "https" : "http"}://${host}${p.path || "/"}`;
                await chrome.cookies.set({
                  url, name: p.name, value: p.value, path: p.path,
                  ...(p.hostOnly ? {} : { domain: p.domain }),
                  secure: p.secure, httpOnly: p.httpOnly,
                  ...(p.sameSite && p.sameSite !== "unspecified" ? { sameSite: p.sameSite } : {}),
                  ...(p.session ? {} : { expirationDate: p.expirationDate }),
                  ...(p.storeId ? { storeId: p.storeId } : {}),
                });
                results.push({ ...item, status: "undone", detail: `cookie ${op.name} restored` });
              }
            } else if (op.type === "storage_value") {
              const r = await exec(tabId, _pageWfRestoreStorageValue, [op.origin, op.area, op.key, op.previous]);
              results.push({ ...item, status: r && r.ok ? "undone" : "failed", ...(r && r.ok ? {} : { reason: (r && r.error) || "restore failed" }) });
            } else if (op.type === "attribute") {
              const r = await exec(tabId, _pageWfRestoreAttribute, [op.origin, op.selector, op.attribute, op.previous]);
              results.push({ ...item, status: r && r.ok ? "undone" : "failed", ...(r && r.ok ? {} : { reason: (r && r.error) || "restore failed" }) });
            }
          } catch (err) {
            results.push({ ...item, status: "failed", reason: String((err && err.message) || err) });
          }
        }
      }
      const live = codeRun ? {} : (await runGet({ runId: params.runId })) || {};
      const irreversible = (live.steps || [])
        .filter((x) => x.irreversible && (!only || only.has(x.index)))
        .map((x) => ({ step: x.index + 1, what: `${x.action} ${x.target}`, why: x.irreversible }));
      const undone = results.filter((r) => r.status === "undone").length;
      const conflicts = results.filter((r) => r.status === "conflict").length;
      return {
        ok: !results.some((r) => r.status === "failed" || r.status === "conflict" || r.status === "refused"),
        dryRun: params.dryRun === true,
        ...(conflicts ? { conflicts } : {}),
        undone,
        results,
        irreversible,
        note: "Only changes AutoDOM can safely reverse (typed values, checkboxes, selects, storage keys and cookies it added, optionally navigation) are undone. Submitted forms, clicks and anything the site did server-side are not.",
      };
    }

    // A batch that already left memory is rebuilt from the run history.
    async function storedBatchView(batchId, callCtx) {
      const list = (await loadRuns()).filter((r) => r.batchId === batchId);
      if (!list.length || !(await mayRead(list[0].session, callCtx))) return null;
      list.sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
      const items = list.map((r, index) => ({ index, workflow: r.workflowName, runId: r.runId, status: r.status, report: r }));
      return { ...batchView({ batchId, concurrency: null, cancel: list.some((r) => r.status === "cancelled"), items }), fromHistory: true };
    }

    // `stop` ends the script that ran it, not one that reads about it.
    const readable = ({ stop, ...report }) => report;

    async function runGet(params, callCtx) {
      if (params && params.batchId) {
        const b = batches.get(params.batchId);
        if (b && (await mayRead(b.session, callCtx))) return { ok: true, ...batchView(b) };
        const stored = await storedBatchView(params.batchId, callCtx);
        return stored ? { ok: true, ...stored } : { ok: false, error: `Batch not found: ${params.batchId}` };
      }
      const id = params && params.runId;
      const live = runs.get(id);
      if (live && (await mayRead(live.session, callCtx))) return { ok: true, ...readable(live.report), progress: progressOf(live.report), paused: live.paused };
      const stored = (await loadRuns()).find((r) => r.runId === id);
      return stored && (await mayRead(stored.session, callCtx))
        ? { ok: true, ...readable(publicRun(stored)) }
        : { ok: false, error: `Run not found: ${id}` };
    }

    async function runList(params, callCtx) {
      const limit = Math.max(1, Math.min(200, Number(params && params.limit) || 20));
      const wfId = params && params.workflowId;
      let hidden = 0;
      const readable = async (entries) => {
        const out = [];
        for (const e of entries) {
          if (await mayRead(e.session, callCtx)) out.push(e);
          else hidden++;
        }
        return out;
      };
      const active = (await readable([...runs.values()].filter((l) => l.report.status === "running"))).map((l) => l.report.runId);
      const list = (await readable((await loadRuns()).filter((r) => !wfId || r.workflowId === wfId)))
        .slice(0, limit)
        .map((r) => ({
          runId: r.runId,
          workflowId: r.workflowId,
          workflowName: r.workflowName,
          status: r.status,
          mode: r.mode,
          batchId: r.batchId,
          trigger: r.trigger,
          startedAt: r.startedAt,
          durationMs: r.durationMs,
          healed: r.healed,
          error: r.error,
        }));
      return { ok: true, active, runs: list, ...(hidden ? { otherSessionRuns: hidden } : {}) };
    }

    // The session behind a tool call; null for the user's own surfaces. Never in a
    // report: once it has ended, other sessions read those.
    function sessionOf(callCtx) {
      return callCtx && callCtx.isolated ? callCtx.clientId : null;
    }

    // The session a run belongs to: hidden from others while it lives, and over with
    // it. A client that never began one has no such runs.
    function ownerOf(callCtx) {
      return callCtx && callCtx.session ? sessionOf(callCtx) : null;
    }

    // A session controls the runs it started. One the user or a schedule started
    // it has to name; "all running" does not reach it.
    function mayControl(startedBy, callCtx, named) {
      const session = sessionOf(callCtx);
      return !session || startedBy === session || (named && !startedBy);
    }

    // Another live session's runs name its pages: to a session they are not there.
    async function mayRead(session, callCtx) {
      const reader = sessionOf(callCtx);
      if (!reader || !session || session === reader) return true;
      const tag = await tagOf(session);
      return tag === (await tagOf(reader)) || !(await (ctx.isSessionLive ? ctx.isSessionLive(tag) : true));
    }
    function publicRun({ session, unsaved, ...report }) {
      return report;
    }

    // The session is over: nobody waits for its runs, and its tabs go. At once,
    // so that a workflow_run call still waiting for one can end.
    function endRunsOf(sessionId) {
      for (const b of batches.values()) if (b.session === sessionId) b.cancel = true;
      for (const live of runs.values()) if (live.session === sessionId) Object.assign(live, { cancel: true, paused: false });
    }
    async function dropDraftOf(sessionId) {
      await ready;
      if (drafts.delete(sessionId)) await storeDrafts();
    }

    function setRunState(params, patch, callCtx) {
      if (params && params.batchId) {
        const b = batches.get(params.batchId);
        if (!b || !mayControl(b.startedBy, callCtx, true)) return [];
        if (patch.cancel) b.cancel = true;
        const ids = b.items.map((it) => it.runId).filter(Boolean);
        return setRunState({ ...params, batchId: undefined, runIds: ids }, patch, callCtx);
      }
      const named = !!(params && (params.runIds || params.runId));
      const ids = params && params.runIds ? params.runIds : params && params.runId ? [params.runId] : [...runs.keys()];
      const hit = [];
      for (const id of ids) {
        const live = runs.get(id);
        if (!live || live.report.status !== "running" || !mayControl(live.startedBy, callCtx, named)) continue;
        if (params && params.tabId != null && live.report.tabId !== params.tabId) continue;
        Object.assign(live, patch);
        if (patch.cancel) live.onCancel();
        hit.push(id);
      }
      return hit;
    }

    const handlers = {
      workflow_record_start: recordStart,
      workflow_record_stop: recordStop,
      workflow_save: wfSave,
      workflow_list: async (_params, callCtx) => {
        await ready;
        const map = await loadAll();
        const list = Object.values(map).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).map(summarize);
        return { ok: true, count: list.length, workflows: list, recording: rec ? { ...(ownsRecording(callCtx) ? { tabId: rec.tabId } : {}), steps: rec.steps.length } : null };
      },
      workflow_get: async (params) => {
        const wf = await findWorkflow(params && (params.id || params.name));
        return wf ? { ok: true, workflow: wf } : { ok: false, error: "Workflow not found" };
      },
      workflow_delete: async (params) => {
        const map = await loadAll();
        const wf = map[params && params.id];
        if (!wf) return { ok: false, error: "Workflow not found" };
        delete map[wf.id];
        await saveAll(map);
        return { ok: true, deleted: wf.id, name: wf.name };
      },
      workflow_run: wfRun,
      workflow_export: async (params) => {
        const wf = params && params.workflow ? parseRoutine(params.workflow) : await findWorkflow(params && (params.id || params.name));
        if (!wf) return { ok: false, error: "Workflow not found" };
        const format = String((params && params.format) || "markdown").toLowerCase();
        const base = slugify(wf.name, "workflow");
        if (format === "playwright") return { ok: true, format, filename: `${base}.spec.ts`, content: toPlaywright(wf) };
        if (format === "json") return { ok: true, format, filename: `${base}.autodom.json`, content: JSON.stringify(stripRuntime(wf), null, 2) };
        if (format === "markdown" || format === "md") return { ok: true, format: "markdown", filename: `${base}.md`, content: toMarkdown(wf) };
        return { ok: false, error: `Unknown format: ${format} (use playwright, markdown or json)` };
      },
      workflow_from_recording: async (params, callCtx) => {
        if (typeof ctx.getSessionRecording !== "function") return { ok: false, error: "session recording unavailable" };
        const recording = await ctx.getSessionRecording(callCtx);
        const draft = fromSessionRecording(recording.actions || [], params || {});
        if (!draft.steps.length) return { ok: false, error: "The session recording has no replayable agent actions (navigate/click/type/select/press)." };
        await keepDraft([sessionOf(callCtx)], draft);
        if (params && params.save && !mayKeep(callCtx, { data: draft })) return notSaved(SAYS_PRIVATE);
        if (params && params.save) {
          await putWorkflow(draft);
          emitSaved(draft, "from_recording", callCtx);
        }
        return { ok: true, saved: !!(params && params.save), workflow: draft, markdown: toMarkdown(draft) };
      },
      workflow_run_many: runMany,
      run_undo: runUndo,
      run_get: runGet,
      run_list: runList,
      run_cancel: async (params, callCtx) => {
        const hit = setRunState(params, { cancel: true, paused: false }, callCtx);
        const batch = params && params.batchId ? batches.get(params.batchId) : null;
        const batchFound = !!batch && mayControl(batch.startedBy, callCtx, true);
        return { ok: hit.length > 0 || batchFound, cancelled: hit, note: "Stopping a run does not undo steps that already ran." };
      },
      run_pause: async (params, callCtx) => ({ ok: true, paused: setRunState(params, { paused: true }, callCtx) }),
      run_resume: async (params, callCtx) => ({ ok: true, resumed: setRunState(params, { paused: false }, callCtx) }),
    };

    return {
      handlers,
      hydrate,
      ready,
      onRuntimeMessage,
      mayAct,
      onTabRemoved,
      endRecordingOf,
      endRunsOf,
      dropDraftOf,
      onNavigationCommitted,
      onNavigationCompleted,
      noteAgentTool,
      appendCodeUndo,
      runWorkflow,
      findWorkflow,
      getWorkflow,
      listWorkflows: async () => Object.values(await loadAll()),
      isRecording: () => !!rec,
      activeRuns: () => [...runs.values()].filter((l) => l.report.status === "running").map((l) => l.report),
      pauseRuns: (tabId) => setRunState({ tabId }, { paused: true }),
      resumeRuns: (tabId) => setRunState({ tabId }, { paused: false }),
      activeRunId: () => currentRunId,
      recordingState: () => (rec ? { id: rec.nonce, tabId: rec.tabId, steps: rec.steps.length } : null),
      // Copy of the steps recorded so far (each carries t and url).
      recordingSteps: () => (rec ? rec.steps.map((s) => ({ ...s })) : []),
      flushRuns,
      clearRunHistory,
      undoTabs,
      clearDrafts,
      // Drop the in-memory run history (after the popup cleared storage).
      invalidateRunsCache: () => { runsCache = null; },
      // Page helpers for other SW features (compact snapshot, ref actions).
      page: { lib: _pageWfLib, candidates: _pageWfCandidates, actOnRef: _pageWfActOnRef },
    };
  }

  // ─── Agent catalog ───────────────────────────────────────────────────
  const CATALOG = [
    {
      name: "workflow_record_start",
      description: "Start teaching AutoDOM a task: records clicks, typing, selects, checkboxes, Enter/Escape and navigations on the active tab (user or agent driven) with robust multi-strategy locators. Optional url to open first.",
      parameters: { type: "object", properties: { url: { type: "string" }, tabId: { type: "integer" } } },
    },
    {
      name: "workflow_record_stop",
      description: "Stop the workflow recorder and return a draft workflow (typed values become {{variables}}, passwords become secrets). Pass save:true with a name to store it immediately.",
      parameters: { type: "object", properties: { name: { type: "string" }, description: { type: "string" }, save: { type: "boolean" } } },
    },
    {
      name: "workflow_list",
      description: "List saved workflows with their variables, step counts and last run status.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "workflow_run",
      description: "Replay a saved workflow deterministically (no LLM). In heal mode (default) a step whose element moved is matched heuristically and the healed locator is saved. Provide variables for {{placeholders}}.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "Workflow id or exact name" },
          variables: { type: "object" },
          mode: { type: "string", enum: ["heal", "strict", "dry"], description: "heal (default) self-heals moved elements, strict fails on them, dry only checks that every target can be found" },
        },
        required: ["id"],
      },
    },
  ];

  globalThis.AutoDOMWorkflow = {
    makeEngine,
    catalog: CATALOG,
    extractVariables,
    referencedVariables,
    resolveVariables,
    substitute,
    validateWorkflow,
    compactSteps,
    buildDraft,
    fromSessionRecording,
    scoreCandidate,
    pickHeuristic,
    compactLine,
    diffDigest,
    undoOpsForToolCall,
    toPlaywright,
    toMarkdown,
    parseRoutine,
    playwrightLocator,
    summarize,
    slugify,
    describeTarget,
    stepSentence,
    _page: {
      _pageWfLib,
      _pageWfStartRecording,
      _pageWfStopRecording,
      _pageWfRunStep,
      _pageWfActOnRef,
      _pageWfRunAction,
      _pageWfRunActions,
      _pageWfFillFields,
      _pageWfAdoptAx,
      _pageWfObserveArm,
      _pageWfObserveCollect,
      _pageWfObserveAct,
      _pageWfCandidates,
      _pageWfDigest,
      _pageWfResolveOnly,
      _pageWfMark,
      _pageWfClearMarks,
      _pageWfRemoveStorage,
      _pageWfRestoreStorageValue,
      _pageWfRestoreField,
      _pageWfRestoreAttribute,
      _pageWfQuiet,
    },
  };
})();
