// An old bridge steps down when asked (BRIDGE_RETIRE, used by `autodom setup`
// to move people off a clone's broker that still owns the port).
//
//   1. A worker starts the broker; a fake browser links (extension origin).
//   2. retireBridge(19925) while the worker is attached → ok, with the counts
//      that keep it up; the broker is still alive 3 s later.
//   3. The worker exits → the broker exits within 5 s; the fake browser's
//      socket closes with 1000 (normal); the lock file is gone.
//   4. On a fresh broker, BRIDGE_RETIRE from an extension-origin socket and
//      from a token socket that linked as a browser is refused (ok: false);
//      the broker does not retire (still alive once its worker has gone).
//   5. retireBridge stops that broker too (it is idle).
//
// Port 19925 only, with a throwaway HOME, AUTODOM_HOME and TMPDIR (the lock
// file lives in TMPDIR), so the developer's own bridge is never touched.
const cp = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const WebSocket = require("ws");

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "autodom-retire-"));
const HOME = path.join(SANDBOX, "home");
const AUTODOM_HOME = path.join(SANDBOX, "autodom");
const TMP = path.join(SANDBOX, "tmp");
for (const d of [HOME, AUTODOM_HOME, TMP]) fs.mkdirSync(d, { recursive: true });
// Set before bridge-client.js is loaded: its lock path follows os.tmpdir().
process.env.TMPDIR = TMP;
process.on("exit", () => fs.rmSync(SANDBOX, { recursive: true, force: true }));

const PORT = 19925;
const LOCK = path.join(TMP, `autodom-bridge-${PORT}.json`);
const SERVER_CWD = path.resolve(__dirname, "..");
const EXT_ORIGIN = "chrome-extension://kpjdffgogiajnkajnjneiboaincnaokf";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (_) {
    return false;
  }
};

const ENV = {
  ...process.env,
  HOME,
  USERPROFILE: HOME,
  AUTODOM_HOME,
  TMPDIR: TMP,
  AUTODOM_AUTO_RESTART: "0",
};
delete ENV.AUTODOM_BROKER;

const workers = [];
const brokerPids = new Set();
const sockets = [];

function spawnWorker(name) {
  const p = cp.spawn("node", ["index.js", "--port", String(PORT)], {
    cwd: SERVER_CWD,
    stdio: ["pipe", "pipe", "pipe"],
    env: ENV,
  });
  const w = { name, proc: p, err: "", exited: false };
  p.stdout.on("data", () => {});
  p.stderr.on("data", (d) => (w.err += d.toString()));
  p.on("exit", () => (w.exited = true));
  workers.push(w);
  return w;
}

function readLock() {
  try {
    return JSON.parse(fs.readFileSync(LOCK, "utf8"));
  } catch (_) {
    return null;
  }
}

// A browser socket: by extension origin, or by token (as other tests do).
function fakeBrowser({ token, origin, instanceId }) {
  const url = token ? `ws://127.0.0.1:${PORT}/?token=${encodeURIComponent(token)}` : `ws://127.0.0.1:${PORT}/`;
  const ws = new WebSocket(url, origin ? { origin } : {});
  const b = { ws, seen: [], closeCode: null };
  sockets.push(ws);
  ws.on("message", (data) => {
    try {
      const raw = data.toString();
      const m = raw.charCodeAt(0) === 91 ? JSON.parse(raw)[0] : JSON.parse(raw);
      if (m) b.seen.push(m);
    } catch (_) {}
  });
  ws.on("close", (code) => (b.closeCode = code));
  return new Promise((resolve, reject) => {
    ws.on("open", () => {
      if (instanceId) ws.send(JSON.stringify({ type: "KEEPALIVE", instanceId }));
      resolve(b);
    });
    ws.on("error", reject);
  });
}

function cleanup() {
  for (const ws of sockets) {
    try {
      ws.terminate();
    } catch (_) {}
  }
  for (const w of workers) {
    try {
      if (!w.exited) w.proc.kill("SIGKILL");
    } catch (_) {}
  }
  // Only brokers this test started (pids read from its own lock file).
  for (const pid of brokerPids) {
    try {
      if (alive(pid)) process.kill(pid, "SIGTERM");
    } catch (_) {}
  }
}
function fail(msg) {
  console.error("FAIL:", msg);
  for (const w of workers) if (w.err) console.error(`--- ${w.name} stderr (tail)\n${w.err.split("\n").slice(-15).join("\n")}`);
  cleanup();
  process.exit(1);
}
function ok(msg) {
  console.log("  ok —", msg);
}

async function waitFor(pred, ms, what) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

// Start a worker and wait until its broker owns the port and the worker is attached.
async function startBroker(bc, name) {
  const w = spawnWorker(name);
  await waitFor(() => !!readLock()?.token, 15000, "broker lock file");
  const lock = readLock();
  brokerPids.add(lock.pid);
  if (lock.pid === w.proc.pid) throw new Error("the stdio worker owns the port, not a broker");
  await waitFor(async () => {
    const s = await bc.queryBridgeStatus(PORT, lock.token);
    return s && s.bridgeOnly === true && s.proxies.length >= 1;
  }, 15000, "worker attached to the broker");
  return { w, lock };
}

