#!/usr/bin/env node

/**
 * AutoDOM native-messaging helper ("com.autodom.bridge").
 *
 * Lets the extension's Bridge check / Fix inspect and repair the local
 * bridge without a terminal: list every AutoDOM server process, reap
 * orphans and zombies (policy in bridge-reaper.js), and start a fresh
 * detached `index.js --bridge-only` primary when none is alive.
 *
 * Chrome launches this through the wrapper that setup.sh / setup.ps1
 * generate (native-host.sh / native-host.bat, absolute node path baked in)
 * (Firefox too) and talks to it with the native-messaging framing: 4-byte little-endian
 * length + UTF-8 JSON, both directions.
 *
 * Requests:  { cmd: "version" | "browser" | "status" | "flush" | "restart" | "link-token", port?, upgrade? }
 *            browser: the name of the browser that launched the helper, or null.
 *            link-token (+ port, challenge, mine): the proofs for a link between the extension that
 *            started the helper and the server on that port (link-auth.js): `proof` answers the
 *            server's challenge, `expect` is what the server has to answer to `mine`. Firefox does
 *            not tell the helper the extension's origin, only its ID: there it comes along (+ origin).
 *            upgrade:true also restarts bridges that run older code than the
 *            installed server and cannot restart themselves (pre-5.4.0).
 *
 * CLI (setup scripts, debugging):
 *   node native-host.js --cli status|flush|restart|version [--port N] [--upgrade]
 */

import { execFile, spawn } from "child_process";
import { closeSync, promises as fs, readFileSync, writeSync } from "fs";
import net from "net";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { promisify } from "util";
import {
  DEFAULT_PORT,
  decideLegacyRestart,
  decideReap,
  parseEtime,
  portFromCommand,
} from "./bridge-reaper.js";
import { appDir, ownedInstall, readInstallRecord } from "./app-home.js";
import { isFirefoxOrigin, linkProof, openOwnLog, readBridgeSecret } from "./link-auth.js";
import { detectBrowserName } from "./browser-name.js";
import {
  bridgeLockPath as lockPath,
  readBridgeLock as readLock,
  openBridge,
  queryBridgeStatus,
} from "./bridge-client.js";
import { FIREFOX_EXTENSION_ID } from "./native-host-install.js";

const execFileAsync = promisify(execFile);
const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const INDEX_JS = join(SERVER_DIR, "index.js");
const VERSION = JSON.parse(
  readFileSync(join(SERVER_DIR, "package.json"), "utf8"),
).version;
const HOST_NAME = "com.autodom.bridge";
const SCAN_PORTS = [9876, 9877, 9878, 9879, 9880];
const NUDGE_WAIT_MS = 4000;
const KILL_GRACE_MS = 1500;
const LOG_PATH = join(tmpdir(), "autodom-native-host.log");
const IS_WIN = process.platform === "win32";

function log(msg) {
  const fd = openOwnLog(LOG_PATH);
  if (fd === null) return;
  try {
    writeSync(fd, `[${new Date().toISOString()}] ${msg}\n`);
  } catch {}
  closeSync(fd);
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function isAlive(pid) {
  if (!(pid > 0)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

function isAutodomBridge(command) {
  const cmd = command || "";
  if (!/index\.js/.test(cmd)) return false;
  if (/native-host\.js/.test(cmd)) return false;
  // Launcher wrappers (`disclaimer --pgroup -- node …/index.js`, `env --`)
  // carry the bridge command line but are not the bridge; their child is.
  if (/\s--\s.*index\.js/.test(cmd)) return false;
  return cmd.includes(INDEX_JS) || /autodom/i.test(cmd);
}

// ─── Process discovery ───────────────────────────────────────

async function listProcessesPosix() {
  // One `ps` call for the whole table; filtering in JS is cheaper and more
  // portable than pgrep + per-pid ps.
  const { stdout } = await execFileAsync(
    "ps",
    ["-axo", "pid=,ppid=,etime=,command="],
    { maxBuffer: 16 * 1024 * 1024 },
  );
  const rows = [];
  for (const line of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!m) continue;
    rows.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      ageMs: parseEtime(m[3]),
      command: m[4],
    });
  }
  return rows;
}

