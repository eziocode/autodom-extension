// Lenient tool arguments, applied before a call is validated.
//
// Agents do not all fill a tool's arguments in the same way. A call that is
// plain wrong is rejected with a message. A call that is only a little
// off should still run, because every rejected call is a turn the agent spends
// and, for a weaker or custom model, often one it never recovers from:
//
//   - null for a parameter it is leaving out (strict function-calling modes
//     force every field to be present), "" for the same
//   - "80" for 80, "true" for true, a JSON string for an array or object,
//     one value where an array is expected, 80 where a string is expected
//   - "Down" for "down"
//   - near-miss names: source_selector for sourceSelector, element for selector
//   - another tool's names: from/to, source/target, startX/endY, dx/dy,
//     {direction:"up", distance:80} for a drag
//
// Nothing here guesses at what was meant: every rewrite is one the schema
// makes unambiguous, or a name that is not otherwise declared. A parameter
// nothing recognises is dropped, as before, but now it is said so in a note the
// caller appends to the result (with a "did you mean"), instead of the drop
// being silent. The strict tool schemas that tools/list shows are unchanged.

const DROP = Symbol("drop");

const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const normKey = (k) => String(k).toLowerCase().replace(/[\s_-]+/g, "");
const NUMERIC = /^\s*[+-]?(?:\d+\.?\d*|\.\d+)\s*(?:px)?\s*$/i; // "80", "-12.5", "80px"

// ── schema → spec ───────────────────────────────────────────────────────

