// What may be written to a log about a tool call: which tool, on which target,
// with what outcome. Never what was typed, what a site stores, or a credential.
//
// One place for every log (audit, tool errors, run_code call records), so a new
// log cannot forget a rule. The default is to mask: a `text` or `value` is typed
// content unless the tool is known to use it as a visible label, so a tool added
// later is safe before anyone thinks about it.

const MASK = "[REDACTED]";
const MAX_STRING = 300;
const MAX_ITEMS = 20;
const MAX_DEPTH = 6;

// Field names that are secret whatever the tool.
const SECRET_KEY = /pass|pwd|secret|token|otp|cvv|cvc|ssn|card|cookie|authorization|apikey|api_key/i;

// Field names that hold content someone typed or a site keeps. Inside them only
// the structure (names of headers, variables, ...) is kept.
const CONTENT_KEYS = new Set([
  "value", "values", "body", "json", "postData", "headers", "setRequestHeaders",
  "variables", "arguments", "promptText",
]);

// Tools whose `text` is a visible label to look for, not something typed.
const LABEL_TEXT_TOOLS = new Set([
  "click", "browser_click", "double_click", "right_click", "middle_click", "force_click", "hover",
  "wait_for_text", "browser_wait_for", "deep_query", "shadow_interact", "query_elements", "extract_text",
]);
const KEY_TOOLS = new Set(["press_key", "key_down", "key_up", "browser_press_key"]);
const FORM_TOOLS = new Set(["fill_form", "iframe_interact", "shadow_interact"]);

const SECRET_PARAM =
  "access_?token|id_?token|refresh_?token|token|auth|authorization|api_?key|key|secret|client_secret|password|passwd|pwd|session|sessionid|sid|code|sig|signature|otp|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature";
