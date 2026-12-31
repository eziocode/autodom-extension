// AutoDOM — on-disk store for workflows, exports and the audit log.
//
// Everything lives under ~/.autodom (override with AUTODOM_HOME):
//   workflows/<id>.json     mirror of every saved workflow, so routines can
//                           be reviewed, diffed and checked into git
//   exports/<file>          default target of workflow_export { save: true }
//   audit/YYYY-MM-DD.jsonl  append-only log of tool calls and approval
//                           decisions (one JSON object per line)
//   logs/tool-errors.log    failed tool calls (what the popup's Logs tab shows)
//   scripts/<id>.json       saved Code Mode scripts (run_code {script}); the
//                           server is their only copy
//   runs/<runId>.json       run records of run_code scripts (call log,
//                           status, logs, result preview); newest 50 kept
//   runs/<runId>.replay.json  while a script is paused: its code, input and
//                           call outcomes, so it can be resumed by replay;
//                           deleted as soon as the run ends

import { promises as fs, createReadStream } from "fs";
import { createInterface } from "node:readline";
import { homedir } from "os";
import { basename, dirname, extname, isAbsolute, join, resolve } from "path";
import { allowedFolders, readableFile, writeUserFile } from "./file-access.js";
import { redactParams, redactToolCall } from "./redact.js";

export { redactParams };

export function autodomHome(env = process.env) {
  return env.AUTODOM_HOME ? resolve(env.AUTODOM_HOME) : join(homedir(), ".autodom");
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const EXPORT_EXTENSIONS = new Set([".ts", ".js", ".md", ".json"]);

export async function saveWorkflowFile(workflow, home = autodomHome()) {
  if (!workflow || !SAFE_ID.test(String(workflow.id || ""))) {
    throw new Error("workflow.id must be 1-80 characters of A-Z, a-z, 0-9, _ or -");
  }
  const dir = join(home, "workflows");
  await fs.mkdir(dir, { recursive: true });
  const file = join(dir, `${workflow.id}.json`);
  const { lastRun, ...rest } = workflow;
  await fs.writeFile(file, JSON.stringify(rest, null, 2) + "\n", "utf8");
  return file;
}

export async function deleteWorkflowFile(id, home = autodomHome()) {
  if (!SAFE_ID.test(String(id || ""))) return false;
  try {
    await fs.unlink(join(home, "workflows", `${id}.json`));
    return true;
  } catch {
    return false;
  }
}

// ─── Saved Code Mode scripts ─────────────────────────────────

function scriptFile(id, home) {
  if (!SAFE_ID.test(String(id || ""))) {
    throw new Error("script id must be 1-80 characters of A-Z, a-z, 0-9, _ or -");
  }
  return join(home, "scripts", `${id}.json`);
}

export async function saveScriptFile(script, home = autodomHome()) {
  const file = scriptFile(script?.id, home);
  await fs.mkdir(dirname(file), { recursive: true });
  // Write then rename so a crash never leaves half a script behind.
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(script, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  await fs.rename(tmp, file);
  return file;
}

/** The saved script, or null when there is none with that id. */
export async function readScriptFile(id, home = autodomHome()) {
  let file;
  try {
    file = scriptFile(id, home);
  } catch {
    return null;
  }
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

export async function listScriptFiles(home = autodomHome()) {
  const dir = join(home, "scripts");
  let names;
  try {
    names = (await fs.readdir(dir)).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    try {
      out.push(JSON.parse(await fs.readFile(join(dir, name), "utf8")));
    } catch {
      // A hand-edited file that no longer parses is skipped, not fatal.
    }
  }
  return out.sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id)));
}

export async function deleteScriptFile(id, home = autodomHome()) {
  try {
    await fs.unlink(scriptFile(id, home));
    return true;
  } catch {
    return false;
  }
}

// ─── Code Mode run records ───────────────────────────────────

export const CODE_RUNS_KEEP = 50;
const RUN_ID = /^code_[a-z0-9]{1,20}_[a-z0-9]{1,20}$/;

export const isCodeRunId = (id) => RUN_ID.test(String(id || ""));

function codeRunFile(runId, home) {
  if (!isCodeRunId(runId)) throw new Error(`Not a run_code run id: ${runId}`);
  return join(home, "runs", `${runId}.json`);
}

export async function saveCodeRun(record, home = autodomHome()) {
  const file = codeRunFile(record?.runId, home);
  await fs.mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600 });
  await fs.rename(tmp, file);
  return file;
}

function codeRunReplayFile(runId, home) {
  if (!isCodeRunId(runId)) throw new Error(`Not a run_code run id: ${runId}`);
  return join(home, "runs", `${runId}.replay.json`);
}

/** A run that turned out to be one of which nothing is kept. */
export async function deleteCodeRun(runId, home = autodomHome()) {
  await deleteCodeRunReplay(runId, home);
  await fs.rm(codeRunFile(runId, home), { force: true });
}

