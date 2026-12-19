// Old AutoDOM entries in IDE and agent config files, for `autodom setup` (setup/cli.js asks the
// user about each one). People who installed with the old clone + setup.sh have entries that start
// `node <clone>/server/index.js` (or `npx autodom-server`); the npm install wants the command
// `autodom` (`cmd /c autodom` on Windows, `--port <n>` kept when the old entry had another port).
//
//   configLocations({ platform, home, env })   where each tool keeps its config (no I/O but one
//                                               readdir of the JetBrains folder)
//   findOldEntries({ locations, appDir, ... })  { entries, unreadable }; reads, never writes
//   rewriteEntry(entry, { platform, ... })      { backup }; changes that one entry only
//
// Every path comes from the arguments and every file operation can be passed in, so tests run on
// temporary folders. A file that does not parse (VS Code's mcp.json may hold comments) is reported
// as unreadable and never rewritten. A rewrite copies the file to a backup first, then writes a
// temporary file beside the real file (a symlink's target) and renames it over it, so a failure
// leaves the original as it was. Node built-ins only: this ships in the npm package, scripts/ does
// not, so the JetBrains store is read here rather than through scripts/jetbrains-mcp-upsert.mjs.
import { randomBytes } from "node:crypto";
import {
  constants,
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, posix, resolve, win32 } from "node:path";

import { renameWithRetrySync } from "../app-home.js";

const DEFAULT_PORT = 9876;
// A clone's or bundle's entry point; two folders up is its install root.
const SERVER_FILE = /[\\/]server[\\/](index|cli|wrapper)\.js$/;
// The same, anywhere in a file's raw text (a JSON-escaped backslash is two), or autodom-server.
const OLD_TEXT = /server[\\/]+(index|cli|wrapper)\.js|autodom-server/i;
const BACKUP_TAG = ".autodom-backup-";

const isWin = (platform) => platform === "win32" || platform === "win";
const isMac = (platform) => platform === "darwin" || platform === "mac";
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const baseName = (p) => String(p).split(/[\\/]/).pop();