const URL_PARAM_RE = new RegExp(`([?&#;](?:${SECRET_PARAM})=)[^&#;\\s"'\`<>]*`, "gi");
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@"'`<>]+@/gi;
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g;
const CARD_RE = /\b(?:\d{4}[- ]?){3}\d{4}\b/g;
// name: "value", name='value', "name": "value" and name=value.
const PAIR_RE =
  /((?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|token|authorization)["'`]?\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|[^\s"'`,;&)}\]]+)/gi;

// The words of a chat question in the script of AutoDOM's own look at the page
// (buildActivePageSnapshotScript in index.js). They hold letters, digits, _ and - only.
const QUESTION_RE = /\b(QUERY_HINTS = )\[[^\]]*\]/g;

/** Free text with credentials and the words of a chat question masked; everything else is left as it is. */
export function redactText(text) {
  return String(text)
    .replace(QUESTION_RE, `$1${MASK}`)
    .replace(URL_USERINFO_RE, `$1${MASK}@`)
    .replace(URL_PARAM_RE, `$1${MASK}`)
    .replace(BEARER_RE, `$1 ${MASK}`)
    .replace(JWT_RE, MASK)
    .replace(PAIR_RE, `$1${MASK}`)
    .replace(CARD_RE, MASK);
}

const cut = (s) => (s.length > MAX_STRING ? `${s.slice(0, MAX_STRING)}…` : s);

// Mask every string and number under `value`, keeping its shape. Each masked
// string goes to `found`, so it can be removed from the error text too.
function maskAll(value, found, depth = 0) {
  if (typeof value === "string") {
    if (value) found.add(value);
    return MASK;
  }
  if (typeof value === "number" || typeof value === "bigint") {
    found.add(String(value));
    return MASK;
  }
  if (!value || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return "[…]";
  if (Array.isArray(value)) return value.slice(0, MAX_ITEMS).map((v) => maskAll(v, found, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskAll(v, found, depth + 1)]));
}

function isTypedText(tool, params) {
  if (tool === "iframe_interact") return params.action === "type" || params.action === "fill_form" || !params.action;
  return !LABEL_TEXT_TOOLS.has(tool);
}

function walk(value, tool, found, depth) {
  if (typeof value === "string") return cut(redactText(value));
  if (!value || typeof value !== "object") return value;
  if (depth > MAX_DEPTH) return "[…]";
  if (Array.isArray(value)) return value.slice(0, MAX_ITEMS).map((v) => walk(v, tool, found, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEY.test(k)) out[k] = maskOne(v, found);
    else if (CONTENT_KEYS.has(k)) out[k] = maskAll(v, found);
    else if (k === "text" && typeof v === "string" && isTypedText(tool, value)) out[k] = maskAll(v, found);
    else if (k === "key" && KEY_TOOLS.has(tool)) out[k] = typeof v === "string" && [...v].length === 1 ? "[key]" : walk(v, tool, found, depth + 1);
    else if (k === "fields" && FORM_TOOLS.has(tool) && v && !Array.isArray(v)) out[k] = maskAll(v, found);
    else if (k === "workflow" && typeof v === "string") out[k] = maskAll(v, found);
    else if (k === "actions" && Array.isArray(v)) out[k] = v.slice(0, MAX_ITEMS).map((step) => walkStep(step, found, depth + 1));
    else out[k] = walk(v, tool, found, depth + 1);
  }
  return out;
}

// A secret by name: masked whatever its type.
function maskOne(v, found) {
  const masked = maskAll(v, found);
  return masked && typeof masked === "object" ? masked : MASK;
}

// One step of batch_actions: its own tool decides what its fields mean.
function walkStep(step, found, depth) {
  if (!step || typeof step !== "object" || Array.isArray(step)) return maskAll(step, found);
  const tool = String(step.tool || step.name || "");
  return walk(step, tool, found, depth);
}

/**
 * A tool call as it may be logged.
 * @param {string} tool
 * @param {any} params
 * @param {string} [error]  the call's error text; values masked in params are removed from it
 * @returns {{ params: any, error?: string }}
 */
export function redactToolCall(tool, params, error) {
  const found = new Set();
  let safe;
  if (params && typeof params === "object") safe = walk(params, String(tool || ""), found, 0);
  else safe = params === undefined || params === null ? params : maskOne(params, found);
  if (error === undefined || error === null) return { params: safe };
  let text = String(error);
  // Longest first, so one value inside another does not leave a remainder.
  for (const v of [...found].filter((s) => s.length >= 3).sort((a, b) => b.length - a.length)) {
    text = text.split(v).join(MASK);
    const escaped = JSON.stringify(v).slice(1, -1);
    if (escaped !== v) text = text.split(escaped).join(MASK);
  }
  return { params: safe, error: redactText(text) };
}

/**
 * Data that is not a tool call (a script's input): only fields with a secret
 * name are masked.
 */
export function redactParams(value, depth = 0) {
  if (depth > 4) return "[…]";
  if (Array.isArray(value)) return value.slice(0, MAX_ITEMS).map((v) => redactParams(v, depth + 1));
  if (!value || typeof value !== "object") return typeof value === "string" ? cut(value) : value;
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY.test(k) ? MASK : redactParams(v, depth + 1);
  return out;
}

/**
 * An error for a log: its kind, without its message. Messages quote what was being read: a chat, a
 * page, a reply, a key. stack: also where in our code it was. Errors of the system about our own ports
 * and files may be logged as they are.
 */
export function errorForLog(err, { stack = false } = {}) {
  const word = (value) => (typeof value === "string" && /^[\w.-]{1,60}$/.test(value) ? value : null);
  const kind = [
    word(err?.name) ?? "error",
    word(err?.code) ?? word(err?.cause?.code),
    Number.isInteger(err?.status) ? `HTTP ${err.status}` : null,
  ].filter(Boolean).join(", ");
  if (!stack || typeof err?.stack !== "string") return kind;
  // The message comes first and can have any number of lines.
  const message = String(err.message ?? "");
  const end = message ? err.stack.indexOf(message) : 0;
  const frames = end < 0 ? [] : err.stack.slice(end + message.length).split("\n").filter((line) => /^\s+at /.test(line));
  return [kind, ...frames].join("\n");
}
