// The text of the settings files that MCP clients read: JSON, Codex's TOML and JetBrains' XML.
// Reads the servers in it, and puts one entry in, changes it or takes it out; every other character
// stays (comments in TOML, indentation, line ends, numbers that JSON.parse would round). Pure: text
// in, text out. No file access: that is client-files.js.
//
// A text that cannot be read throws Unreadable with the LINE and nothing else. A parser's own message
// quotes the text, and these files hold tokens.

export class Unreadable extends Error {
  constructor(line) {
    super(`line ${line} cannot be read`);
    this.line = line;
  }
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const lineAt = (text, at) => text.slice(0, at).split("\n").length;
const eolOf = (text) => (text.includes("\r\n") ? "\r\n" : "\n");
const isBlank = (text) => text === null || text === undefined || /^\uFEFF?\s*$/.test(text);

// ---- JSON -------------------------------------------------------------------------------------

const MAX_DEPTH = 500;

// The places of everything in a strict JSON text: { type: "object", start, end, members: [{ key, at,
// value }] }, or "array" with items, or "other". JSON.parse gives the values but not the places.
function scanJson(text, root = "{") {
  let i = text.startsWith("\uFEFF") ? 1 : 0;
  const fail = () => {
    throw new Unreadable(lineAt(text, i));
  };
  const space = () => {
    while (text[i] === " " || text[i] === "\n" || text[i] === "\r" || text[i] === "\t") i++;
  };
  const escape = /\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})/y;
  const scalar = /true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  const string = () => {
    const start = i;
    if (text[i] !== '"') fail();
    i++;
    while (text[i] !== '"') {
      if (i >= text.length || text[i] < " ") fail();
      if (text[i] === "\\") {
        escape.lastIndex = i;
        if (!escape.test(text)) fail();
        i = escape.lastIndex;
      } else i++;
    }
    i++;
    return JSON.parse(text.slice(start, i));
  };
  const value = (depth) => {
    if (depth > MAX_DEPTH) fail();
    const start = i;
    const open = text[i];
    if (open !== "{" && open !== "[") {
      if (open === '"') string();
      else {
        scalar.lastIndex = i;
        if (!scalar.test(text)) fail();
        i = scalar.lastIndex;
      }
      return { type: "other", start, end: i };
    }
    const close = open === "{" ? "}" : "]";
    const list = [];
    i++;
    space();
    while (text[i] !== close) {
      const at = i;
      if (open === "{") {
        const key = string();
        space();
        if (text[i] !== ":") fail();
        i++;
        space();
        list.push({ key, at, value: value(depth + 1) });
      } else list.push(value(depth + 1));
      space();
      if (text[i] === ",") {
        i++;
        space();
        if (text[i] === close) fail(); // a comma before the end
      } else if (text[i] !== close) fail();
    }
    i++;
    return open === "{" ? { type: "object", start, end: i, members: list } : { type: "array", start, end: i, items: list };
  };
  space();
  if (text[i] !== root) fail();
  const node = value(0);
  space();
  if (i !== text.length) fail();
  return node;
}

const member = (node, key) => node.members.findLast((m) => m.key === key); // JSON.parse takes the last one too

// `value` as it is written on a line that is indented by `base`.
const block = (value, unit, base, eol) => JSON.stringify(value, null, unit).replace(/\n/g, eol + base);
const indentAt = (text, at) => /^[ \t]*/.exec(text.slice(text.lastIndexOf("\n", at - 1) + 1).replace("\uFEFF", ""))[0];

