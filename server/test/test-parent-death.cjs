// The server exits when the process that started it dies, instead of living on
// at full CPU.
//
// The dead starter leaves stderr a closed pipe. A log line written to it fails
// with EPIPE; when that error went unhandled, the keep-alive handler logged it
// to stderr again, and so on without end. Node runs no promise callbacks while
// every tick throws, so shutdown() never got past its first `await`.
//
//   1. Starter killed at once / after 150 ms / after 900 ms → the server exits
//      within EXIT_MS, as port owner (AUTODOM_BROKER=0) and as a worker.
//   2. Starter killed once a browser is linked and has served a call → the
//      same, and the browser gets CLIENT_GONE for that client. With sessions on
//      it names the session the call ran in, whose tabs the browser then keeps
//      for a while (tests/tab-isolation.test.mjs).
//   3. A --bridge-only broker outlives its starter, links a browser with its
//      stderr closed, and has no uncaught exception; SIGTERM still stops it.
//   4. An uncaught exception with a working stderr is logged and survived.
//   5. stdin ends while every tick throws (no promise can settle) → the
//      server still exits.
//
// Every case has a free port of its own and a throwaway AUTODOM_HOME and
// TMPDIR, so they run side by side and never touch the developer's bridge.
//
// Usage:  node server/test/test-parent-death.cjs
require("../../tests/helpers/isolate.cjs"); // first: own home, temp and data folders
const cp = require("child_process");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const WebSocket = require("ws");

const EXIT_MS = 8000; // the 3 s hard exit plus room for a busy machine
const SERVER_CWD = path.resolve(__dirname, "..");
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "autodom-parent-death-"));
const ports = [];
const pids = new Set();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (_) {
    return false;
  }
};

// Loaded into the server under test: records its uncaught exceptions, and
// throws on request.
const PROBE = path.join(SANDBOX, "probe.mjs");
fs.writeFileSync(
  PROBE,
  `import { appendFileSync } from "node:fs";
let logged = 0;
process.on("uncaughtExceptionMonitor", (err) => {
  if (logged++ < 20) appendFileSync(process.env.PROBE_LOG, process.pid + " " + (err.code || err.message) + "\\n");
});
if (process.env.PROBE_THROW_ONCE_MS) {
  setTimeout(() => { throw new Error("probe-throw"); }, Number(process.env.PROBE_THROW_ONCE_MS));
}
if (process.env.PROBE_THROW_EVERY_TICK) {
  const boom = () => { process.nextTick(boom); throw new Error("probe-tick"); };
  process.stdin.once("end", () => process.nextTick(boom));
}
`,
);

// Stands in for the MCP client: starts the server over pipes, passes stdio
// through, and is then killed without a chance to clean up.
const STARTER = `
const cp = require("child_process");
const { args, env } = JSON.parse(process.argv[1]);
const p = cp.spawn(process.execPath, args, { stdio: ["pipe", "pipe", "pipe"], env });
p.stdout.pipe(process.stdout);
p.stderr.resume();
process.stdin.pipe(p.stdin);
process.stderr.write("pid=" + p.pid + "\\n");
`;

async function waitFor(pred, ms, what) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await pred();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(50);
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer().on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function makeCase(name, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(SANDBOX, "case-"));
  const port = await freePort();
  ports.push(port);
  const env = {
    ...process.env,
    AUTODOM_HOME: path.join(dir, "home"),
    TMPDIR: dir,
    AUTODOM_SESSIONS: "single",
    AUTODOM_AUTO_RESTART: "0",
    AUTODOM_BROKER_ORPHAN_EXIT_MS: "20000",
    NODE_OPTIONS: `--import=${pathToFileURL(PROBE).href}`,
    PROBE_LOG: path.join(dir, "uncaught.log"),
    ...extraEnv,
  };
  for (const k of ["AUTODOM_LAUNCHER_PID", "AUTODOM_DEBUG", "AUTODOM_WIRE_LOG"]) delete env[k];
  if (!("AUTODOM_BROKER" in extraEnv)) delete env.AUTODOM_BROKER;
  return {
    name,
    port,
    env,
    args: ["index.js", "--port", String(port)],
    lock: () => {
      try {
        return JSON.parse(fs.readFileSync(path.join(dir, `autodom-bridge-${port}.json`), "utf8"));
      } catch (_) {
        return null;
      }
    },
    uncaught: (pid) => {
      try {
        return fs.readFileSync(env.PROBE_LOG, "utf8").split("\n").filter((l) => l.startsWith(`${pid} `));
      } catch (_) {
        return [];
      }
    },
  };
}

