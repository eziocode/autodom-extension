/**
 * AutoDOM: what a page's password fields hold stays out of tool results.
 *
 * Page functions cannot share code, and some fifteen places return a field's value. So
 * every result makes one pass here instead: collectSecrets() reads the secret fields
 * of the page, in the page, and hideValues() replaces those values in the result.
 *
 * A value is hidden where a field's value can stand: a string that is equal to it, and a
 * value="..." attribute in HTML or in a text snapshot. Text of the page is never
 * searched for it, so a password that is a common word leaves that text alone.
 *
 * Exposed as globalThis.AutoDOMSecretFields via importScripts() in the SW.
 */
(function () {
  // Runs in the page (each frame). Self-contained: it is sent there as source.
  function collectSecrets() {
    const NOT_TYPED = /^(hidden|submit|button|reset|image|checkbox|radio|file|range|color)$/;
    const AUTOCOMPLETE = /(^|\s)(current-password|new-password|one-time-code|cc-number|cc-csc)(\s|$)/i;
    const NAME = /(^|[^a-z])(password|passwd|passcode|passphrase|pwd|pin|otp|cvv2?|cvc2?|csc|ssn|card ?number|security ?code)([^a-z]|$)/i;
    const words = (s) => String(s || "").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_.[\]]+/g, " ");
    const out = [];
    const search = (root) => {
      for (const el of root.querySelectorAll("input")) {
        const type = String(el.type || "").toLowerCase();
        if (!el.value || NOT_TYPED.test(type)) continue;
        if (type === "password" || AUTOCOMPLETE.test(el.autocomplete || "") || NAME.test(words(el.name)) || NAME.test(words(el.id))) out.push(el.value);
      }
      for (const el of root.querySelectorAll("*")) if (el.shadowRoot) search(el.shadowRoot);
    };
    search(document);
    return out;
  }

  // Keys that hold the page's text, or AutoDOM's own words: never a field's value.
  const PLAIN = new Set(
    `title url href src text label name id type tag role selector className class placeholder ariaLabel accessibleName heading
    description message error hint note code action kind method state status tool via reason domain origin from to
    snapshot html tree markdown screenshot dataUrl data base64 image trace mimeType contentType file path ref uid documentId container key`.split(/\s+/),
  );
  const ATTRIBUTE = /(\bvalue\s*=\s*)("(?:[^"\\]|\\.)*"|"[^"]*"|'[^']*'|[^\s"'<>]+)/gi;
  const CUT = 40; // tools cut long values; a shorter prefix says too little to match on

  const hidden = (secret) => `[hidden, ${secret.length} characters]`;
  const entities = (s) =>
    s.replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, "\u00a0").replace(/&amp;/g, "&");

  /** The secret this string is, whole or cut short by a tool; else undefined. */
  function match(text, secrets) {
    return secrets.find((s) => s === text || (text.length >= CUT && s.length > text.length && s.startsWith(text)));
  }

  function inAttributes(text, secrets) {
    return text.replace(ATTRIBUTE, (all, before, quoted) => {
      const bare = /^["']/.test(quoted) ? quoted.slice(1, -1) : quoted;
      let parsed = null;
      if (quoted[0] === '"') {
        try {
          parsed = JSON.parse(quoted); // a text snapshot quotes as JSON
        } catch (_) {}
      }
      const secret = match(bare, secrets) ?? match(entities(bare), secrets) ?? (parsed === null ? undefined : match(parsed, secrets));
      return secret === undefined ? all : `${before}"${hidden(secret)}"`;
    });
  }

  // Rebuilds only what changes; anything else is returned as it is.
  function walk(value, key, change) {
    if (typeof value === "string") return change(value, key);
    if (!value || typeof value !== "object") return value;
    let copy = null;
    for (const [k, v] of Object.entries(value)) {
      const next = walk(v, Array.isArray(value) ? key : k, change);
      if (next === v) continue;
      copy ??= Array.isArray(value) ? [...value] : { ...value };
      copy[k] = next;
    }
    return copy ?? value;
  }

  function hideValues(result, secrets) {
    const real = secrets.filter(Boolean);
    if (!real.length) return result;
    return walk(result, null, (text, key) => {
      const secret = PLAIN.has(key) ? undefined : match(text, real);
      return secret !== undefined ? hidden(secret) : inAttributes(text, real);
    });
  }

  /** False when no string in the result can be a field's value. */
  function mayHoldValue(result) {
    let may = false;
    walk(result, null, (text, key) => {
      may ||= text !== "" && (!PLAIN.has(key) || (/\bvalue\s*=/i.test(text) && !text.startsWith("data:")));
      return text;
    });
    return may;
  }

  /** For a page that could not be asked: no field value leaves unchecked. */
  function hideUnchecked(result) {
    const why = "[hidden: the page did not answer]";
    return walk(result, null, (text, key) =>
      text && (key === "value" || key === "selectedValue") ? why : text.replace(ATTRIBUTE, (_all, before) => `${before}"${why}"`),
    );
  }

  globalThis.AutoDOMSecretFields = { collectSecrets, hideValues, hideUnchecked, mayHoldValue };
})();