async function listProcessesWindows() {
  const ps =
    "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | " +
    "Select-Object ProcessId,ParentProcessId,CommandLine," +
    "@{n='AgeMs';e={[int64]((Get-Date)-$_.CreationDate).TotalMilliseconds}} | " +
    "ConvertTo-Json -Compress";
  const { stdout } = await execFileAsync(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-Command", ps],
    { maxBuffer: 16 * 1024 * 1024 },
  );
  const parsed = stdout.trim() ? JSON.parse(stdout) : [];
  return (Array.isArray(parsed) ? parsed : [parsed]).map((p) => ({
    pid: p.ProcessId,
    ppid: p.ParentProcessId,
    ageMs: p.AgeMs ?? null,
    command: p.CommandLine || "",
  }));
}

async function listBridges() {
  const rows = IS_WIN ? await listProcessesWindows() : await listProcessesPosix();
  return rows
    .filter((r) => r.pid !== process.pid && isAutodomBridge(r.command))
    .map((r) => ({
      ...r,
      port: portFromCommand(r.command),
      bridgeOnly: r.command.includes("--bridge-only"),
      parentAlive: r.ppid > 1 && isAlive(r.ppid),
    }));
}

// pid that owns the LISTEN socket on a port, or null.
async function listenerPid(port) {
  try {
    if (IS_WIN) {
      const { stdout } = await execFileAsync("powershell", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`,
      ]);
      return Number.parseInt(stdout.trim(), 10) || null;
    }
    const { stdout } = await execFileAsync("lsof", [
      `-tiTCP:${port}`,
      "-sTCP:LISTEN",
    ]);
    return Number.parseInt(stdout.split("\n")[0], 10) || null;
  } catch {
    return null;
  }
}

function isPortListening(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: "127.0.0.1", port });
    const done = (ok) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

async function scan() {
  const bridges = await listBridges();
  const ports = new Set([...SCAN_PORTS, ...bridges.map((b) => b.port)]);
  const locks = {};
  const primaries = {};
  const listeners = {};
  const ports_ = {};
  const versions = {}; // pid → running server version (as the bridge reports it)
  const statuses = {};
  await Promise.all(
    [...ports].map(async (port) => {
      const [lock, listening, owner] = await Promise.all([
        readLock(port),
        isPortListening(port),
        listenerPid(port),
      ]);
      if (owner) listeners[port] = owner;
      let status = null;
      if (lock?.pid) {
        locks[port] = { pid: lock.pid, alive: isAlive(lock.pid) };
        if (locks[port].alive && lock.token && listening) {
          status = await queryBridgeStatus(port, lock.token);
          if (status?.role === "primary") {
            primaries[port] = {
              pid: status.pid,
              proxies: (status.proxies || []).map((p) => p.pid),
            };
            statuses[port] = status;
            if (status.version) versions[status.pid] = status.version;
            for (const p of status.proxies || []) {
              if (p.pid && p.version) versions[p.pid] = p.version;
            }
          }
        }
      }
      ports_[port] = {
        listening,
        lockPid: lock?.pid ?? null,
        lockAlive: locks[port]?.alive ?? false,
        listenerPid: owner,
        status,
      };
    }),
  );
  return { bridges, locks, primaries, listeners, ports: ports_, versions, statuses };
}

function summarize(snapshot, verdict) {
  const byPid = new Map();
  for (const k of ["keep", "nudge", "kill"]) {
    for (const v of verdict[k]) byPid.set(v.pid, { action: k, reason: v.reason });
  }
  return {
    diskVersion: VERSION,
    legacyStale: decideLegacyRestart({
      bridges: snapshot.bridges,
      versions: snapshot.versions || {},
      statuses: snapshot.statuses || {},
      diskVersion: VERSION,
    }),
    bridges: snapshot.bridges.map((b) => ({
      pid: b.pid,
      version: (snapshot.versions || {})[b.pid] || null,
      ppid: b.ppid,
      port: b.port,
      ageMs: b.ageMs,
      parentAlive: b.parentAlive,
      bridgeOnly: b.bridgeOnly,
      primary: snapshot.primaries[b.port]?.pid === b.pid,
      joined: (snapshot.primaries[b.port]?.proxies || []).includes(b.pid),
      verdict: byPid.get(b.pid) || null,
    })),
    ports: Object.fromEntries(
      Object.entries(snapshot.ports).filter(
        ([, p]) => p.listening || p.lockPid,
      ),
    ),
    staleLocks: verdict.staleLocks,
  };
}

// ─── Actions ─────────────────────────────────────────────────

async function killPid(pid) {
  // Re-verify right before signalling: pids can be recycled between the
  // scan and now, and we must never touch a non-AutoDOM process.
  const fresh = (await listBridges()).find((b) => b.pid === pid);
  if (!fresh) return { pid, killed: false, note: "gone or not an AutoDOM bridge" };
  try {
    process.kill(pid, "SIGTERM");
  } catch {}
  const deadline = Date.now() + KILL_GRACE_MS;
  while (Date.now() < deadline && isAlive(pid)) await delay(100);
  if (isAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
    await delay(300);
  }
  return { pid, killed: !isAlive(pid) };
}

async function applyVerdict(verdict) {
  const results = [];
  for (const k of verdict.kill) {
    const r = await killPid(k.pid);
    log(`kill pid=${k.pid} port=${k.port} (${k.reason}) → ${r.killed}`);
    results.push({ ...k, ...r });
  }
  for (const port of verdict.staleLocks) {
    await fs.rm(lockPath(port), { force: true }).catch(() => {});
    log(`removed stale lock for port ${port}`);
  }
  return results;
}

// Restart bridges that run older code than what is installed and cannot
// restart themselves. Stopping one of these drops an IDE's MCP connection
// (the IDE owns the process), so this runs only when asked for.
async function upgradeLegacy(port) {
  const snap = await scan();
  const targets = decideLegacyRestart({
    bridges: snap.bridges.filter((b) => !port || b.port === port),
    versions: snap.versions,
    statuses: snap.statuses,
    diskVersion: VERSION,
  });
  // The primary last, so proxies are not left electing a new (old) primary.
  const primaryPids = new Set(Object.values(snap.primaries).map((p) => p.pid));
  targets.sort((a, b) => Number(primaryPids.has(a.pid)) - Number(primaryPids.has(b.pid)));
  const restarted = [];
  for (const t of targets) {
    const r = await killPid(t.pid);
    log(`upgrade-restart pid=${t.pid} port=${t.port} (${t.reason}) → ${r.killed}`);
    if (r.killed) restarted.push({ ...t, ...r });
  }
  // Bridges that can restart themselves just need telling.
  for (const [p, status] of Object.entries(snap.statuses || {})) {
    if (port && Number(p) !== port) continue;
    const lock = await readLock(Number(p));
    if (status?.staleOnDisk && lock?.token && isAlive(status.pid)) {
      sendRestartStale(Number(p), lock.token);
    }
  }
  return restarted;
}

// Fire-and-forget RESTART_STALE to a primary that supports it.
function sendRestartStale(port, token) {
  try {
    const ws = openBridge(port, token);
    const done = () => {
      try {
        ws.terminate();
      } catch {}
    };
    ws.on("open", () => {
      ws.send(JSON.stringify({ type: "RESTART_STALE", id: "native-host" }));
      setTimeout(done, 1000);
    });
    ws.on("error", done);
  } catch {}
}

async function flush(port, { upgrade = false } = {}) {
  const restarted = upgrade ? await upgradeLegacy(port) : [];
  if (restarted.length) await delay(500);
  const scope = (v) => (port ? v.port === port : true);
  let snap = await scan();
  let verdict = decideReap(snap);
  verdict = {
    keep: verdict.keep.filter(scope),
    nudge: verdict.nudge.filter(scope),
    kill: verdict.kill.filter(scope),
    staleLocks: verdict.staleLocks.filter((p) => !port || p === port),
  };
  const killed = await applyVerdict(verdict);
  const nudged = [];

  if (verdict.nudge.length) {
    for (const n of verdict.nudge) {
      if (!IS_WIN) {
        try {
          process.kill(n.pid, "SIGUSR2");
        } catch {}
      }
      nudged.push(n.pid);
      log(`nudge pid=${n.pid} port=${n.port} (${n.reason})`);
    }
    // Give them one election cycle to become primary or join as a proxy.
    await delay(NUDGE_WAIT_MS);
    snap = await scan();
    const second = decideReap({ ...snap, nudged });
    const secondScoped = {
      keep: second.keep.filter(scope),
      nudge: [],
      kill: second.kill.filter(scope),
      staleLocks: second.staleLocks.filter((p) => !port || p === port),
    };
    killed.push(...(await applyVerdict(secondScoped)));
  }

  const after = await scan();
  return {
    killed: killed.filter((k) => k.killed),
    restarted,
    nudged,
    after: summarize(after, decideReap(after)),
  };
}

async function startBridgeOnly(port) {
  const logFile = join(tmpdir(), `autodom-bridge-only-${port}.log`);
  const args = [INDEX_JS, "--bridge-only", "--port", String(port)];
  // The bridge works in the parent of the server folder: Windows will not
  // rename a folder that is a running process's current folder, and the
  // updater renames server/.
  const workDir = dirname(SERVER_DIR);
  if (IS_WIN) {
    // Chrome runs native hosts inside a kill-on-close job object, so a
    // plain detached child dies with us. WMI creates the process outside
    // that job.
    const cmdLine = `"${process.execPath}" "${INDEX_JS}" --bridge-only --port ${port}`;
    const psCmd =
      `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create ` +
      `-Arguments @{ CommandLine = '${cmdLine.replace(/'/g, "''")}'; ` +
      `CurrentDirectory = '${workDir.replace(/'/g, "''")}' }; $r.ProcessId`;
    const { stdout } = await execFileAsync("powershell", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      psCmd,
    ]);
    return Number.parseInt(stdout.trim(), 10) || null;
  }
  // stdout MUST NOT be inherited: it is Chrome's native-messaging pipe.
  const fd = openOwnLog(logFile) ?? "ignore";
  const child = spawn(process.execPath, args, {
    cwd: workDir,
    detached: true,
    stdio: ["ignore", fd, fd],
    env: { ...process.env, AUTODOM_NATIVE_HOST_SPAWNED: "1" },
  });
  child.unref();
  return child.pid;
}