/** Every JSON type a (sub)schema accepts: from type, enum, const and any/oneOf. */
export function typesOf(schema, depth = 0) {
  const out = new Set();
  if (!schema || typeof schema !== "object" || depth > 6) return out;
  const add = (t) => {
    if (Array.isArray(t)) t.forEach(add);
    else if (typeof t === "string") out.add(t);
  };
  add(schema.type);
  for (const key of ["anyOf", "oneOf"]) {
    if (Array.isArray(schema[key])) for (const s of schema[key]) typesOf(s, depth + 1).forEach((t) => out.add(t));
  }
  if (Array.isArray(schema.enum)) {
    for (const v of schema.enum) out.add(v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
  }
  if ("const" in schema) out.add(schema.const === null ? "null" : typeof schema.const);
  return out;
}

function enumValues(schema, depth = 0) {
  if (!schema || typeof schema !== "object" || depth > 4) return [];
  const found = [];
  if (Array.isArray(schema.enum)) found.push(...schema.enum);
  for (const key of ["anyOf", "oneOf"]) {
    if (Array.isArray(schema[key])) for (const s of schema[key]) found.push(...enumValues(s, depth + 1));
  }
  return found;
}

function itemSchema(schema, depth = 0) {
  if (!schema || typeof schema !== "object" || depth > 4) return null;
  if (schema.items && typeof schema.items === "object") return schema.items;
  for (const key of ["anyOf", "oneOf"]) {
    if (Array.isArray(schema[key])) for (const s of schema[key]) {
      const found = itemSchema(s, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function propertiesOf(schema, depth = 0) {
  if (!schema || typeof schema !== "object" || depth > 4) return null;
  if (isPlain(schema.properties)) return schema.properties;
  for (const key of ["anyOf", "oneOf"]) {
    if (Array.isArray(schema[key])) for (const s of schema[key]) {
      const found = propertiesOf(s, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

/**
 * What the normalizer needs to know about a tool, from the JSON schema
 * tools/list shows for it.
 */
export function buildArgSpec(jsonSchema) {
  const props = isPlain(jsonSchema?.properties) ? jsonSchema.properties : {};
  const names = Object.keys(props);
  const norm = new Map();
  for (const name of names) if (!norm.has(normKey(name))) norm.set(normKey(name), name);
  const ap = jsonSchema?.additionalProperties;
  return {
    schema: jsonSchema || { type: "object", properties: {} },
    props,
    names,
    norm,
    required: new Set(Array.isArray(jsonSchema?.required) ? jsonSchema.required : []),
    open: ap === true || isPlain(ap), // a record or passthrough object keeps unknown keys
  };
}

// ── value coercion ──────────────────────────────────────────────────────

function fits(value, types) {
  if (typeof value === "string") return types.has("string");
  if (typeof value === "boolean") return types.has("boolean");
  if (typeof value === "number") return types.has("number") || (types.has("integer") && Number.isInteger(value));
  if (Array.isArray(value)) return types.has("array");
  return isPlain(value) && types.has("object");
}

function parseJson(text, open) {
  const t = text.trim();
  if (!t.startsWith(open)) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

/** One value against its schema. Returns the value to use, or DROP to leave the key out. */
function coerceValue(value, schema, depth = 0) {
  if (depth > 4) return value;
  const types = typesOf(schema);
  if (value === null) return types.size === 0 || types.has("null") ? value : DROP;
  if (types.size === 0) return value; // any / unknown: leave it

  if (fits(value, types)) {
    if (typeof value === "string") {
      const allowed = enumValues(schema).filter((v) => typeof v === "string");
      if (allowed.length && !allowed.includes(value)) {
        const t = value.trim();
        const hit = allowed.find((a) => a === t) ?? allowed.find((a) => a.toLowerCase() === t.toLowerCase());
        if (hit !== undefined) return hit;
      }
      return value;
    }
    if (Array.isArray(value)) {
      const items = itemSchema(schema);
      return items ? value.map((v) => { const c = coerceValue(v, items, depth + 1); return c === DROP ? v : c; }) : value;
    }
    if (isPlain(value)) {
      const props = propertiesOf(schema);
      if (!props) return value;
      const out = { ...value };
      for (const [k, v] of Object.entries(value)) {
        if (!(k in props)) continue;
        const c = coerceValue(v, props[k], depth + 1);
        if (c === DROP) delete out[k];
        else out[k] = c;
      }
      return out;
    }
    return value;
  }

  if (typeof value === "string") {
    if (value.trim() === "") return DROP; // an empty string says nothing about a number, flag, list or object
    if ((types.has("number") || types.has("integer")) && NUMERIC.test(value)) {
      const n = Number(value.replace(/px\s*$/i, ""));
      if (types.has("number") || Number.isInteger(n)) return n;
    }
    if (types.has("boolean") && /^\s*(true|false)\s*$/i.test(value)) return value.trim().toLowerCase() === "true";
    if (types.has("array")) {
      const parsed = parseJson(value, "[");
      if (Array.isArray(parsed)) return coerceValue(parsed, schema, depth + 1);
      const items = itemSchema(schema);
      const itemTypes = typesOf(items);
      if (items && itemTypes.has("string") && !itemTypes.has("object")) {
        // "shift,alt" or "shift alt" for a list of words; one word is a list of one
        const parts = value.split(/[,\s]+/).filter(Boolean);
        return coerceValue(parts, schema, depth + 1);
      }
    }
    if (types.has("object")) {
      const parsed = parseJson(value, "{");
      if (isPlain(parsed)) return coerceValue(parsed, schema, depth + 1);
    }
    return value;
  }
  if (typeof value === "number") {
    if (types.has("string")) return String(value);
    if (types.has("boolean") && (value === 0 || value === 1)) return value === 1;
  } else if (typeof value === "boolean") {
    if (types.has("string")) return String(value);
  }
  if (types.has("array") && !Array.isArray(value)) {
    // One value where a list is expected: a list of one.
    const items = itemSchema(schema);
    if (!items || fits(value, typesOf(items)) || typeof value === "string" || isPlain(value)) {
      return coerceValue([value], schema, depth + 1);
    }
  }
  return value;
}

// ── near-miss names ─────────────────────────────────────────────────────

function editDistance(a, b) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 3) return 4;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let last = i - 1;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, last + (a[i - 1] === b[j - 1] ? 0 : 1));
      last = tmp;
    }
  }
  return prev[b.length];
}

/** The declared parameter an unknown name was most likely meant to be, or null. */
export function suggestParam(key, names) {
  const k = normKey(key);
  if (k.length < 3) return null;
  let best = null;
  let bestScore = Infinity;
  for (const name of names) {
    const n = normKey(name);
    let score = editDistance(k, n);
    if (n.length >= 4 && (n.startsWith(k) || k.startsWith(n))) score = Math.min(score, 1);
    if (score < bestScore) {
      best = name;
      bestScore = score;
    }
  }
  return bestScore <= Math.max(1, Math.floor(k.length / 4)) ? best : null;
}

// ── other tools' names ──────────────────────────────────────────────────

const SELECTOR_ALIASES = ["element", "elementSelector", "css", "cssSelector", "locator", "query"];

// Used for any tool that declares the key on the left and not the aliases.
const GLOBAL_ALIASES = {
  selector: SELECTOR_ALIASES,
  timeout: ["timeoutMs", "timeout_ms"],
  session: ["sessionId", "session_id"],
};

const REF_RE = /^@?e\d+$/i;
const asRef = (v) => (/^@/.test(v) ? v : `@${v}`);

function pointOf(v) {
  if (isPlain(v) && isNum(Number(v.x)) && isNum(Number(v.y)) && v.x !== "" && v.y !== "") return { x: Number(v.x), y: Number(v.y) };
  if (Array.isArray(v) && v.length === 2 && v.every((n) => isNum(Number(n)) && n !== "")) return { x: Number(v[0]), y: Number(v[1]) };
  if (typeof v === "string") {
    const m = /^\s*\(?\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*\)?\s*$/.exec(v);
    if (m) return { x: Number(m[1]), y: Number(m[2]) };
  }
  return null;
}

function take(m, keys) {
  for (const key of keys) {
    if (key in m && m[key] !== null && m[key] !== "") {
      const v = m[key];
      delete m[key];
      return { key, value: v };
    }
  }
  return null;
}

/** Set an element-or-point end of a gesture from a string, a ref, an {x,y} or {selector}. */
function setEnd(m, prefix, v, notes, from) {
  let to = null;
  const put = (key, val) => {
    if (m[key] != null && m[key] !== "") return; // what the caller declared wins
    m[key] = val;
    to ??= key;
  };
  const p = pointOf(v);
  if (p) {
    put(`${prefix}X`, p.x);
    put(`${prefix}Y`, p.y);
  } else if (typeof v === "string" && v.trim()) {
    const t = v.trim();
    if (REF_RE.test(t)) put(`${prefix}Ref`, asRef(t));
    else put(`${prefix}Selector`, t);
  } else if (isPlain(v)) {
    if (typeof v.ref === "string") put(`${prefix}Ref`, asRef(v.ref));
    if (typeof v.selector === "string") put(`${prefix}Selector`, v.selector);
  }
  if (to) notes.push(`${from} → ${to}`);
}

function dragHook(m, notes) {
  // from/to: `from` is also the coordinate-space flag, so only a value that is
  // not one of its two words names the start.
  if (typeof m.from === "string" && !/^(viewport|screenshot)$/i.test(m.from.trim())) {
    const v = m.from;
    delete m.from;
    setEnd(m, "source", v, notes, "from");
  } else if (isPlain(m.from) || Array.isArray(m.from)) {
    const v = m.from;
    delete m.from;
    setEnd(m, "source", v, notes, "from");
  }
  for (const [keys, prefix] of [
    [["source", "src", "start", "startElement", "sourceElement", "dragElement", "draggable", "dragSelector", "fromSelector", "startSelector", "fromElement", "element", "elementSelector"], "source"],
    [["target", "targetElement", "dest", "destination", "destinationSelector", "end", "endElement", "dropTarget", "dropSelector", "dropZone", "to", "toSelector", "endSelector", "toElement"], "target"],
  ]) {
    const hit = take(m, keys);
    if (hit) setEnd(m, prefix, hit.value, notes, hit.key);
  }
  for (const [keys, to] of [
    [["startRef", "fromRef", "sourceElementRef"], "sourceRef"],
    [["endRef", "toRef", "dropRef", "targetElementRef"], "targetRef"],
    [["startX", "fromX", "x1", "sourceLeft"], "sourceX"],
    [["startY", "fromY", "y1", "sourceTop"], "sourceY"],
    [["endX", "toX", "x2", "targetLeft"], "targetX"],
    [["endY", "toY", "y2", "targetTop"], "targetY"],
    [["dx", "distanceX", "moveX", "byX"], "deltaX"],
    [["dy", "distanceY", "moveY", "byY"], "deltaY"],
  ]) {
    const hit = take(m, keys);
    if (hit) {
      m[to] ??= hit.value;
      notes.push(`${hit.key} → ${to}`);
    }
  }
  if (typeof m.mode === "string") {
    const word = { real: "mouse", trusted: "mouse", cdp: "mouse", native: "mouse", pointer: "mouse", synthetic: "html5", html: "html5", dnd: "html5", default: "auto" }[m.mode.trim().toLowerCase()];
    if (word) {
      notes.push(`mode:${m.mode} → ${word}`);
      m.mode = word;
    }
  }
  // "drag it up 80px": a direction and a distance
  const dir = typeof m.direction === "string" ? m.direction.trim().toLowerCase() : null;
  const dist = take(m, ["distance", "amount", "pixels", "px", "length", "by"]);
  if (dir && dist && ["up", "down", "left", "right"].includes(dir) && m.deltaX == null && m.deltaY == null && m.targetSelector == null && m.targetRef == null && m.targetX == null) {
    const n = Number(String(dist.value).replace(/px$/i, ""));
    if (isNum(n)) {
      const n2 = Math.abs(n);
      if (dir === "up") m.deltaY = -n2;
      else if (dir === "down") m.deltaY = n2;
      else if (dir === "left") m.deltaX = -n2;
      else m.deltaX = n2;
      delete m.direction;
      notes.push(`direction:${dir} + ${dist.key} → ${dir === "up" || dir === "down" ? "deltaY" : "deltaX"}`);
    }
  }
}

function elementHook(m, notes) {
  // hover / get_bounding_box: an element named by a string, or a position
  const hit = take(m, ["element", "target", "el", "elementSelector"]);
  if (hit && typeof hit.value === "string" && hit.value.trim()) {
    const t = hit.value.trim();
    if (REF_RE.test(t)) m.ref ??= asRef(t);
    else m.selector ??= t;
    notes.push(`${hit.key} → ${REF_RE.test(t) ? "ref" : "selector"}`);
  }
  const at = take(m, ["position", "point", "at", "coordinates", "coords", "location"]);
  const p = at && pointOf(at.value);
  if (p) {
    m.x ??= p.x;
    m.y ??= p.y;
    notes.push(`${at.key} → x/y`);
  }
}

function clickAtHook(m, notes) {
  const at = take(m, ["position", "point", "at", "coordinates", "coords", "location"]);
  const p = at && pointOf(at.value);
  if (p) {
    m.x ??= p.x;
    m.y ??= p.y;
    notes.push(`${at.key} → x/y`);
  }
  for (const [keys, to] of [[["clientX", "pageX", "left"], "x"], [["clientY", "pageY", "top"], "y"], [["doubleClick", "dblclick", "isDouble"], "double"]]) {
    const hit = take(m, keys);
    if (hit) {
      m[to] ??= hit.value;
      notes.push(`${hit.key} → ${to}`);
    }
  }
}

const STEP_ACTIONS = { show: "get", view: "get", read: "get", fetch: "get", image: "get", images: "get", frame: "get", frames: "get", screenshot: "get", delete: "clear", reset: "clear", remove: "clear", history: "list", all: "list", steps: "list" };

function stepTrailHook(m, notes) {
  if (typeof m.action === "string") {
    const key = m.action.trim().toLowerCase();
    if (STEP_ACTIONS[key]) {
      notes.push(`action:${m.action} → ${STEP_ACTIONS[key]}`);
      m.action = STEP_ACTIONS[key];
    }
  }
  for (const [keys, to] of [[["step", "number", "index", "id"], "n"], [["count", "limit", "latest", "newest"], "last"]]) {
    const hit = take(m, keys);
    if (hit) {
      m[to] ??= hit.value;
      notes.push(`${hit.key} → ${to}`);
    }
  }
}

const TOOL_HOOKS = {
  drag_and_drop: dragHook,
  hover: elementHook,
  get_bounding_box: elementHook,
  get_dom_details: elementHook,
  click_at_coordinates: clickAtHook,
  step_trail: stepTrailHook,
};

// ── the entry point ─────────────────────────────────────────────────────

/**
 * @param {string} tool  the tool's name
 * @param {unknown} args the arguments as the client sent them
 * @param {ReturnType<typeof buildArgSpec>} spec
 * @returns {{ args: unknown, notes: string[] }} `notes` says what was renamed
 *   and what was dropped as unknown; plain value coercion is not worth a note
 */
export function normalizeToolArgs(tool, args, spec) {
  const notes = [];
  let input = args;
  if (typeof input === "string") {
    const parsed = parseJson(input, "{");
    if (isPlain(parsed)) input = parsed;
  }
  if (input === undefined || input === null) return { args: {}, notes };
  if (!isPlain(input)) return { args: input, notes };

  const m = { ...input };
  delete m._argNotes; // ours, never the caller's

  // 1. names that differ from a declared one only in case or separators
  for (const key of Object.keys(m)) {
    if (spec.props[key] !== undefined) continue;
    const declared = spec.norm.get(normKey(key));
    if (declared && !(declared in m)) {
      m[declared] = m[key];
      delete m[key];
      notes.push(`${key} → ${declared}`);
    }
  }

  // 2. the tool's own aliases, then the ones every tool shares
  TOOL_HOOKS[tool]?.(m, notes, spec);
  for (const [canonical, aliases] of Object.entries(GLOBAL_ALIASES)) {
    if (spec.props[canonical] === undefined || m[canonical] != null) continue;
    for (const alias of aliases) {
      if (spec.props[alias] !== undefined || !(alias in m) || m[alias] == null || m[alias] === "") continue;
      m[canonical] = m[alias];
      delete m[alias];
      notes.push(`${alias} → ${canonical}`);
      break;
    }
  }

  // 3. what is still not declared: dropped, and said
  if (!spec.open) {
    for (const key of Object.keys(m)) {
      if (spec.props[key] !== undefined) continue;
      if (key.startsWith("_") || m[key] === null || m[key] === "") {
        delete m[key];
        continue; // transport metadata, or a field left empty: nothing to report
      }
      const hint = suggestParam(key, spec.names);
      notes.push(`ignored unknown parameter "${key}"${hint ? ` (did you mean "${hint}"?)` : ""}`);
      delete m[key];
    }
  }

  // 4. each declared value in the form the schema asks for
  for (const key of Object.keys(m)) {
    const schema = spec.props[key];
    if (schema === undefined) continue;
    const c = coerceValue(m[key], schema);
    if (c === DROP) delete m[key];
    else m[key] = c;
  }
  return { args: m, notes };
}

/** The line appended to a result when arguments were adjusted. */
export function argNotesText(notes) {
  if (!Array.isArray(notes) || !notes.length) return "";
  const shown = notes.slice(0, 6);
  const more = notes.length > shown.length ? `; +${notes.length - shown.length} more` : "";
  return `[autodom] arguments adjusted: ${shown.join("; ")}${more}. The documented names are in this tool's schema.`;
}