async function startOrphanable(c) {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const starter = cp.spawn(process.execPath, ["-e", STARTER, JSON.stringify({ args: c.args, env: c.env })], {
    cwd: SERVER_CWD,
    stdio: ["pipe", "pipe", "pipe"],
    env,
  });
  pids.add(starter.pid);
  let err = "";
  const run = { starter, out: "" };
  starter.stderr.on("data", (d) => (err += d));
  starter.stdout.on("data", (d) => (run.out += d));
  starter.stdin.on("error", () => {});
  run.pid = Number(await waitFor(() => /pid=(\d+)\n/.exec(err)?.[1], 10000, `${c.name}: server pid`));
  pids.add(run.pid);
  return run;
}

function linkBrowser(c, token, seen) {
  const ws = new WebSocket(`ws://127.0.0.1:${c.port}`, { headers: { Authorization: `Bearer ${token}` } });
  ws.on("message", (data) => {
    const parsed = JSON.parse(data.toString());
    for (const m of Array.isArray(parsed) ? parsed : [parsed]) {
      seen.push(m);
      if (m.type === "TOOL_CALL") {
        ws.send(JSON.stringify({ type: "TOOL_RESULT", id: m.id, result: { tabs: [{ id: 1, url: "x" }], count: 1 } }));
      }
    }
  });
  return new Promise((resolve, reject) => {
    ws.on("error", reject);
    ws.on("open", () => {
      ws.send(JSON.stringify({ type: "KEEPALIVE", instanceId: "browser-1" }));
      ws.send(JSON.stringify({ type: "SESSIONS", ids: [] }));
      resolve(ws);
    });
  });
}

function request(id, method, params = {}) {
  return (
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "parent-death", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }) + "\n"
  );
}

async function expectExit(c, pid) {
  const t0 = Date.now();
  while (alive(pid)) {
    if (Date.now() - t0 >= EXIT_MS) {
      throw new Error(`still running after ${EXIT_MS} ms, ${c.uncaught(pid).length} uncaught exceptions recorded (first: ${c.uncaught(pid)[0]})`);
    }
    await sleep(50);
  }
  return Date.now() - t0;
}

const ROLES = { owner: { AUTODOM_BROKER: "0" }, worker: {} };

// 1
async function diesEarly(role, lifeMs) {
  const c = await makeCase(`${role}, starter dead after ${lifeMs} ms`, ROLES[role]);
  const run = await startOrphanable(c);
  await sleep(lifeMs);
  run.starter.kill("SIGKILL");
  return `exited in ${await expectExit(c, run.pid)} ms`;
}

// 2
async function diesInUse(role, sessions = "single") {
  const c = await makeCase(`${role}, starter dead while in use, sessions ${sessions}`, { ...ROLES[role], AUTODOM_SESSIONS: sessions });
  const run = await startOrphanable(c);
  const lock = await waitFor(() => c.lock()?.token && c.lock(), 15000, "the lock file");
  if ((lock.pid === run.pid) !== (role === "owner")) throw new Error(`the port belongs to ${lock.pid}, the server is ${run.pid}`);
  const seen = [];
  const browser = await linkBrowser(c, lock.token, seen);
  run.starter.stdin.write(request(1, "tools/call", { name: "list_tabs", arguments: sessions === "single" ? {} : { task: "parent death" } }));
  await waitFor(() => run.out.includes('"id":1'), 20000, "the tool call's answer");
  const { clientId } = seen.find((m) => m.type === "TOOL_CALL") || {};
  if (!clientId) throw new Error(`the browser saw no TOOL_CALL: ${run.out.slice(0, 300)}`);
  run.starter.kill("SIGKILL");
  const ms = await expectExit(c, run.pid);
  const gone = await waitFor(() => seen.find((m) => m.type === "CLIENT_GONE"), 3000, "CLIENT_GONE");
  browser.terminate();
  // A call's clientId is its session's id with sessions on, the process's own otherwise.
  const named = sessions === "single" ? gone.clientId === clientId : gone.clientId !== clientId && gone.sessions?.join() === clientId;
  if (!named) throw new Error(`the call came from ${clientId}, CLIENT_GONE says ${JSON.stringify(gone)}`);
  return `exited in ${ms} ms, CLIENT_GONE sent`;
}