export const json = {
  /** The whole object. An empty file counts as {}. */
  parse(text) {
    if (isBlank(text)) return {};
    scanJson(text);
    return JSON.parse(text.replace(/^\uFEFF/, ""));
  },

  /** The line of the thing at `path`, for a message. */
  lineOf(text, path) {
    let node = scanJson(text);
    let at = node.start;
    for (const key of path) {
      const m = node.type === "object" && member(node, key);
      if (!m) break;
      at = m.at;
      node = m.value;
    }
    return lineAt(text, at);
  },

  set(text, path, value) {
    const nested = (keys) => keys.reduceRight((v, k) => ({ [k]: v }), value);
    if (isBlank(text)) return `${text?.startsWith("\uFEFF") ? "\uFEFF" : ""}${JSON.stringify(nested(path), null, 2)}\n`;
    let node = scanJson(text);
    const eol = eolOf(text);
    const unit = /\n([ \t]+)\S/.exec(text)?.[1] ?? "  ";
    for (let d = 0; d < path.length; d++) {
      const key = path[d];
      const m = member(node, key);
      if (m && d < path.length - 1) {
        if (m.value.type !== "object") throw new Unreadable(lineAt(text, m.at));
        node = m.value;
        continue;
      }
      const flat = !/\n/.test(text.trimEnd()) && scanJson(text).members.length > 0;
      if (m) {
        const now = JSON.parse(text.slice(m.value.start, m.value.end));
        if (JSON.stringify(now) === JSON.stringify(value)) return text;
        const next = flat ? JSON.stringify(value) : block(value, unit, indentAt(text, m.at), eol);
        return text.slice(0, m.value.start) + next + text.slice(m.value.end);
      }
      const inner = nested(path.slice(d + 1));
      const last = node.members.at(-1);
      const name = JSON.stringify(key);
      if (flat) return `${text.slice(0, last ? last.value.end : node.start + 1)}${last ? "," : ""}${name}:${JSON.stringify(inner)}${text.slice(last ? last.value.end : node.start + 1)}`;
      if (last) {
        // On a line of its own like the one before it, else beside it.
        const own = /\n[ \t]*$/.test(text.slice(0, last.at));
        const base = indentAt(text, last.at);
        const added = own ? `${eol}${base}${name}: ${block(inner, unit, base, eol)}` : ` ${name}: ${JSON.stringify(inner)}`;
        return `${text.slice(0, last.value.end)},${added}${text.slice(last.value.end)}`;
      }
      const base = indentAt(text, node.start);
      return `${text.slice(0, node.start)}{${eol}${base}${unit}${name}: ${block(inner, unit, base + unit, eol)}${eol}${base}}${text.slice(node.end)}`;
    }
    return text;
  },

  remove(text, path) {
    if (isBlank(text)) return text;
    let node = scanJson(text);
    for (const key of path.slice(0, -1)) {
      const m = member(node, key);
      if (m?.value.type !== "object") return text;
      node = m.value;
    }
    const at = node.members.findLastIndex((m) => m.key === path.at(-1));
    if (at < 0) return text;
    const { members } = node;
    if (members.length === 1) return `${text.slice(0, node.start)}{}${text.slice(node.end)}`;
    const [from, to] = at === members.length - 1 ? [members[at - 1].value.end, members[at].value.end] : [members[at].at, members[at + 1].at];
    return text.slice(0, from) + text.slice(to);
  },
};

// ---- TOML -------------------------------------------------------------------------------------

