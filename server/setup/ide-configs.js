// Where MCP clients keep their servers, and AutoDOM's entry in those files: finding it, adding it,
// pointing an old one at this install, taking it out. People who installed with the old clone +
// setup.sh have entries that start `node <clone>/server/index.js`; the npm
// install wants the command `autodom` (`cmd /c autodom` on Windows), with `--port <n>` kept.
//
//   configLocations({ platform, home, env })   where each tool keeps its config (no I/O but one
//                                               readdir of the JetBrains folder)
//   findOldEntries({ locations, appDir, ... })  { entries, unreadable }; reads, never writes
//   rewriteEntry(entry, { platform, ... })      { backup }; changes that one entry only
//   readServers, entryChange, entryRemoval      for the areas of setup (areas.js)
//
// Every path comes from the arguments and every file operation can be passed in, so tests run on
// temporary folders. How the text changes is in config-text.js, how the file does in client-files.js.
// A file that does not parse (VS Code's mcp.json may hold comments) is never rewritten, and only its
// line is named. Node built-ins only: this ships in the npm package, scripts/ does not.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, posix, resolve, win32 } from "node:path";

import { changeFiles } from "./client-files.js";
import { jetbrains, json, toml, Unreadable } from "./config-text.js";

const DEFAULT_PORT = 9876;
// A clone's or bundle's entry point; two folders up is its install root.
const SERVER_FILE = /[\\/]server[\\/](index|cli|wrapper)\.js$/;
// The same, anywhere in a file's raw text (a JSON-escaped backslash is two), or autodom-server.
const OLD_TEXT = /server[\\/]+(index|cli|wrapper)\.js|autodom-server/i;

const isWin = (platform) => platform === "win32" || platform === "win";
const isMac = (platform) => platform === "darwin" || platform === "mac";
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const baseName = (p) => String(p).split(/[\\/]/).pop();