/** Replay state of a paused run (holds the unredacted input and call results). */
export async function saveCodeRunReplay(runId, replay, home = autodomHome()) {
  const file = codeRunReplayFile(runId, home);
  await fs.mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(replay), { encoding: "utf8", mode: 0o600 });
  await fs.rename(tmp, file);
  return file;
}

export async function readCodeRunReplay(runId, home = autodomHome()) {
  if (!isCodeRunId(runId)) return null;
  try {
    return JSON.parse(await fs.readFile(codeRunReplayFile(runId, home), "utf8"));
  } catch (err) {
    if (err.code === "ENOENT" || err instanceof SyntaxError) return null;
    throw err;
  }
}

/** The same, but throws when it is still there. */
export async function dropCodeRunReplay(runId, home = autodomHome()) {
  await fs.rm(codeRunReplayFile(runId, home), { force: true });
}
export async function hasCodeRun(runId, home = autodomHome()) {
  return fs.access(codeRunFile(runId, home)).then(() => true, () => false);
}
export async function deleteCodeRunReplay(runId, home = autodomHome()) {
  try {
    await fs.unlink(codeRunReplayFile(runId, home));
    return true;
  } catch {
    return false;
  }
}

/** The run record, or null when there is none with that id. */
export async function readCodeRun(runId, home = autodomHome()) {
  if (!isCodeRunId(runId)) return null;
  try {
    return JSON.parse(await fs.readFile(codeRunFile(runId, home), "utf8"));
  } catch (err) {
    if (err.code === "ENOENT" || err instanceof SyntaxError) return null;
    throw err;
  }
}

async function codeRunIds(home) {
  try {
    return (await fs.readdir(join(home, "runs")))
      .filter((f) => f.endsWith(".json"))
      .map((f) => f.slice(0, -5))
      .filter(isCodeRunId)
      .sort()
      .reverse(); // ids sort by start time; newest first
  } catch {
    return [];
  }
}

/** Newest first. Each record is returned whole; callers trim it. */
export async function listCodeRuns({ limit = 20, scriptId } = {}, home = autodomHome()) {
  const max = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 20)));
  const out = [];
  for (const id of await codeRunIds(home)) {
    if (out.length >= max) break;
    const r = await readCodeRun(id, home).catch(() => null);
    if (!r || (scriptId && r.scriptId !== scriptId)) continue;
    out.push(r);
  }
  return out;
}

/**
 * Delete the oldest finished records beyond `keep`. Running and paused
 * runs are never deleted here. Returns how many were removed.
 */
export async function pruneCodeRuns(keep = CODE_RUNS_KEEP, { isLive = () => false } = {}, home = autodomHome()) {
  const ids = await codeRunIds(home);
  let removed = 0;
  for (const id of ids.slice(Math.max(0, keep))) {
    if (isLive(id)) continue;
    try {
      await fs.unlink(codeRunFile(id, home));
      removed++;
    } catch {
      // Already gone.
    }
    await deleteCodeRunReplay(id, home);
  }
  return removed;
}

const ROUTINE_MAX_BYTES = 5 * 1024 * 1024;

export async function readRoutineFile(path, folders = allowedFolders()) {
  const ext = extname(String(path || "")).toLowerCase();
  if (ext !== ".json" && ext !== ".md") {
    throw new Error("Workflow files must be .json or .md (Markdown routine)");
  }
  const file = await readableFile(resolve(String(path)), folders);
  if ((await fs.stat(file)).size > ROUTINE_MAX_BYTES) throw new Error("Workflow files can be 5 MB at most");
  return fs.readFile(file, "utf8");
}

// Writes an export. Without `path` it goes to ~/.autodom/exports/<filename>, where
// the latest one wins. An explicit path must end in an export extension, be in an
// allowed folder (file-access.js) that exists, and is replaced only with overwrite.
export async function writeExport({ filename, content, path, overwrite = false }, home = autodomHome(), folders = allowedFolders()) {
  if (path) {
    const target = resolve(path);
    if (!EXPORT_EXTENSIONS.has(extname(target).toLowerCase())) {
      throw new Error(`Export path must end in one of: ${[...EXPORT_EXTENSIONS].join(", ")}`);
    }
    await fs.access(dirname(target));
    return writeUserFile(target, String(content), folders, { overwrite });
  }
  const dir = join(home, "exports");
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  return writeUserFile(join(dir, basename(String(filename || "workflow.md"))), String(content), [dir], { overwrite: true });
}

// ─── Audit log ───────────────────────────────────────────────
export function auditFileFor(date, home = autodomHome()) {
  const d = date instanceof Date ? date : new Date(date || Date.now());
  return join(home, "audit", `${d.toISOString().slice(0, 10)}.jsonl`);
}

// Logs say what was done on which site: readable by this user only.
async function appendPrivate(file, text) {
  await fs.mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await fs.appendFile(file, text, { encoding: "utf8", mode: 0o600 });
}