// Windows environment names are case-insensitive, and a copied env keeps whatever case it had.
function envValue(env, name) {
  const key = Object.keys(env || {}).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

/**
 * Where each tool keeps its MCP config on `platform` ("darwin" | "win32" | "linux"; "mac" and
 * "win" are accepted too), in the popup's tool order. One JetBrains entry per folder under the
 * JetBrains options root (listed with `readdir`; none when it cannot be read).
 */
export function configLocations({ platform = process.platform, home = homedir(), env = process.env, readdir = readdirSync } = {}) {
  const win = isWin(platform);
  const p = win ? win32 : posix;
  const inHome = (...parts) => p.join(home, ...parts);
  let appData;
  if (win) appData = envValue(env, "APPDATA") || inHome("AppData", "Roaming");
  else if (isMac(platform)) appData = inHome("Library", "Application Support");
  else {
    const xdg = envValue(env, "XDG_CONFIG_HOME");
    appData = xdg && posix.isAbsolute(xdg) ? xdg : inHome(".config");
  }

  // setup.sh wrote the store under $JETBRAINS_CONFIG_DIR (the JetBrains root, holding <IDE><ver>
  // folders) when it was set, so that root is scanned too.
  const jetbrainsRoots = [p.join(appData, "JetBrains")];
  const override = envValue(env, "JETBRAINS_CONFIG_DIR");
  if (override) jetbrainsRoots.push(p.resolve(override));
  const jetbrains = [];
  for (const root of jetbrainsRoots) {
    let ides = [];
    try {
      ides = readdir(root).map(String).sort();
    } catch {
      ides = [];
    }
    for (const ide of ides) {
      jetbrains.push({
        tool: "JetBrains (Copilot and AI Assistant)",
        file: p.join(root, ide, "options", "McpToolsStoreService.xml"),
        format: "jetbrains-store",
      });
    }
  }

  const all = [
    { tool: "Claude Code", file: inHome(".claude.json"), format: "json-claude-code" },
    { tool: "Claude Desktop", file: p.join(appData, "Claude", "claude_desktop_config.json"), format: "json-mcpServers" },
    { tool: "Codex", file: inHome(".codex", "config.toml"), format: "toml-codex" },
    { tool: "Cursor", file: inHome(".cursor", "mcp.json"), format: "json-mcpServers" },
    { tool: "VS Code", file: inHome(".vscode", "mcp.json"), format: "json-mcpServers" },
    { tool: "VS Code (user)", file: p.join(appData, "Code", "User", "mcp.json"), format: "json-servers" },
    ...jetbrains,
    { tool: "Copilot (JetBrains)", file: inHome(".config", "github-copilot", "intellij", "mcp.json"), format: "json-servers" },
    { tool: "Gemini CLI", file: inHome(".gemini", "settings.json"), format: "json-mcpServers" },
    { tool: "Windsurf", file: inHome(".codeium", "windsurf", "mcp_config.json"), format: "json-mcpServers" },
  ];
  // One location per file (an override naming the default root, or a path given twice).
  const seen = new Set();
  return all.filter(({ file }) => {
    const key = win ? p.resolve(file).toLowerCase() : p.resolve(file);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ---- JSON -------------------------------------------------------------------------------------

function parseJson(text) {
  const bom = text.startsWith("﻿") ? "﻿" : "";
  const body = text.slice(bom.length);
  const obj = JSON.parse(body);
  if (!isObj(obj)) throw new Error("not a JSON object");
  return { obj, bom, body };
}

// The object holding the servers of one scope (null: the top level), or null.
function serverMap(obj, format, scope) {
  if (format === "json-servers") return isObj(obj.servers) ? obj.servers : null;
  if (format === "json-claude-code" && scope !== null) {
    const projects = obj.projects;
    if (!isObj(projects) || !Object.hasOwn(projects, scope) || !isObj(projects[scope])) return null;
    return isObj(projects[scope].mcpServers) ? projects[scope].mcpServers : null;
  }
  return isObj(obj.mcpServers) ? obj.mcpServers : null;
}

function jsonServers(text, format) {
  const { obj } = parseJson(text);
  const scopes = [null];
  if (format === "json-claude-code" && isObj(obj.projects)) scopes.push(...Object.keys(obj.projects));
  const out = [];
  for (const scope of scopes) {
    const map = serverMap(obj, format, scope);
    if (!map) continue;
    for (const [name, server] of Object.entries(map)) {
      if (isObj(server)) out.push({ name, scope, command: server.command, args: server.args });
    }
  }
  return out;
}

// ---- Codex config.toml ------------------------------------------------------------------------

class Incomplete extends Error {}

// A TOML string or array of strings at the start of `src`, then only a comment. Throws Incomplete
// when an array is not closed yet (it may continue on the next line).
function parseTomlValue(src) {
  let i = 0;
  const skip = () => {
    for (;;) {
      while (i < src.length && /[ \t\r\n]/.test(src[i])) i++;
      if (src[i] !== "#") return;
      while (i < src.length && src[i] !== "\n") i++;
    }
  };
  const string = () => {
    const q = src[i];
    if (src.startsWith(q.repeat(3), i)) throw new Error("multi-line strings are not supported");
    i++;
    let out = "";
    while (i < src.length) {
      const c = src[i++];
      if (c === q) return out;
      if (c === "\n" || c === "\r") break;
      if (q === "'" || c !== "\\") {
        out += c;
        continue;
      }
      const e = src[i++];
      const simple = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };
      if (e in simple) out += simple[e];
      else if (e === "u" || e === "U") {
        const len = e === "u" ? 4 : 8;
        const hex = src.slice(i, i + len);
        if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== len) throw new Error("bad \\u escape");
        out += String.fromCodePoint(Number.parseInt(hex, 16));
        i += len;
      } else throw new Error(`bad escape \\${e}`);
    }
    throw new Error("unterminated string");
  };
  const value = () => {
    if (src[i] === '"' || src[i] === "'") return string();
    if (src[i] !== "[") throw new Error("expected a string or an array of strings");
    i++;
    const arr = [];
    for (;;) {
      skip();
      if (i >= src.length) throw new Incomplete();
      if (src[i] === "]") break;
      if (src[i] !== '"' && src[i] !== "'") throw new Error("expected a string in the array");
      arr.push(string());
      skip();
      if (i >= src.length) throw new Incomplete();
      if (src[i] === ",") {
        i++;
        continue;
      }
      if (src[i] !== "]") throw new Error("expected , or ] in the array");
      break;
    }
    i++;
    return arr;
  };
  const v = value();
  if (!/^[ \t]*(#.*)?\s*$/.test(src.slice(i))) throw new Error("unexpected text after the value");
  return v;
}

const TOML_HEADER = /^\s*\[\s*mcp_servers\s*\.\s*("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*\]\s*(?:#.*)?\s*$/;
const TOML_KEY = /^(\s*)(command|args)\s*=\s*(.*)$/;

// The [mcp_servers.<name>] tables: name, and for `command` / `args` their value, first and last
// line index and indentation.
function tomlTables(lines) {
  const tables = [];
  let cur = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*\[/.test(line)) {
      const m = line.match(TOML_HEADER);
      cur = null;
      if (m) {
        const key = m[1];
        const name = key.startsWith('"') || key.startsWith("'") ? parseTomlValue(key) : key;
        cur = { name, command: null, args: null };
        tables.push(cur);
      }
      continue;
    }
    if (!cur) continue;
    const kv = line.match(TOML_KEY);
    if (!kv) continue;
    let end = i;
    let src = kv[3];
    let value;
    for (;;) {
      try {
        value = parseTomlValue(src);
        break;
      } catch (err) {
        if (!(err instanceof Incomplete) || end + 1 >= lines.length) {
          const why = err instanceof Incomplete ? "unclosed array" : err.message;
          throw new Error(`cannot read ${kv[2]} in [mcp_servers.${cur.name}] at line ${i + 1}: ${why}`);
        }
        end++;
        src += `\n${lines[end]}`;
      }
    }
    if (kv[2] === "command" && typeof value !== "string") throw new Error(`command in [mcp_servers.${cur.name}] is not a string`);
    if (kv[2] === "args" && !Array.isArray(value)) throw new Error(`args in [mcp_servers.${cur.name}] is not an array`);
    cur[kv[2]] = { value, start: i, end, indent: kv[1] };
    i = end;
  }
  return tables;
}

function tomlServers(text) {
  return tomlTables(text.split(/\r?\n/))
    .filter((t) => t.command)
    .map((t) => ({ name: t.name, scope: null, command: t.command.value, args: t.args ? t.args.value : [] }));
}

const tomlString = (s) => JSON.stringify(s);

// ---- JetBrains McpToolsStoreService.xml -------------------------------------------------------
// The server list is JSON in one XML attribute, as scripts/jetbrains-mcp-upsert.mjs (upsertStore)
// writes it: [{ name, transport: { type: "stdio", command, args } }].

const STORE_OPTION = /<option\s+name="servers"\s+value="([^"]*)"\s*\/>/;

const decodeXmlAttr = (text) =>
  text
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

const encodeXmlAttr = (text) =>
  text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function readStore(text) {
  const m = text.match(STORE_OPTION);
  if (!m) return { servers: [], match: null };
  const servers = JSON.parse(decodeXmlAttr(m[1]));
  return { servers: Array.isArray(servers) ? servers : [], match: m };
}

function storeServers(text) {
  return readStore(text)
    .servers.filter((s) => isObj(s) && typeof s.name === "string" && isObj(s.transport))
    .map((s) => ({ name: s.name, scope: null, command: s.transport.command, args: s.transport.args }));
}

// ---- finding ----------------------------------------------------------------------------------

function readServers(format, text) {
  if (format === "toml-codex") return tomlServers(text);
  if (format === "jetbrains-store") return storeServers(text);
  return jsonServers(text, format);
}

// The real path of `path`, or of its nearest existing parent with the rest appended.
function realOr(path, realpath) {
  const abs = resolve(path);
  try {
    return realpath(abs);
  } catch {
    const parent = dirname(abs);
    return parent === abs ? abs : join(realOr(parent, realpath), basename(abs));
  }
}

function parsePort(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const raw = a === "--port" ? args[i + 1] : a.startsWith("--port=") ? a.slice(7) : null;
    if (raw == null) continue;
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
  }
  return null;
}

// The servers key a JSON file's raw text uses (`mcpServers` first, then `servers`), else null:
// setup's snippet for an unreadable file keeps that key, so the file does not end up with both.
function serversKeyIn(format, text) {
  if (!String(format).startsWith("json-")) return null;
  if (/"mcpServers"\s*:/.test(text)) return "mcpServers";
  if (/"servers"\s*:/.test(text)) return "servers";
  return null;
}

// `autodom` already, directly or through `cmd /c`.
function runsAutodom(command, args) {
  if (/^autodom(\.cmd)?$/i.test(baseName(command))) return true;
  return /^cmd(\.exe)?$/i.test(baseName(command)) && /^\/c$/i.test(args[0] || "") && /^autodom(\.cmd)?$/i.test(baseName(args[1] || ""));
}

/**
 * The old AutoDOM entries in `locations`: a command or argument naming a server/index.js, cli.js
 * or wrapper.js whose install root (two folders up) is not `appDir` (real paths compared), under a
 * name or path that says autodom; or `npx … autodom-server`. An entry running `autodom` (or
 * `cmd /c autodom`) is never old. `port` is the value after `--port`, else null. Missing files
 * and files that cannot be read are skipped; a file that does not parse goes into `unreadable`
 * (`{ tool, file, error, serversKey }`, serversKey the JSON key its text uses or null) only when
 * its text names autodom and a server/index.js, cli.js, wrapper.js or autodom-server.
 */
export function findOldEntries({
  locations,
  appDir,
  readFile = readFileSync,
  exists = existsSync,
  realpath = realpathSync,
  platform = process.platform,
}) {
  const fold = (p) => (isWin(platform) ? p.toLowerCase() : p);
  const appRoot = fold(realOr(appDir, realpath));
  const entries = [];
  const unreadable = [];
  for (const { tool, file, format } of locations) {
    if (!exists(file)) continue;
    let text;
    try {
      text = String(readFile(file, "utf8"));
    } catch {
      continue; // no text, so nothing says it holds AutoDOM
    }
    let servers;
    try {
      servers = readServers(format, text);
    } catch (err) {
      // Reported only when the text itself looks like it holds an old AutoDOM entry: a VS Code
      // mcp.json with comments and no AutoDOM in it is none of setup's business.
      if (/autodom/i.test(text) && OLD_TEXT.test(text)) {
        unreadable.push({ tool, file, error: err && err.message ? err.message : String(err), serversKey: serversKeyIn(format, text) });
      }
      continue;
    }
    for (const { name, scope, command, args: rawArgs } of servers) {
      if (typeof command !== "string") continue;
      const args = rawArgs === undefined ? [] : rawArgs;
      if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) continue;
      if (runsAutodom(command, args)) continue;
      const tokens = [command, ...args];
      const npx = tokens.some((t) => /^npx(\.cmd)?$/i.test(baseName(t))) && args.some((a) => /^autodom-server(@\S*)?$/i.test(a));
      let old = npx;
      if (!old) {
        const serverFile = tokens.find((t) => SERVER_FILE.test(t));
        if (serverFile) {
          const root = serverFile.replace(SERVER_FILE, "");
          old = fold(realOr(root, realpath)) !== appRoot && (/autodom/i.test(name) || /autodom/i.test(serverFile));
        }
      }
      if (old) entries.push({ tool, file, format, name, scope, oldCommand: command, oldArgs: [...args], port: parsePort(args) });
    }
  }
  return { entries, unreadable };
}

// ---- rewriting --------------------------------------------------------------------------------

/** The new entry: `autodom` (Windows: `cmd /c autodom`), plus `--port <n>` for another port. */
function newCommand(platform, port) {
  const win = isWin(platform);
  const args = win ? ["/c", "autodom"] : [];
  if (port && port !== DEFAULT_PORT) args.push("--port", String(port));
  return { command: win ? "cmd" : "autodom", args };
}

function assertUnchanged(entry, command, args) {
  const now = JSON.stringify([command, args === undefined ? [] : args]);
  if (now !== JSON.stringify([entry.oldCommand, entry.oldArgs])) {
    throw new Error(`${entry.name} in ${entry.file} changed since it was read`);
  }
}

const gone = (entry) => new Error(`${entry.name} is no longer in ${entry.file}`);

function rewriteJson(entry, text, next) {
  const { obj, bom, body } = parseJson(text);
  const map = serverMap(obj, entry.format, entry.scope);
  if (!map || !Object.hasOwn(map, entry.name) || !isObj(map[entry.name])) throw gone(entry);
  const server = map[entry.name];
  assertUnchanged(entry, server.command, server.args);
  server.command = next.command;
  if (next.args.length) server.args = next.args;
  else delete server.args;
  let out = JSON.stringify(obj, null, 2) + (/\n\s*$/.test(body) ? "\n" : "");
  if (body.includes("\r\n")) out = out.replace(/\n/g, "\r\n");
  return bom + out;
}

function rewriteToml(entry, text, next) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const table = tomlTables(lines).find((t) => t.name === entry.name && t.command);
  if (!table) throw gone(entry);
  const { command, args } = table;
  assertUnchanged(entry, command.value, args ? args.value : []);
  const argsLine = next.args.length ? [`${command.indent}args = [${next.args.map(tomlString).join(", ")}]`] : [];
  const edits = [{ start: command.start, end: command.end, lines: [`${command.indent}command = ${tomlString(next.command)}`, ...(args ? [] : argsLine)] }];
  if (args) edits.push({ start: args.start, end: args.end, lines: argsLine });
  edits.sort((a, b) => b.start - a.start);
  for (const e of edits) lines.splice(e.start, e.end - e.start + 1, ...e.lines);
  return lines.join(eol);
}

