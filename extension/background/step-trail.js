/**
 * AutoDOM — step trail (extension side, pure).
 *
 * After every action of an AI session the service worker captures a small
 * screenshot and ships it to the server as a STEP_FRAME; the server keeps it
 * in a temp folder until the session ends. This module is the part that does
 * not touch chrome.*: which calls are captured, what a frame says about the
 * step (without ever recording what was typed), per-session step numbers, and
 * the bounded send queue. The service worker owns capture and transport.
 *
 * Privacy rules this module enforces, tested in tests/step-trail-ext.test.mjs:
 *   - a step's label comes from selectors, refs, coordinates, key NAMES and
 *     URLs, never from `text`, `value`, field contents or script source;
 *   - URLs lose their query string and fragment.
 */
(function (root) {
  "use strict";

  // Actions that change the page and are not already in OBSERVED_TOOLS.
  const EXTRA_TOOLS = new Set(["navigate", "scroll", "upload_file", "open_new_tab", "evaluate_script", "execute_code"]);
  // Never captured, whatever else is true: they would capture themselves, or
  // they end the session the frames belong to.
  const NEVER = new Set(["take_screenshot", "take_snapshot", "step_trail", "finish_session", "__finish_session"]);

  /**
   * Is this tool call worth a frame? Only calls from an MCP client (they have
   * a session to belong to), only actions, and only when the flag is on.
   */
  function shouldCapture(tool, ctx, flags, observed) {
    if (!flags || flags.stepCapture === "off" || !flags.stepCapture) return false;
    if (NEVER.has(tool)) return false;
    if (!ctx || ctx.origin !== "bridge" || !ctx.clientId) return false;
    // "<client>:chat" is the chat panel acting on the user's own tab and
    // "<client>:script:N" an unattended scheduled script. step_trail reads
    // only the agent's own session, so nobody could read these frames.
    if (String(ctx.clientId).includes(":")) return false;
    return !!observed || EXTRA_TOOLS.has(tool);
  }

  // Query strings and fragments carry tokens, search terms and ids. For a URL
  // that is not an address (data:, javascript:, blob:, mailto:, ...) the whole
  // body is content, so only the scheme is kept. Never longer than MAX_URL.
  const MAX_URL = 300;
  const ADDRESS_SCHEMES = new Set(["http:", "https:", "ws:", "wss:", "ftp:", "file:", "chrome:", "chrome-extension:", "edge:", "about:"]);
  function sanitizeUrl(raw) {
    const s = String(raw == null ? "" : raw);
    try {
      const u = new URL(s);
      if (!ADDRESS_SCHEMES.has(u.protocol)) return u.protocol + "…";
      if (u.protocol === "about:") return "about:" + u.pathname.slice(0, 40);
      const head = u.protocol === "file:" ? "file://" : u.origin !== "null" ? u.origin : u.protocol + "//" + u.host;
      return (head + u.pathname).slice(0, MAX_URL);
    } catch (_) {
      const scheme = /^([a-z][a-z0-9+.-]*:)/i.exec(s.trim());
      if (scheme && !ADDRESS_SCHEMES.has(scheme[1].toLowerCase())) return scheme[1].toLowerCase() + "…";
      return s.split(/[?#]/)[0].slice(0, MAX_URL);
    }
  }

  const str = (v) => (typeof v === "string" && v.trim() ? v : null);
  const ellipsize = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

  function pointOf(x, y) {
    return Number.isFinite(Number(x)) && Number.isFinite(Number(y)) && x != null && y != null ? `(${Math.round(Number(x))},${Math.round(Number(y))})` : null;
  }

  /**
   * A short label for the step: where it acted, never what was typed.
   * `text`, `value` and field contents are deliberately not read.
   */
  function summarizeTarget(tool, params) {
    const p = params && typeof params === "object" ? params : {};
    const at = () =>
      str(p.ref) ||
      str(p.selector) ||
      (p.index != null && Number.isFinite(Number(p.index)) ? `#${Number(p.index)}` : null) ||
      pointOf(p.x, p.y) ||
      null;
    let out;
    switch (tool) {
      case "navigate":
        out = str(p.url) ? sanitizeUrl(p.url) : str(p.action) || "navigate";
        break;
      case "open_new_tab":
        out = str(p.url) ? sanitizeUrl(p.url) : "new tab";
        break;
      case "press_key": {
        // A single character may be part of a password typed key by key.
        const k = str(p.key);
        out = k && k.length > 1 ? k : "key";
        break;
      }
      case "fill_form":
        out = Array.isArray(p.fields) ? `${p.fields.length} field${p.fields.length === 1 ? "" : "s"}` : "form";
        break;
      case "evaluate_script":
      case "execute_async_script":
      case "execute_code":
        out = "script";
        break;
      case "drag_and_drop": {
        const from = str(p.sourceRef) || str(p.sourceSelector) || pointOf(p.sourceX, p.sourceY) || "?";
        const to = p.deltaX != null || p.deltaY != null ? `Δ(${Number(p.deltaX) || 0},${Number(p.deltaY) || 0})` : str(p.targetRef) || str(p.targetSelector) || pointOf(p.targetX, p.targetY) || "?";
        out = `${from} → ${to}`;
        break;
      }
      case "scroll":
        out = [str(p.direction) || "scroll", str(p.selector)].filter(Boolean).join(" ");
        break;
      case "upload_file":
        out = at() || "file input";
        break;
      default:
        out = at() || (str(p.text) ? "text" : "");
    }
    return ellipsize(String(out || ""), 200);
  }

  // The step failed if the tool said so, if one of a batch or a field of a form did, or if nobody
  // knows whether a step back or forward worked (_whyNotOk in service-worker.js).
  function resultOk(result) {
    if (!result || typeof result !== "object") return true;
    const unknown = /^(back|forward)$/.test(result.action) && result.loaded === false && !result.success;
    const failedBatch = result.ok === false && !!result.executed && Array.isArray(result.results);
    const failedField = result.success === true && Array.isArray(result.results) && result.results.some((r) => r?.selector !== undefined && r.error);
    return !(result.error || result.success === false || failedBatch || failedField || unknown);
  }

  /** The STEP_FRAME the server stores. `snap` is { data (base64 jpeg), w, h }. */
  function buildFrame({ clientId, n, tool, params, result, tab, snap, max, now = Date.now }) {
    return {
      type: "STEP_FRAME",
      incognito: false, // there are none of incognito tabs
      clientId,
      n,
      tool,
      target: summarizeTarget(tool, params),
      ok: resultOk(result),
      ts: now(),
      tabId: Number.isInteger(tab?.id) ? tab.id : null,
      url: sanitizeUrl(tab?.url),
      title: String(tab?.title || "").slice(0, 120),
      w: snap.w,
      h: snap.h,
      mime: "image/jpeg",
      data: snap.data,
      max,
    };
  }

  /** Bounded FIFO: when full, the oldest frame is dropped, never the newest. */
  function createQueue(cap = 8) {
    const items = [];
    return {
      push(frame) {
        items.push(frame);
        let dropped = 0;
        while (items.length > cap) {
          items.shift();
          dropped++;
        }
        return dropped;
      },
      shift: () => items.shift(),
      clear: () => (items.length = 0),
      dropClient(clientId) {
        let n = 0;
        for (let i = items.length - 1; i >= 0; i--) {
          if (items[i].clientId === clientId) {
            items.splice(i, 1);
            n++;
          }
        }
        return n;
      },
      get length() {
        return items.length;
      },
    };
  }

  /**
   * Per-session step numbers. They survive a service-worker restart through
   * `snapshot()` / `seed()` (the worker keeps them in storage.session), so a
   * restarted worker does not number from 1 again and overwrite frames.
   */
  function createSeq() {
    const seqs = new Map();
    return {
      next(clientId) {
        const n = (seqs.get(clientId) || 0) + 1;
        seqs.set(clientId, n);
        return n;
      },
      peek: (clientId) => seqs.get(clientId) || 0,
      seed(obj) {
        if (!obj || typeof obj !== "object") return;
        for (const [id, n] of Object.entries(obj)) {
          if (Number.isInteger(n) && n > (seqs.get(id) || 0)) seqs.set(id, n);
        }
      },
      snapshot: () => Object.fromEntries(seqs),
      drop: (clientId) => seqs.delete(clientId),
      clients: () => [...seqs.keys()],
      clear: () => seqs.clear(),
    };
  }

  root.AutoDOMStepTrail = {
    EXTRA_TOOLS,
    NEVER,
    shouldCapture,
    sanitizeUrl,
    summarizeTarget,
    resultOk,
    buildFrame,
    createQueue,
    createSeq,
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