// Windows environment names are case-insensitive, and a copied env keeps whatever case it had.
function envValue(env, name) {
  const key = Object.keys(env || {}).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

// The folder of an IDE that can use MCP servers, which began with 2025.1. The others beside it are of
// older versions, kept by the IDE's own update, or no IDE's at all.
const hasMcp = (folder) => Number(/^[A-Za-z]+(\d{4})\.\d/.exec(folder)?.[1]) >= 2025;

/**
 * The folder that the variable `name` gives a client in place of its usual one, or null. Only variables
 * that the client's own documentation has: CODEX_HOME (~/.codex), CLAUDE_CONFIG_DIR (~/.claude, and
 * .claude.json goes along), GEMINI_CLI_HOME (the folder that holds .gemini). COPILOT_HOME is for Copilot's
 * command line tool: VS Code's page on skills does not name it.
 */
export function movedTo(env, name, { platform = process.platform, home = homedir() } = {}) {
  const value = envValue(env, name);
  if (!value) return null;
  const p = isWin(platform) ? win32 : posix;
  return p.resolve(/^~(?=$|[\\/])/.test(value) ? p.join(home, value.slice(1)) : value);
}

/**
 * Where each tool keeps its MCP config on `platform` ("darwin" | "win32" | "linux"; "mac" and
 * "win" are accepted too), in the popup's tool order. One JetBrains entry per folder under the
 * JetBrains options root (listed with `readdir`; none when it cannot be read). client: the area of
 * setup it belongs to. legacy: only looked through for old entries; nothing new is written there.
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
        client: "jetbrains",
        ...(hasMcp(ide) ? { ide } : { legacy: true }),
        tool: "JetBrains (Copilot and AI Assistant)",
        file: p.join(root, ide, "options", "McpToolsStoreService.xml"),
        format: "jetbrains-store",
      });
    }
  }

  // variable: the one that can move it; movedBy: the same when it is set, for the user to see why it is this file.
  const at = (variable, usual, ...rest) => {
    const dir = movedTo(env, variable, { platform, home });
    return dir ? { file: p.join(dir, ...rest), variable, movedBy: variable } : { file: p.join(usual, ...rest), variable };
  };
  const all = [
    { client: "claude-code", tool: "Claude Code", ...at("CLAUDE_CONFIG_DIR", home, ".claude.json"), format: "json-claude-code" },
    { client: "claude-desktop", tool: "Claude Desktop", file: p.join(appData, "Claude", "claude_desktop_config.json"), format: "json-mcpServers" },
    { client: "codex", tool: "Codex", ...at("CODEX_HOME", inHome(".codex"), "config.toml"), format: "toml-codex" },
    { client: "cursor", tool: "Cursor", file: inHome(".cursor", "mcp.json"), format: "json-mcpServers" },
    { client: "vscode", legacy: true, tool: "VS Code", file: inHome(".vscode", "mcp.json"), format: "json-mcpServers" },
    { client: "vscode", tool: "VS Code (user)", file: p.join(appData, "Code", "User", "mcp.json"), format: "json-servers" },
    ...jetbrains,
    { client: "copilot-jetbrains", tool: "Copilot (JetBrains)", file: inHome(".config", "github-copilot", "intellij", "mcp.json"), format: "json-servers" },
    { client: "gemini", tool: "Gemini CLI", ...at("GEMINI_CLI_HOME", home, ".gemini", "settings.json"), format: "json-mcpServers" },
    { client: "windsurf", tool: "Windsurf", file: inHome(".codeium", "windsurf", "mcp_config.json"), format: "json-mcpServers" },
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

// ---- the servers in a text ----------------------------------------------------------------------

const keyOf = (format) => (format === "json-servers" ? "servers" : "mcpServers");

// The same entry gives the same text, in whatever order a program writes its keys.
export const canonical = (v) => JSON.stringify(v, (_k, x) => (isObj(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

/**
 * The servers in a settings text: [{ name, scope, command, args, value }]. scope: the project of a
 * ~/.claude.json entry, else null. value: the whole entry. Throws Unreadable.
 */
export function readServers(format, text) {
  if (format === "toml-codex") return toml.servers(text).map(({ name, value }) => ({ name, scope: null, command: value?.command, args: value?.args, value }));
  if (format === "jetbrains-store") {
    return jetbrains.servers(text).map(({ name, value }) => ({ name, scope: null, command: value.transport?.command, args: value.transport?.args, value }));
  }
  const obj = json.parse(text);
  const key = keyOf(format);
  const scopes = [null];
  if (format === "json-claude-code" && isObj(obj.projects)) scopes.push(...Object.keys(obj.projects));
  const out = [];
  for (const scope of scopes) {
    const map = (scope === null ? obj : obj.projects[scope])?.[key];
    if (map === undefined && scope !== null) continue;
    if (map !== undefined && !isObj(map)) {
      if (scope !== null) continue;
      throw new Unreadable(json.lineOf(text, [key]));
    }
    for (const [name, value] of Object.entries(map ?? {})) out.push({ name, scope, command: value?.command, args: value?.args, value });
  }
  return out;
}

// ---- finding ----------------------------------------------------------------------------------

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

export function parsePort(args) {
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

/**
 * The old AutoDOM entries in `locations`: a command or argument naming a server/index.js, cli.js
 * or wrapper.js whose install root (two folders up) is not `appDir` (real paths compared), under a
 * name or path that says autodom, and only in the form `node … <file> …` (runs, "old"). An entry running `autodom` (or
 * `cmd /c autodom`) is never old. `port` is the value after `--port`, else null. Missing files
 * and files that cannot be read are skipped; a file that does not parse goes into `unreadable`
 * (`{ tool, file, error, serversKey }`: error names the line only, serversKey is the JSON key its text uses or null) only when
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
  const entries = [];
  const unreadable = [];
  for (const location of locations) {
    const { tool, file, format } = location;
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
        unreadable.push({ tool, file, error: err instanceof Unreadable ? err.message : "cannot be read", serversKey: serversKeyIn(format, text) });
      }
      continue;
    }
    for (const s of servers) {
      if (runs(s, { root: appDir, realpath, platform }) !== "old") continue;
      entries.push({ tool, file, format, name: s.name, scope: s.scope, oldCommand: s.command, oldArgs: [...(s.args ?? [])], port: parsePort(s.args ?? []) });
    }
  }
  return { entries, unreadable };
}

// One path and nothing else: not a command line that only ends in one (`TOKEN=… node /x/server/index.js`).
// A path may have spaces, but no second path, option or assignment after one.
const isPath = (t) => /^(\/|[A-Za-z]:[\\/]|\\\\)/.test(t) && !/[\r\n"'`$;|&<>]/.test(t) && !/\s([\\/]|[A-Za-z]:[\\/]|-|[^\s\\/]*=)/.test(t);
const isProgram = (t, name) => name.test(t) || (isPath(t) && name.test(baseName(t)));
const NODE = /^node(\.exe)?$/i;
const AUTODOM = /^autodom(\.cmd)?$/i;
// Options of node that take the next argument as their value.
const WITH_VALUE = /^(-r|--require|--import|--loader|--experimental-loader|-C|--conditions)$/;

/**
 * The parts of an entry that setup understands, or null for any other form, such as a shell or `env` in
 * front: those are never changed, and never shown, because a command line can hold secrets.
 *   { form: "autodom", before, rest }          `autodom …`, or `cmd /c autodom …`
 *   { form: "node", before, file, rest }       `[path/]node [options] <file> …`
 * before: how many arguments come before the file or the command's own ones.
 */
function partsOf(command, args) {
  if (isProgram(command, AUTODOM)) return { form: "autodom", before: 0, rest: args };
  if (isProgram(command, /^cmd(\.exe)?$/i) && /^\/c$/i.test(args[0] ?? "") && isProgram(args[1] ?? "", AUTODOM)) return { form: "autodom", before: 2, rest: args.slice(2) };
  if (!isProgram(command, NODE)) return null;
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    if (/^(-e|--eval|-p|--print|-|--)$|^--(eval|print)=/.test(args[i])) return null;
    i += WITH_VALUE.test(args[i]) ? 2 : 1;
  }
  return SERVER_FILE.test(args[i] ?? "") ? { form: "node", before: i, file: args[i], rest: args.slice(i + 1) } : null;
}

/**
 * What a server entry starts: "npm" (the command autodom, or npx with the npm package), "here" (the
 * server in `root`), "old" (the server of another AutoDOM folder), "odd" (an AutoDOM, in a form that
 * setup does not change), or null, which is no AutoDOM. canKeepOptions: node's own options have a place
 * in the new entry; else an old one that has some is odd.
 */
export function runs({ name, command, args = [] }, { root, realpath = realpathSync, platform = process.platform, canKeepOptions = true }) {
  if (typeof command !== "string" || !Array.isArray(args) || !args.every((a) => typeof a === "string")) return null;
  const parts = partsOf(command, args);
  if (parts?.form === "autodom") return "npm";
  const tokens = [command, ...args];
  if (isProgram(command, /^npx(\.cmd)?$/i) && args.find((a) => !a.startsWith("-"))?.match(/^@aswincodes\/autodom(@\S*)?$/i)) return "npm";
  const fold = (p) => (isWin(platform) ? p.toLowerCase() : p);
  if (parts) {
    if (fold(realOr(parts.file.replace(SERVER_FILE, ""), realpath)) === fold(realOr(root, realpath))) return "here";
    if (!/autodom/i.test(name) && !/autodom/i.test(parts.file)) return null;
    return isPath(parts.file) && (canKeepOptions || parts.before === 0) ? "old" : "odd";
  }
  // Somewhere in it: the server's file under a name or path that says autodom, or the command itself.
  const text = tokens.join("\n");
  if (/server[\\/]+(index|cli|wrapper)\.js/i.test(text) && (/autodom/i.test(name) || /autodom/i.test(text))) return "odd";
  return /(^|[\s"'\\/])(autodom(\.cmd)?|autodom-server(@[^\s"']*)?|@aswincodes\/autodom(@[^\s"']*)?)($|[\s"';])/i.test(text) ? "odd" : null;
}

/** Can only the port of this working entry be changed? Not that of `npx`, which is a form of its own. */
export const canSetPort = ({ command, args = [] }) => partsOf(command, args) !== null;

// ---- rewriting --------------------------------------------------------------------------------

/** `launch` with `--port <n>` for a port other than the usual one. */
export const launchOn = ({ command, args }, port) => ({ command, args: port && port !== DEFAULT_PORT ? [...args, "--port", String(port)] : [...args] });

/** How an npm install is started: `autodom` (Windows: `cmd /c autodom`, which npm's .cmd needs). */
export const npmLaunch = (platform) => (isWin(platform) ? { command: "cmd", args: ["/c", "autodom"] } : { command: "autodom", args: [] });

// The entry as the client's own documentation writes it.
function newEntry(format, { command, args }) {
  const start = args.length ? { command, args } : { command };
  return format === "json-mcpServers" ? start : { type: "stdio", ...start };
}

// The text with `old` (an entry of readServers, or null for a new one) starting `launch`.
function withEntry(format, text, { name, scope = null }, old, launch) {
  if (format === "toml-codex") return toml.set(text, name, launch);
  if (format === "jetbrains-store") return jetbrains.setServer(text, name, launch);
  const path = [...(scope === null ? [] : ["projects", scope]), keyOf(format), name];
  if (!isObj(old?.value)) return json.set(text, path, newEntry(format, launch));
  // Only these two: the entry's other fields stay as they are written.
  const next = json.set(text, [...path, "command"], launch.command);
  return launch.args.length ? json.set(next, [...path, "args"], launch.args) : json.remove(next, [...path, "args"]);
}

/** `args` with the port `port`, in the place and the form of the one that is there. */
export function withPort(args, port) {
  const at = args.findIndex((a) => a === "--port" || a.startsWith("--port="));
  if (at < 0) return port === DEFAULT_PORT ? [...args] : [...args, "--port", String(port)];
  return args[at] === "--port" ? [...args.slice(0, at + 1), String(port), ...args.slice(at + 2)] : args.with(at, `--port=${port}`);
}

// What an entry starts after the change. One that works (entry.works) keeps its command and gets the port
// that was asked for. An old one starts this AutoDOM with all its arguments for the server; where that is
// `node <file>`, the user's own node and its options stay too.
function repointed(entry, launch) {
  let next = { command: entry.oldCommand, args: entry.oldArgs };
  if (!entry.works) {
    const parts = partsOf(entry.oldCommand, entry.oldArgs);
    if (parts?.form !== "node" || !isPath(parts.file)) throw new Error(`${entry.name} in ${entry.file} is started in a way setup does not change`);
    next = launch.command === "node" ? { command: entry.oldCommand, args: [...entry.oldArgs.slice(0, parts.before), ...launch.args, ...parts.rest] } : { command: launch.command, args: [...launch.args, ...parts.rest] };
  }
  return entry.askedPort ? { ...next, args: withPort(next.args, entry.askedPort) } : next;
}

/**
 * The change of an old entry in words. Arguments can hold secrets: options are named without their
 * values, and only the port is shown.
 */
export function describeChange(entry, launch) {
  const before = parsePort(entry.oldArgs) ?? DEFAULT_PORT;
  const port = entry.askedPort && entry.askedPort !== before ? `port from ${before} to ${entry.askedPort}` : null;
  if (entry.works) return `"${entry.name}": ${port}`;
  const { file, before: options, rest } = partsOf(entry.oldCommand, entry.oldArgs);
  const from = `the AutoDOM in ${file.replace(SERVER_FILE, "")}`;
  const to = launch.command === "node" ? "the one here" : "the command autodom";
  const names = options ? ["node's own options"] : [];
  let more = 0;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--port") i++;
    else if (rest[i].startsWith("--port=")) continue;
    else if (/^--[A-Za-z]/.test(rest[i])) names.push(rest[i].split("=")[0]);
    else if (/^-[A-Za-z]$/.test(rest[i])) names.push(rest[i]);
    else more++;
  }
  const keeps = [...names, ...(before !== DEFAULT_PORT && !port ? [`port ${before}`] : []), ...(more ? [`${more} more argument${more === 1 ? "" : "s"}`] : [])];
  return `"${entry.name}": from ${from} to ${to}${keeps.length ? `, keeps ${keeps.join(", ")}` : ""}${port ? `, ${port}` : ""}`;
}

function withoutEntry(format, text, name) {
  if (format === "toml-codex") return toml.remove(text, name);
  if (format === "jetbrains-store") return jetbrains.removeServer(text, name);
  return json.remove(text, [keyOf(format), name]);
}

// JetBrains keeps a second file beside the store: which servers AI Assistant may use.
export const aiFile = ({ file, format }) => (format === "jetbrains-store" ? join(dirname(file), "llm.mcpServers.xml") : null);

/**
 * The changes (client-files.js) that make `name` in `location` start `launch`. An entry that is there
 * keeps its other fields; with `replace` it goes first, for one that belonged to something else.
 */
export function entryChange(location, { name, launch, replace = false }) {
  const { file, format } = location;
  const edit = (text) => {
    const base = replace && text !== null ? withoutEntry(format, text, name) : text;
    const old = base === null ? null : readServers(format, base).find((s) => s.name === name && s.scope === null);
    return withEntry(format, base, { name }, old, launch);
  };
  const ai = aiFile(location);
  return [{ file, edit }, ...(ai ? [{ file: ai, edit: (text) => jetbrains.enable(text, name) }] : [])];
}

/**
 * The change that takes `name` out of `location`. created: setup made the file, so it goes when
 * nothing else is in it.
 */
export function entryRemoval({ file, format }, { name, created }) {
  return {
    file,
    edit: (text) => {
      if (text === null) return null;
      const rest = withoutEntry(format, text, name);
      return created && isEmpty(format, rest) ? null : rest;
    },
  };
}

// Nothing but the frame that setup itself writes?
function isEmpty(format, text) {
  if (format === "toml-codex") return text.trim() === "";
  if (format === "jetbrains-store") return jetbrains.servers(text).length === 0 && withoutSpace(text) === withoutSpace(jetbrains.removeServer(jetbrains.setServer(null, "x", { command: "x" }), "x"));
  const obj = json.parse(text);
  const keys = Object.keys(obj);
  return keys.length === 0 || (keys.length === 1 && isObj(obj[keyOf(format)]) && Object.keys(obj[keyOf(format)]).length === 0);
}
const withoutSpace = (text) => text.replace(/\s+/g, "");

/** The same for the list of AI Assistant. */
export function aiRemoval(file, { name, created }) {
  const frame = withoutSpace(jetbrains.disable(jetbrains.enable(null, name), name));
  return {
    file,
    edit: (text) => {
      if (text === null) return null;
      const rest = jetbrains.disable(text, name);
      return created && withoutSpace(rest) === frame ? null : rest;
    },
  };
}

/**
 * Rewrites one entry found by findOldEntries to `launch` (default: the npm install's command), keeping
 * its port, its other fields and every other entry. Returns { backup }. Throws, leaving the file as it
 * was, when the entry is gone or changed, or any step fails.
 */
export function rewriteEntry(entry, { platform = process.platform, launch = npmLaunch(platform), ...io } = {}) {
  const [{ backup }] = changeFiles([{ file: entry.file, edit: (text) => rewritten(entry, text, launch) }], io);
  return { backup };
}

export function rewritten(entry, text, launch) {
  const now = text === null ? null : readServers(entry.format, text).find((s) => s.name === entry.name && s.scope === entry.scope);
  if (!now) throw new Error(`${entry.name} is no longer in ${entry.file}`);
  if (JSON.stringify([now.command, now.args ?? []]) !== JSON.stringify([entry.oldCommand, entry.oldArgs])) {
    throw new Error(`${entry.name} in ${entry.file} changed since it was read`);
  }
  return withEntry(entry.format, text, entry, now, repointed(entry, launch));
}
