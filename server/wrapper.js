#!/usr/bin/env node

/**
 * AutoDOM Wire-Logging Wrapper
 *
 * Sits between the IDE (stdin/stdout) and the real index.js server process,
 * logging every byte that flows through the MCP stdio transport.
 *
 * Usage (replace the MCP config command):
 *   "command": "node",
 *   "args": ["/path/to/autodom-extension/server/wrapper.js"]
 *
 * Logs are written to ~/.autodom/logs/wire-<pid>.log, readable by you only.
 */

import { LOG_ENDS, showsIncognito } from "./incognito.js";
import { spawn } from "child_process";
import { createWriteStream, mkdirSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { autodomHome } from "./automation-store.js";
import { openOwnLog } from "./link-auth.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const serverScript = join(__dirname, "index.js");

const logDir = join(autodomHome(), "logs");
mkdirSync(logDir, { recursive: true, mode: 0o700 });
const logFd = openOwnLog(join(logDir, `wire-${process.pid}.log`));
if (logFd === null) {
  process.stderr.write(`Cannot write to ${logDir}\n`);
  process.exit(1);
}
const log = createWriteStream(null, { fd: logFd });

function ts() {
  return new Date().toISOString();
}

let over = false; // see incognito.js
// Whole messages only: a part of one does not say what it is.
const begun = new Map(); // direction → the message that has not ended yet
function logLine(direction, data) {
  if (over) return;
  const parts = Buffer.concat([begun.get(direction) ?? Buffer.alloc(0), data]);
  const end = parts.lastIndexOf(10) + 1;
  begun.set(direction, parts.subarray(end));
  for (const line of parts.subarray(0, end).toString("utf8").split("\n")) if (line.trim()) logMessage(direction, line);
}
function logMessage(direction, text) {
  if (over) return;
  if (showsIncognito(text)) {
    over = true;
    log.write(`[${ts()}] ${LOG_ENDS}\n`);
    return;
  }
  const preview = text.length > 2000 ? text.slice(0, 2000) + `... [${text.length} bytes total]` : text;
  log.write(`[${ts()}] ${direction} (${Buffer.byteLength(text)} bytes):\n${preview}\n---\n`);
}

log.write(`\n${"=".repeat(70)}\n`);
log.write(`[${ts()}] Wrapper started PID=${process.pid}\n`);
log.write(`[${ts()}] Server script: ${serverScript}\n`);
log.write(`[${ts()}] Node: ${process.version}\n`);
log.write(`[${ts()}] Parent PID: ${process.ppid}\n`);
log.write(`[${ts()}] stdin isTTY=${process.stdin.isTTY} readable=${process.stdin.readable}\n`);
log.write(`[${ts()}] stdout isTTY=${process.stdout.isTTY} writable=${process.stdout.writable}\n`);
log.write(`${"=".repeat(70)}\n\n`);

// Pass through any extra args (like --port)
const extraArgs = process.argv.slice(2);

const child = spawn(process.execPath, [serverScript, ...extraArgs], {
  stdio: ["pipe", "pipe", "pipe"],
  env: process.env,
});

log.write(`[${ts()}] Spawned child PID=${child.pid}\n\n`);

// IDE -> stdin -> child
process.stdin.on("data", (chunk) => {
  logLine("IDE ──► SERVER (stdin)", chunk);
  child.stdin.write(chunk);
});

process.stdin.on("end", () => {
  log.write(`[${ts()}] IDE stdin END\n`);
  child.stdin.end();
});

process.stdin.on("close", () => {
  log.write(`[${ts()}] IDE stdin CLOSE\n`);
});

process.stdin.on("error", (err) => {
  log.write(`[${ts()}] IDE stdin ERROR: ${err.message}\n`);
});

// child stdout -> IDE
child.stdout.on("data", (chunk) => {
  logLine("SERVER ──► IDE (stdout)", chunk);
  process.stdout.write(chunk);
});

child.stdout.on("end", () => {
  log.write(`[${ts()}] Child stdout END\n`);
});

child.stdout.on("close", () => {
  log.write(`[${ts()}] Child stdout CLOSE\n`);
});

// child stderr -> pass through to IDE stderr (MCP SDK diagnostics)
child.stderr.on("data", (chunk) => {
  log.write(`[${ts()}] STDERR: ${chunk.toString("utf8")}`);
  process.stderr.write(chunk);
});

child.stderr.on("close", () => {
  log.write(`[${ts()}] Child stderr CLOSE\n`);
});

// Process lifecycle
child.on("error", (err) => {
  log.write(`[${ts()}] Child spawn ERROR: ${err.message}\n`);
  process.stderr.write(`[AutoDOM wrapper] Child error: ${err.message}\n`);
});

child.on("exit", (code, signal) => {
  log.write(`[${ts()}] Child EXIT code=${code} signal=${signal}\n`);
  log.write(`[${ts()}] Wrapper exiting\n`);
  log.end();
  process.exit(code ?? 1);
});

process.on("SIGINT", () => {
  log.write(`[${ts()}] Wrapper got SIGINT, forwarding\n`);
  child.kill("SIGINT");
});

process.on("SIGTERM", () => {
  log.write(`[${ts()}] Wrapper got SIGTERM, forwarding\n`);
  child.kill("SIGTERM");
});

process.stdout.on("error", (err) => {
  log.write(`[${ts()}] Wrapper stdout ERROR: ${err.code} ${err.message}\n`);
  if (err.code === "EPIPE") {
    log.write(`[${ts()}] IDE closed stdout read end, killing child\n`);
    child.kill("SIGTERM");
  }
});

process.on("exit", (code) => {
  log.write(`[${ts()}] Wrapper process EXIT code=${code}\n`);
});