function rewriteStore(entry, text, next) {
  const { servers, match } = readStore(text);
  const server = servers.find((s) => isObj(s) && s.name === entry.name && isObj(s.transport));
  if (!match || !server) throw gone(entry);
  assertUnchanged(entry, server.transport.command, server.transport.args);
  server.transport.command = next.command;
  server.transport.args = next.args;
  const option = `<option name="servers" value="${encodeXmlAttr(JSON.stringify(servers))}" />`;
  return text.slice(0, match.index) + option + text.slice(match.index + match[0].length);
}

function stamp(now) {
  const value = typeof now === "function" ? now() : now;
  const d = value instanceof Date ? value : new Date(value ?? Date.now());
  const two = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
}

// Copies `source` to "<file>.autodom-backup-<stamp>" ("-2", "-3"… when taken); returns its path.
function writeBackup(file, source, copyFile, when) {
  const base = `${file}${BACKUP_TAG}${when}`;
  for (let n = 1; n <= 100; n++) {
    const candidate = n === 1 ? base : `${base}-${n}`;
    try {
      copyFile(source, candidate, constants.COPYFILE_EXCL);
      return candidate;
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
    }
  }
  throw new Error(`no free backup name for ${file}`);
}

/**
 * Rewrites one entry found by findOldEntries to the `autodom` command, keeping its port, its other
 * fields and every other entry. Backup first, then a temporary file renamed over the real path of
 * `entry.file` (a symlink stays a symlink). Throws, leaving the file as it was and removing the
 * backup and the temporary file, when the entry is gone or changed, or any step fails.
 */