export async function appendAudit(entry, home = autodomHome()) {
  const now = new Date();
  const safe = redactToolCall(entry.tool, entry.params, entry.error);
  const line = JSON.stringify({ ts: now.toISOString(), ...entry, ...safe });
  await appendPrivate(auditFileFor(now, home), line + "\n");
}

// Files written before the logs were private: close them to other users. What
// they hold is not changed. Missing files are fine; Windows has no such modes.
export async function secureAudit(home = autodomHome()) {
  const dir = join(home, "audit");
  await fs.chmod(dir, 0o700).catch(() => {});
  for (const name of await fs.readdir(dir).catch(() => [])) {
    if (AUDIT_FILE.test(name)) await fs.chmod(join(dir, name), 0o600).catch(() => {});
  }
}

// ─── Tool error log (<home>/logs/tool-errors.log) ────────────
// Callers pass text that is already redacted. At 1 MiB the file becomes
// tool-errors.log.1, replacing the one before it.
const TOOL_ERROR_LOG_MAX_BYTES = 1024 * 1024;

export function toolErrorLogFile(home = autodomHome()) {
  return join(home, "logs", "tool-errors.log");
}

/** The current log and the rotated one. */
export function toolErrorLogFiles(home = autodomHome()) {
  const file = toolErrorLogFile(home);
  return [file, `${file}.1`];
}

export async function appendToolError(text, home = autodomHome()) {
  const [file, old] = toolErrorLogFiles(home);
  const size = await fs.stat(file).then((s) => s.size, () => 0);
  // Another bridge may rotate at the same moment; the loser just appends.
  if (size >= TOOL_ERROR_LOG_MAX_BYTES) await fs.rename(file, old).catch(() => {});
  await appendPrivate(file, text);
}

// Daily audit files older than the retention window are deleted.
// AUTODOM_AUDIT_RETENTION_DAYS=<n> sets the window; 0 keeps them forever;
// anything that is not a whole number >= 0 falls back to the default.
export const AUDIT_RETENTION_DAYS_DEFAULT = 90;
const AUDIT_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

export function auditRetentionDays(env = process.env) {
  const raw = String(env.AUTODOM_AUDIT_RETENTION_DAYS ?? "").trim();
  return /^\d+$/.test(raw) ? Number(raw) : AUDIT_RETENTION_DAYS_DEFAULT;
}

/** Delete YYYY-MM-DD.jsonl files dated more than `days` days before `now`
 *  (UTC, like auditFileFor). Returns the names it removed. */
export async function pruneAudit({ days = auditRetentionDays(), now = Date.now() } = {}, home = autodomHome()) {
  if (!(days > 0)) return [];
  const dir = join(home, "audit");
  let names;
  try {
    names = await fs.readdir(dir);
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  const cutoff = new Date(now - days * 86_400_000).toISOString().slice(0, 10);
  const removed = [];
  for (const name of names.sort()) {
    const m = AUDIT_FILE.exec(name);
    if (!m || m[1] >= cutoff) continue;
    try {
      await fs.unlink(join(dir, name));
      removed.push(name);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err; // another bridge got there first
    }
  }
  return removed;
}

async function* auditEntries(file, onOpen = () => {}) {
  const stream = createReadStream(file, { encoding: "utf8" });
  stream.once("open", onOpen);
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (e && typeof e === "object" && !Array.isArray(e)) yield e;
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  } finally {
    lines.close();
    stream.destroy();
  }
}

// visible(session): may the reader see the lines of this session? The others are
// only counted (otherSessionEntries).
export async function queryAudit({ date, tool, decision, domain, limit = 100, visible } = {}, home = autodomHome()) {
  const file = auditFileFor(date || Date.now(), home);
  const max = Math.max(1, Math.min(1000, Math.trunc(Number(limit) || 100)));
  // Asked about together, before the reading: each may take a moment.
  const readable = new Map([[undefined, true]]);
  if (visible) {
    const seen = new Set();
    for await (const e of auditEntries(file)) seen.add(e.session);
    await Promise.all([...seen].map(async (session) => readable.set(session, await visible(session))));
  }
  // Stream the log and retain only the newest matching entries, even when
  // a long-running bridge has written a large daily audit file.
  const entries = [];
  let total = 0;
  let hidden = 0;
  let found = false;
  for await (const e of auditEntries(file, () => (found = true))) {
    if (tool && e.tool !== tool) continue;
    if (decision && e.decision !== decision) continue;
    if (domain && !String(e.domain || "").includes(domain)) continue;
    // One that came since is not known about.
    if (visible && !readable.get(e.session)) {
      hidden += 1;
      continue;
    }
    entries[total % max] = e;
    total += 1;
  }
  if (!found) return { file, entries: [] };
  const newest = [];
  for (let i = 0; i < Math.min(total, max); i += 1) {
    newest.push(entries[(total - 1 - i) % max]);
  }
  return { file, total, ...(hidden ? { otherSessionEntries: hidden } : {}), entries: newest };
}