// Every table and key of a TOML text with their places. No full parser: numbers and dates are only
// looked at, and that a key is given twice is not noticed.
function scanToml(text) {
  let i = text.startsWith("\uFEFF") ? 1 : 0;
  const fail = (at = i) => {
    throw new Unreadable(lineAt(text, at));
  };
  const blanks = () => {
    while (text[i] === " " || text[i] === "\t") i++;
  };
  const comment = () => {
    if (text[i] === "#") while (i < text.length && text[i] !== "\n") i++;
  };
  const newlines = () => {
    for (;;) {
      while (/\s/.test(text[i] ?? "")) i++;
      if (text[i] !== "#") return;
      comment();
    }
  };
  const endOfLine = () => {
    blanks();
    comment();
    if (text[i] === "\r") i++;
    if (i < text.length && text[i] !== "\n") fail();
  };
  const SIMPLE = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", e: "\x1b", '"': '"', "\\": "\\" };
  const string = () => {
    const start = i;
    const q = text[i];
    const long = text.startsWith(q.repeat(3), i);
    const quote = long ? q.repeat(3) : q;
    i += quote.length;
    let out = "";
    while (!text.startsWith(quote, i)) {
      const c = text[i++];
      if (c === undefined || (!long && c === "\n")) fail(start);
      if (q === "'" || c !== "\\") {
        out += c;
        continue;
      }
      const e = text[i++];
      const size = { x: 2, u: 4, U: 8 }[e];
      if (size) {
        const hex = text.slice(i, i + size);
        const code = Number.parseInt(hex, 16);
        if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== size || code > 0x10ffff) fail();
        out += String.fromCodePoint(code);
        i += size;
      } else if (Object.hasOwn(SIMPLE, e)) out += SIMPLE[e];
      else if (long && /\s/.test(e ?? "")) while (/\s/.test(text[i] ?? "")) i++;
      else fail();
    }
    i += quote.length;
    if (!long) return out;
    while (text[i] === q) out += text[i++]; // up to two more may belong to the text
    return out.replace(/^\r?\n/, "");
  };
  const keyPath = () => {
    const path = [];
    for (;;) {
      blanks();
      if (text[i] === '"' || text[i] === "'") path.push(string());
      else {
        const bare = /[A-Za-z0-9_-]+/y;
        bare.lastIndex = i;
        const m = bare.exec(text);
        if (!m) fail();
        path.push(m[0]);
        i = bare.lastIndex;
      }
      blanks();
      if (text[i] !== ".") return path;
      i++;
    }
  };
  const value = (depth = 0) => {
    if (depth > MAX_DEPTH) fail();
    if (text[i] === '"' || text[i] === "'") return string();
    if (text[i] === "[") {
      const list = [];
      i++;
      newlines();
      while (text[i] !== "]") {
        list.push(value(depth + 1));
        newlines();
        if (text[i] === ",") i++;
        else if (text[i] !== "]") fail();
        newlines();
      }
      i++;
      return list;
    }
    if (text[i] === "{") {
      const obj = {};
      i++;
      newlines();
      while (text[i] !== "}") {
        const path = keyPath();
        if (text[i] !== "=") fail();
        i++;
        blanks();
        put(obj, path, value(depth + 1));
        newlines();
        if (text[i] === ",") i++;
        else if (text[i] !== "}") fail();
        newlines();
      }
      i++;
      return obj;
    }
    const token = /(?:true|false|[+-]?(?:inf|nan)|\d{4}-\d\d-\d\d \d\d:[\d:.]+(?:Z|[+-][\d:]+)?|[+-]?\d[\w.+:-]*)(?=[\s,\]}#]|$)/y;
    token.lastIndex = i;
    const m = token.exec(text);
    if (!m) fail();
    i = token.lastIndex;
    if (m[0] === "true" || m[0] === "false") return m[0] === "true";
    return { token: m[0] }; // a number or a date: nothing that setup reads
  };
  const tables = [];
  const top = { path: [], start: i, end: i, keys: [] };
  let table = top;
  for (;;) {
    newlines();
    if (i >= text.length) return { top, tables };
    const at = i;
    if (text[i] === "[") {
      const list = text[i + 1] === "[";
      i += list ? 2 : 1;
      const path = keyPath();
      if (!text.startsWith(list ? "]]" : "]", i)) fail();
      i += list ? 2 : 1;
      endOfLine();
      table = { path, list, start: at, end: i, keys: [] };
      tables.push(table);
    } else {
      const path = keyPath();
      if (text[i] !== "=") fail();
      i++;
      blanks();
      const from = i;
      const v = value();
      const to = i;
      endOfLine();
      table.keys.push({ path, at, from, to, value: v });
      table.end = i;
    }
  }
}

function put(obj, path, value) {
  let o = obj;
  for (const k of path.slice(0, -1)) {
    if (!Object.hasOwn(o, k) || !isObj(o[k])) Object.defineProperty(o, k, { value: {}, enumerable: true, configurable: true, writable: true });
    o = o[k];
  }
  Object.defineProperty(o, path.at(-1), { value, enumerable: true, configurable: true, writable: true });
}

const SERVERS = "mcp_servers";
const inTable = (t, name) => t.path[0] === SERVERS && t.path[1] === name;

// Throws when the entry, or the whole list, is written in a form this file does not edit: a second
// definition beside an inline one would make the file invalid.
function assertOwnTable(text, { top, tables }, name) {
  const inline = top.keys.find((k) => k.path[0] === SERVERS) ?? tables.filter((t) => t.path.length === 1 && t.path[0] === SERVERS).flatMap((t) => t.keys).find((k) => k.path[0] === name);
  const odd = inline?.at ?? tables.find((t) => t.list && t.path[0] === SERVERS)?.start;
  if (odd !== undefined) throw new Unreadable(lineAt(text, odd));
}

const tomlValue = (v) => (Array.isArray(v) ? `[${v.map(tomlValue).join(", ")}]` : JSON.stringify(v));
const tomlKey = (k) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));