export function rewriteEntry(
  entry,
  {
    platform = process.platform,
    readFile = readFileSync,
    writeFile = writeFileSync,
    copyFile = copyFileSync,
    realpath = realpathSync,
    now = () => new Date(),
    rename = renameSync,
    remove = (p) => rmSync(p, { force: true }),
    stat = statSync,
  } = {},
) {
  const real = realpath(entry.file);
  const text = String(readFile(real, "utf8"));
  const next = newCommand(platform, entry.port);
  let updated;
  if (entry.format === "toml-codex") updated = rewriteToml(entry, text, next);
  else if (entry.format === "jetbrains-store") updated = rewriteStore(entry, text, next);
  else updated = rewriteJson(entry, text, next);

  let mode;
  try {
    mode = stat(real).mode & 0o777;
  } catch {
    mode = undefined;
  }
  const backup = writeBackup(entry.file, real, copyFile, stamp(now));
  const tmp = `${real}.autodom-tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  let done = false;
  try {
    writeFile(tmp, updated, mode === undefined ? "utf8" : { encoding: "utf8", mode });
    // The tool may have saved the file since it was read (Claude Code writes ~/.claude.json
    // around session events); renaming now would drop that save, so give up instead.
    if (String(readFile(real, "utf8")) !== text) {
      throw new Error(`${entry.file} changed while it was being rewritten; try again`);
    }
    renameWithRetrySync(tmp, real, { rename });
    done = true;
    return { backup };
  } finally {
    if (!done) {
      for (const leftover of [tmp, backup]) {
        try {
          remove(leftover);
        } catch {
          // nothing more to do
        }
      }
    }
  }
}