async function main() {
  const bc = await import(pathToFileURL(path.join(SERVER_CWD, "bridge-client.js")).href);
  const stale = readLock();
  if (stale && alive(stale.pid)) return fail(`a bridge already serves port ${PORT}; stop it first`);
  fs.rmSync(LOCK, { force: true });

  // 1 ── a worker starts the broker; a browser links by extension origin
  const { w: w1, lock: lock1 } = await startBroker(bc, "ide-1");
  const browser = await fakeBrowser({ origin: EXT_ORIGIN, instanceId: "browser-A" });
  await waitFor(() => browser.seen.some((m) => m.type === "SERVER_INFO"), 5000, "browser link (SERVER_INFO)");
  ok(`broker pid ${lock1.pid} up, worker attached, browser linked`);

  // 2 ── retire while a worker is attached: accepted, but the broker stays up
  if (typeof bc.retireBridge !== "function") return fail("bridge-client.js exports no retireBridge");
  const r1 = await bc.retireBridge(PORT);
  if (!r1 || r1.ok !== true) return fail(`retireBridge while busy: ${JSON.stringify(r1)}`);
  if (r1.pid !== lock1.pid) return fail(`retire answered by pid ${r1.pid}, broker is ${lock1.pid}`);
  if (!(r1.proxyPeers >= 1)) return fail(`busy retire reply should carry the worker count: ${JSON.stringify(r1)}`);
  await sleep(3000);
  if (!alive(lock1.pid)) return fail("broker exited while a worker was still attached");
  if (browser.ws.readyState !== WebSocket.OPEN) return fail("browser socket closed while the broker was busy");
  ok(`retire accepted while busy (${JSON.stringify(r1)}); broker still alive 3 s later`);

  // 3 ── the worker exits → the broker exits, closing the browser socket with 1000
  w1.proc.kill("SIGKILL");
  await waitFor(() => !alive(lock1.pid), 5000, "retiring broker to exit once idle");
  await waitFor(() => browser.closeCode != null, 2000, "browser socket close");
  if (browser.closeCode !== 1000) return fail(`browser socket closed with ${browser.closeCode}, expected 1000`);
  if (browser.seen.some((m) => m.type === "SESSION_TIMEOUT")) return fail("browser was sent SESSION_TIMEOUT");
  await waitFor(() => !fs.existsSync(LOCK), 2000, "lock file removal");
  ok("worker gone → broker exited within 5 s; browser closed 1000; lock file removed");

  // 4 ── a fresh broker refuses BRIDGE_RETIRE from browser sockets
  const { w: w2, lock: lock2 } = await startBroker(bc, "ide-2");
  if (lock2.pid === lock1.pid) return fail("no fresh broker");
  const byOrigin = await fakeBrowser({ origin: EXT_ORIGIN });
  const linked = await fakeBrowser({ token: lock2.token, instanceId: "browser-B" });
  await waitFor(() => linked.seen.some((m) => m.type === "SERVER_INFO"), 5000, "token browser link");
  byOrigin.ws.send(JSON.stringify({ type: "BRIDGE_RETIRE", id: "o" }));
  linked.ws.send(JSON.stringify({ type: "BRIDGE_RETIRE", id: "l" }));
  await sleep(1000);
  for (const [label, b] of [["extension-origin socket", byOrigin], ["linked token socket", linked]]) {
    const res = b.seen.filter((m) => m.type === "BRIDGE_RETIRE_RESULT");
    if (res.some((m) => m.ok !== false)) return fail(`${label} was allowed to retire: ${JSON.stringify(res)}`);
    if (!res.length) return fail(`${label} got no refusal reply`);
  }
  w2.proc.kill("SIGKILL");
  await waitFor(async () => {
    const s = await bc.queryBridgeStatus(PORT, lock2.token);
    return s && s.proxies.length === 0;
  }, 5000, "worker detach from the fresh broker");
  await sleep(2000);
  if (!alive(lock2.pid)) return fail("broker exited after a refused BRIDGE_RETIRE");
  ok("extension-origin and linked token sockets refused; broker stays up with no worker");

  // 5 ── retiring an idle broker stops it at once
  byOrigin.ws.close();
  const r2 = await bc.retireBridge(PORT);
  if (!r2 || r2.ok !== true) return fail(`retireBridge while idle: ${JSON.stringify(r2)}`);
  await waitFor(() => !alive(lock2.pid), 5000, "idle broker to exit on retire");
  await waitFor(() => linked.closeCode != null, 2000, "linked browser close");
  if (linked.closeCode !== 1000) return fail(`linked browser closed with ${linked.closeCode}, expected 1000`);
  const r3 = await bc.retireBridge(PORT);
  if (r3.ok !== false) return fail(`retireBridge with no bridge should be ok:false, got ${JSON.stringify(r3)}`);
  ok("idle broker retired at once; no bridge → ok:false");

  console.log("PASS — bridge retire");
  cleanup();
  process.exit(0);
}

main().catch((e) => fail(e.stack || e.message));
setTimeout(() => fail("overall timeout"), 90000).unref();