async function restart(port = DEFAULT_PORT, options = {}) {
  const flushed = await flush(port, options);
  const portInfo = flushed.after.ports[port];
  const hasPrimary = flushed.after.bridges.some(
    (b) => b.port === port && (b.primary ||
      (portInfo?.listening && b.pid === portInfo.listenerPid)),
  );
  if (hasPrimary || (portInfo?.listening && portInfo?.lockAlive)) {
    return { ...flushed, started: null, note: "a live primary already owns the port" };
  }
  if (portInfo?.listening) {
    return {
      ...flushed,
      started: null,
      error: `Port ${port} is held by a non-AutoDOM process; free it or pick another port.`,
    };
  }
  const pid = await startBridgeOnly(port);
  log(`started --bridge-only pid=${pid} port=${port}`);
  const deadline = Date.now() + 6000;
  let ready = false;
  while (Date.now() < deadline) {
    const lock = await readLock(port);
    if (lock?.pid && isAlive(lock.pid) && (await isPortListening(port))) {
      ready = true;
      break;
    }
    await delay(200);
  }
  return { ...flushed, started: { pid, port, ready } };
}

async function ensure(port = DEFAULT_PORT) {
  if (await isPortListening(port)) {
    const secret = await readBridgeSecret(port);
    const server = secret && (await queryBridgeStatus(port, secret.token));
    return {
      started: null,
      note: "port already served",
      // Only a server of this user answers here. From before Firefox support it lets that add-on in nowhere.
      ...(server && { server: { version: server.version ?? null, linksFirefox: server.linksFirefox === true } }),
    };
  }
  const pid = await startBridgeOnly(port);
  log(`ensure: started --bridge-only pid=${pid} port=${port}`);
  return { started: { pid, port } };
}