export const toml = {
  /** [{ name, value }]: value is the entry as an object, its sub-tables included. */
  servers(text) {
    if (isBlank(text)) return [];
    const { top, tables } = scanToml(text);
    const all = {};
    for (const t of [top, ...tables]) {
      if (t.list || (t.path.length && t.path[0] !== SERVERS)) continue;
      if (t.path.length) {
        let o = all;
        for (const k of t.path) {
          if (!Object.hasOwn(o, k) || !isObj(o[k])) put(o, [k], {});
          o = o[k];
        }
      }
      for (const k of t.keys) if (t.path.length || k.path[0] === SERVERS) put(all, [...t.path, ...k.path], k.value);
    }
    return Object.entries(isObj(all[SERVERS]) ? all[SERVERS] : {}).map(([name, value]) => ({ name, value }));
  },

  set(text, name, { command, args = [] }) {
    const before = text ?? "";
    const scan = isBlank(before) ? { top: { keys: [] }, tables: [] } : scanToml(before);
    assertOwnTable(before, scan, name);
    const eol = eolOf(before);
    const table = scan.tables.find((t) => inTable(t, name) && t.path.length === 2);
    if (!table) {
      const lines = [`[${SERVERS}.${tomlKey(name)}]`, `command = ${tomlValue(command)}`, ...(args.length ? [`args = ${tomlValue(args)}`] : [])];
      if (isBlank(before)) return `${before}${lines.join(eol)}${before ? "" : eol}`;
      return /\n$/.test(before) ? `${before}${eol}${lines.join(eol)}${eol}` : `${before}${eol}${eol}${lines.join(eol)}`;
    }
    const key = (k) => table.keys.find((x) => x.path.length === 1 && x.path[0] === k);
    const edits = [];
    const [oldCommand, oldArgs] = [key("command"), key("args")];
    const indent = indentAt(before, oldCommand?.at ?? table.start);
    const argsLine = args.length && !oldArgs ? `${eol}${indent}args = ${tomlValue(args)}` : "";
    const lineEnd = (at) => {
      const n = before.indexOf("\n", at);
      return n < 0 ? before.length : before[n - 1] === "\r" ? n - 1 : n;
    };
    const same = (key, v) => JSON.stringify(key.value) === JSON.stringify(v); // then it stays as it is written
    if (oldCommand) {
      if (!same(oldCommand, command)) edits.push([oldCommand.from, oldCommand.to, tomlValue(command)]);
      if (argsLine) edits.push([lineEnd(oldCommand.to), lineEnd(oldCommand.to), argsLine]);
    } else {
      const at = lineEnd(table.start);
      edits.push([at, at, `${eol}${indent}command = ${tomlValue(command)}${argsLine}`]);
    }
    if (oldArgs && args.length) same(oldArgs, args) || edits.push([oldArgs.from, oldArgs.to, tomlValue(args)]);
    else if (oldArgs) edits.push([before.lastIndexOf("\n", oldArgs.at) + 1, Math.min(before.length, before.indexOf("\n", oldArgs.to) + 1 || before.length), ""]);
    return edits.sort((a, b) => b[0] - a[0]).reduce((t, [from, to, s]) => t.slice(0, from) + s + t.slice(to), before);
  },

  remove(text, name) {
    if (isBlank(text)) return text;
    const scan = scanToml(text);
    assertOwnTable(text, scan, name);
    let out = text;
    for (const t of scan.tables.filter((x) => inTable(x, name)).reverse()) {
      const nl = out.indexOf("\n", t.end);
      let from = out.lastIndexOf("\n", t.start) + 1;
      let to = nl < 0 ? out.length : nl + 1;
      // The blank line that parted it from its neighbour goes too.
      if (to < out.length && /^\r?\n/.test(out.slice(to))) to = out.indexOf("\n", to) + 1;
      else if (to >= out.length) from = out.slice(0, from).replace(nl < 0 ? /(\r?\n){1,2}$/ : /(?<=\n)\r?\n$/, "").length;
      out = out.slice(0, from) + out.slice(to);
    }
    return out;
  },
};

// ---- JetBrains ---------------------------------------------------------------------------------
// Two files in an IDE's options folder. McpToolsStoreService.xml holds the servers, as JSON in one
// attribute: [{ name, transport: { type: "stdio", command, args } }]. llm.mcpServers.xml says which
// of them AI Assistant uses.