// 3
async function brokerOutlivesStarter() {
  const c = await makeCase("--bridge-only broker, starter dead");
  c.args.push("--bridge-only");
  const run = await startOrphanable(c);
  const lock = await waitFor(() => c.lock()?.token && c.lock(), 15000, "the lock file");
  if (lock.pid !== run.pid) throw new Error("the broker does not own its port");
  run.starter.kill("SIGKILL");
  await sleep(500);
  // Linking a browser makes the broker log to the closed stderr.
  const seen = [];
  const browser = await linkBrowser(c, lock.token, seen);
  await sleep(4000);
  if (!alive(run.pid)) throw new Error("the broker died with its starter");
  if (browser.readyState !== WebSocket.OPEN) throw new Error("the broker dropped its browser");
  const uncaught = c.uncaught(run.pid);
  if (uncaught.length) throw new Error(`uncaught exceptions in the broker: ${uncaught.length}+ (${uncaught[0]})`);
  process.kill(run.pid, "SIGTERM");
  const ms = await expectExit(c, run.pid);
  return `alive and quiet after 4 s, SIGTERM stopped it in ${ms} ms`;
}

function startDirect(c) {
  const p = cp.spawn(process.execPath, c.args, { cwd: SERVER_CWD, stdio: ["pipe", "pipe", "pipe"], env: c.env });
  pids.add(p.pid);
  const run = { proc: p, pid: p.pid, out: "", err: "" };
  p.stdout.on("data", (d) => (run.out += d));
  p.stderr.on("data", (d) => {
    if (run.err.length < 1e6) run.err += d;
  });
  p.stdin.on("error", () => {});
  return run;
}

// 4
async function survivesUncaught() {
  const c = await makeCase("uncaught exception, stderr open", { ...ROLES.owner, PROBE_THROW_ONCE_MS: "1000" });
  const run = startDirect(c);
  await waitFor(() => /Uncaught exception \(kept alive\): Error: probe-throw\n\s+at /.test(run.err), 10000, "the logged exception");
  run.proc.stdin.write(request(2, "tools/list"));
  await waitFor(() => run.out.includes('"id":2'), 10000, "an answer after the exception");
  run.proc.stdin.end();
  await expectExit(c, run.pid);
  return "logged once, still answering";
}

// 5
async function exitsWithoutPromises() {
  const c = await makeCase("stdin ends while every tick throws", { ...ROLES.owner, PROBE_THROW_EVERY_TICK: "1" });
  const run = startDirect(c);
  await waitFor(() => run.err.includes("Bridge role: primary"), 15000, "the bridge to start");
  run.proc.stdin.end();
  return `exited in ${await expectExit(c, run.pid)} ms`;
}

// Brokers started by a worker are not our children: find them by port.
function cleanup() {
  let table = "";
  try {
    table = cp.execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8", maxBuffer: 1 << 26 });
  } catch (_) {}
  for (const line of table.split("\n")) {
    if (line.includes("index.js") && ports.some((p) => line.includes(`--port ${p}`))) pids.add(Number.parseInt(line, 10));
  }
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (_) {}
  }
  fs.rmSync(SANDBOX, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

async function main() {
  const batches = [
    [
      ["owner, starter killed at once", () => diesEarly("owner", 0)],
      ["owner, starter killed after 150 ms", () => diesEarly("owner", 150)],
      ["owner, starter killed after 900 ms", () => diesEarly("owner", 900)],
      ["worker, starter killed at once", () => diesEarly("worker", 0)],
      ["worker, starter killed after 150 ms", () => diesEarly("worker", 150)],
      ["worker, starter killed after 900 ms", () => diesEarly("worker", 900)],
    ],
    [
      ["owner, starter killed while in use", () => diesInUse("owner")],
      ["worker, starter killed while in use", () => diesInUse("worker")],
      ["owner with sessions, starter killed while in use", () => diesInUse("owner", "strict")],
      ["worker with sessions, starter killed while in use", () => diesInUse("worker", "strict")],
      ["--bridge-only broker outlives its starter", brokerOutlivesStarter],
      ["uncaught exception with stderr open", survivesUncaught],
      ["stdin ends while no promise can settle", exitsWithoutPromises],
    ],
  ];
  let failed = 0;
  for (const batch of batches) {
    await Promise.all(
      batch.map(async ([name, run]) => {
        try {
          console.log(`PASS — ${name}: ${await run()}`);
        } catch (err) {
          failed++;
          console.log(`FAIL — ${name}: ${err.message}`);
        }
      }),
    );
  }
  cleanup();
  console.log(failed ? `\nFAIL — ${failed} check(s) failed` : "\nPASS — the server never outlives its starter; the broker does");
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  cleanup();
  process.exit(1);
});