async function status() {
  const snap = await scan();
  return summarize(snap, decideReap(snap));
}

// Where this helper's server folder sits (app-home.js: owned / clone /
// bundle), and the launcher version recorded in the AutoDOM folder's
// install.json (null when there is none). Reads only; writes nothing.
// Same rule as SERVER_INSTALL in index.js: ownedInstall (app-home.js).
function installInfo() {
  const { kind, root } = ownedInstall(SERVER_DIR);
  let launcherVersion = null;
  try {
    launcherVersion = readInstallRecord(appDir()).launcherVersion;
  } catch {}
  return { install: { kind, root }, launcherVersion };
}

// Challenges and proofs go into no log and no error text.
async function linkProofs(port, { challenge, mine }, origin) {
  if (!origin) return { ok: false, error: "link-token is only for AutoDOM's extension" };
  const secret = await readBridgeSecret(port);
  if (!secret) return { ok: false, error: `No AutoDOM server of this user on port ${port}` };
  const proof = linkProof(secret.token, "browser", { port, origin, challenge });
  const expect = linkProof(secret.token, "server", { port, origin, challenge: mine });
  if (!proof || !expect) return { ok: false, error: "link-token needs both challenges" };
  return { ok: true, proof, expect };
}

// Who started the helper: { origin } in Chrome, { firefox: true } for our add-on in Firefox,
// {} for anybody else. Chrome puts the extension's origin first (on Windows more arguments
// follow); Firefox passes the host manifest's path and the add-on's ID.
function callerOf(args) {
  const origin = args.find((a) => /^chrome-extension:\/\/[a-p]{32}\/?$/.test(a));
  if (origin) return { origin: origin.replace(/\/$/, "") };
  return args[1] === FIREFOX_EXTENSION_ID ? { firefox: true } : {};
}