const STORE = "McpToolsStoreService";
const LIST = "McpApplicationServerCommands";
const STORE_OPTION = /<option\s+name="servers"\s+value="([^"]*)"\s*\/>/;
const BLOCK = /[ \t]*<McpServerConfigurationProperties>[\s\S]*?<\/McpServerConfigurationProperties>[ \t]*(?:\r?\n)?/g;

const NAMED = { quot: '"', apos: "'", lt: "<", gt: ">", amp: "&" };

// An attribute's text, and for each of its characters (and the end) the place in `raw`, so that one part
// can be changed and every other character stays as it is written.
function decodeXml(raw) {
  let text = "";
  const at = [];
  const token = /&(?:#(\d+)|#x([0-9a-fA-F]+)|(quot|apos|lt|gt|amp));|[\s\S]/g;
  for (let m = token.exec(raw); m; m = token.exec(raw)) {
    const code = m[1] ? Number(m[1]) : m[2] ? Number.parseInt(m[2], 16) : null;
    const piece = code !== null ? (code <= 0x10ffff ? String.fromCodePoint(code) : "\uFFFD") : m[3] ? NAMED[m[3]] : m[0];
    for (let k = 0; k < piece.length; k++) at.push(m.index);
    text += piece;
  }
  at.push(raw.length);
  return { text, at };
}
const encodeXml = (text) => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// The component's place: { start, open: end of its first tag, body: start of its last tag, closed }.
function component(text, name) {
  const m = new RegExp(`<component\\b[^>]*\\bname="${name}"[^>]*>`).exec(text);
  if (!m) return null;
  const open = m.index + m[0].length;
  const closed = m[0].endsWith("/>");
  const body = closed ? open : text.indexOf("</component>", open);
  if (body < 0) throw new Unreadable(lineAt(text, m.index));
  return { start: m.index, open, body, closed };
}

// `lines` (indented by two below the component) as the last thing in the component, which is made
// when it is not there. attrs: of a new component.
function inComponent(text, name, lines, attrs = "") {
  const eol = eolOf(text ?? "");
  const body = lines.map((l) => `    ${l}${eol}`).join("");
  const whole = `  <component name="${name}"${attrs}>${eol}${body}  </component>${eol}`;
  if (isBlank(text)) return `<application>${eol}${whole}</application>${eol}`;
  const c = component(text, name);
  const lineStart = (at) => (/^[ \t]*$/.test(text.slice(text.lastIndexOf("\n", at - 1) + 1, at)) ? text.lastIndexOf("\n", at - 1) + 1 : at);
  if (c?.closed) return `${text.slice(0, c.open).replace(/\s*\/>$/, ">")}${eol}${body}  </component>${text.slice(c.open)}`;
  if (c) {
    const at = lineStart(c.body);
    return `${text.slice(0, at)}${at === c.body ? eol : ""}${body}${at === c.body ? "  " : ""}${text.slice(at)}`;
  }
  const empty = /<application\b([^>]*?)\s*\/>/.exec(text);
  if (empty) return `${text.slice(0, empty.index)}<application${empty[1]}>${eol}${whole}</application>${text.slice(empty.index + empty[0].length)}`;
  const end = text.lastIndexOf("</application>");
  if (end < 0) throw new Unreadable(1);
  const at = lineStart(end);
  return `${text.slice(0, at)}${at === end ? eol : ""}${whole}${text.slice(at)}`;
}

// The list of servers: { items: [{ value, start, end }] with their places in `json.text`, … }, or null when
// there is none. Throws for one that is written in another way than JetBrains does.
function store(text) {
  if (isBlank(text)) return null;
  const c = component(text, STORE);
  const m = c && !c.closed ? STORE_OPTION.exec(text.slice(c.open, c.body)) : null;
  if (!m) {
    const odd = c && /\bname=["']servers["']/.exec(text.slice(c.open, c.body));
    if (odd) throw new Unreadable(lineAt(text, c.open + odd.index)); // a second list beside it would not help
    return null;
  }
  const line = lineAt(text, c.open + m.index);
  const from = c.open + m.index + m[0].indexOf('value="') + 'value="'.length;
  const decoded = decodeXml(m[1]);
  if (!decoded.text.trim()) return { items: [], from, to: from + m[1].length, empty: true };
  try {
    const list = scanJson(decoded.text, "[");
    const items = list.items.map((n) => ({ value: JSON.parse(decoded.text.slice(n.start, n.end)), start: n.start, end: n.end }));
    return { items, decoded, end: list.end - 1, from, to: from + m[1].length };
  } catch {
    throw new Unreadable(line);
  }
}

// The text with the characters from `start` to `end` of the decoded list replaced.
const inStore = (text, { decoded, from }, start, end, next) => text.slice(0, from + decoded.at[start]) + encodeXml(next) + text.slice(from + decoded.at[end]);
const named = (name) => (i) => isObj(i.value) && i.value.name === name;

const blocksOf = (text) => [...(text ?? "").matchAll(BLOCK)];
const isFor = (name) => (m) => m[0].includes(`<option name="name" value="${encodeXml(name)}" />`);

export const jetbrains = {
  /** [{ name, value }] */
  servers: (text) => (store(text)?.items ?? []).filter((i) => isObj(i.value) && typeof i.value.name === "string").map(({ value }) => ({ name: value.name, value })),

  setServer(text, name, { command, args = [] }) {
    const list = store(text);
    const old = list?.items.find(named(name));
    if (old) {
      const before = list.decoded.text.slice(old.start, old.end);
      let after = isObj(old.value.transport) ? before : json.set(before, ["transport"], { type: "stdio" });
      for (const [key, value] of [["type", "stdio"], ["command", command], ["args", args]]) after = json.set(after, ["transport", key], value);
      return after === before ? text : inStore(text, list, old.start, old.end, after);
    }
    const entry = JSON.stringify({ name, transport: { type: "stdio", command, args } });
    if (!list) return inComponent(text, STORE, [`<option name="servers" value="${encodeXml(`[${entry}]`)}" />`]);
    if (list.empty) return text.slice(0, list.from) + encodeXml(`[${entry}]`) + text.slice(list.to);
    const last = list.items.at(-1);
    return last ? inStore(text, list, last.end, last.end, `,${entry}`) : inStore(text, list, list.end, list.end, entry);
  },

  removeServer(text, name) {
    const list = store(text);
    const at = list?.items.findIndex(named(name)) ?? -1;
    if (at < 0) return text;
    const { items } = list;
    const [start, end] = at > 0 ? [items[at - 1].end, items[at].end] : [items[0].start, items[1]?.start ?? items[0].end];
    return inStore(text, list, start, end, "");
  },

  /** true or false as AI Assistant's list says, null when the server is not in it. */
  enabled(text, name) {
    const m = blocksOf(text).find(isFor(name));
    return m ? !/<option\s+name="enabled"\s+value="false"\s*\/>/.test(m[0]) : null;
  },

  /** Puts the server on the list. One that is there stays as it is, also when it is switched off. */
  enable(text, name) {
    if (blocksOf(text).some(isFor(name))) return text;
    const lines = [
      "  <McpServerConfigurationProperties>",
      '    <option name="allowedToolsNames" />',
      '    <option name="enabled" value="true" />',
      `    <option name="name" value="${encodeXml(name)}" />`,
      "  </McpServerConfigurationProperties>",
    ];
    const whole = ["<commands>", ...lines, "</commands>"];
    if (isBlank(text)) return inComponent(text, LIST, [...whole, "<urls />"], ' modifiable="true" autoEnableExternalChanges="true"');
    const c = component(text, LIST);
    if (!c || c.closed) return inComponent(text, LIST, whole);
    const eol = eolOf(text);
    const body = text.slice(c.open, c.body);
    const none = /<commands\s*\/>/.exec(body);
    if (none) return text.slice(0, c.open + none.index) + whole.join(`${eol}    `) + text.slice(c.open + none.index + none[0].length);
    const end = body.indexOf("</commands>");
    if (end < 0) return inComponent(text, LIST, whole);
    const own = /\n[ \t]*$/.exec(body.slice(0, end));
    const at = c.open + (own ? own.index + 1 : end);
    return text.slice(0, at) + (own ? "" : eol) + lines.map((l) => `    ${l}${eol}`).join("") + text.slice(at);
  },

  disable(text, name) {
    const m = blocksOf(text).find(isFor(name));
    return m ? text.slice(0, m.index) + text.slice(m.index + m[0].length) : text;
  },
};