// The origin to sign for, or null. Only our Firefox add-on may name it, and only one of
// Firefox's: each install has its own. A Chrome caller's request is never asked.
function originToSign(caller, req) {
  if (caller.origin) return caller.origin;
  return caller.firefox && isFirefoxOrigin(req?.origin) ? req.origin : null;
}

async function handle(req, caller = {}) {
  const cmd = req?.cmd;
  const port = Number.parseInt(req?.port, 10) || undefined;
  try {
    switch (cmd) {
      case "version":
        return { ok: true, host: HOST_NAME, version: VERSION, node: process.version, serverDir: SERVER_DIR, ...installInfo() };
      case "browser":
        // The browser that launched this helper, for browsers whose own brand list says only
        // "Chromium" (browser-name.js). null when unknown, including on Windows.
        return {
          ok: true,
          version: VERSION,
          browser: await detectBrowserName({ listProcesses: listProcessesPosix }),
        };
      case "link-token":
        return { version: VERSION, ...(await linkProofs(port || DEFAULT_PORT, req, originToSign(caller, req))) };
      case "status":
        return { ok: true, version: VERSION, ...(await status()) };
      case "flush":
        return { ok: true, version: VERSION, ...(await flush(port, { upgrade: req?.upgrade === true })) };
      case "ensure":
        // Spawn-only: start a broker when nothing serves the port. Never
        // kills or nudges anything, so it is safe to call automatically
        // from the extension's reconnect loop.
        return { ok: true, version: VERSION, ...(await ensure(port || DEFAULT_PORT)) };
      case "restart":
        return {
          ok: true,
          version: VERSION,
          ...(await restart(port || DEFAULT_PORT, { upgrade: req?.upgrade === true })),
        };
      default:
        return { ok: false, error: `unknown cmd: ${cmd}` };
    }
  } catch (err) {
    log(`${cmd} failed: ${err?.stack || err}`);
    return { ok: false, error: err?.message || String(err) };
  }
}

// ─── Native-messaging framing ────────────────────────────────

function writeMessage(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return new Promise((resolve) => {
    process.stdout.write(Buffer.concat([header, body]), resolve);
  });
}

function serveNativeMessaging(caller) {
  let buf = Buffer.alloc(0);
  let pending = 0;
  let ended = false;
  const maybeExit = () => {
    if (ended && pending === 0) process.exit(0);
  };
  process.stdin.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) break;
      const body = buf.subarray(4, 4 + len).toString("utf8");
      buf = buf.subarray(4 + len);
      let req = null;
      try {
        req = JSON.parse(body);
      } catch {}
      pending++;
      // Masked before it is cut, or part of a challenge would be too short to be seen.
      log(`request ${body.replace(/[0-9a-f]{32,}/gi, "…").slice(0, 200)}`);
      handle(req, caller)
        .then((res) => writeMessage({ ...res, requestId: req?.requestId }))
        .finally(() => {
          pending--;
          maybeExit();
        });
    }
  });
  process.stdin.on("end", () => {
    ended = true;
    maybeExit();
  });
}

const argv = process.argv.slice(2);
if (argv[0] === "--cli") {
  const portIdx = argv.indexOf("--port");
  const port = portIdx >= 0 ? argv[portIdx + 1] : undefined;
  handle({ cmd: argv[1] || "status", port, upgrade: argv.includes("--upgrade") }).then((res) => {
    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    process.exit(res.ok ? 0 : 1);
  });
} else {
  serveNativeMessaging(callerOf(argv));
}
