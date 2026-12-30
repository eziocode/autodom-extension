// An old bridge steps down when asked (BRIDGE_RETIRE, used by `autodom setup`
// to move people off a clone's broker that still owns the port).
//
//   1. Worker A starts the broker; a fake browser links (extension origin).
//   2. retireBridge(19925) while A is attached → ok, with the counts that
//      keep it up; the broker is still alive 3 s later.
//   2b. The retiring broker refuses a new worker: a raw PROXY_HELLO gets
//      PROXY_REFUSED and close 1013; workers B and C are refused and never
//      join proxyPeers. C (AUTODOM_RETIRE_WAIT_MS=1000) gives up and its tool
//      call answers that an older AutoDOM is still in use, without the
//      `--stop` advice.
//   3. A exits → the broker exits within 5 s; the browser socket closes 1000.
//      ensureBroker (the helper's ensure, run by the test with the sandbox
//      env) and B, still waiting and re-electing, leave one fresh broker; B
//      ends up attached to it and the browser relinks to it (another pid).
//   4. On that broker, BRIDGE_RETIRE from an extension-origin socket and from
//      a token socket that linked as a browser is refused (ok: false); the
//      broker does not retire (still alive once B has gone).
//   5. A browser-started run (RUN_SCRIPT) is going when retireBridge is
//      called on the now idle broker: it stays up until the run has answered,
//      then exits, closing the browser socket with 1000.
//
// Port 19925 only, with a throwaway HOME, AUTODOM_HOME and TMPDIR (the lock
// file lives in TMPDIR), so the developer's own bridge is never touched.
require("../../tests/helpers/isolate.cjs"); // first: own home, temp and data folders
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
const REFUSED_LOG = "Refused by a retiring AutoDOM bridge";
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
delete ENV.AUTODOM_RETIRE_WAIT_MS;

const workers = [];
const brokerPids = new Set();
const sockets = [];

function spawnWorker(name, extraEnv = {}) {
  const p = cp.spawn("node", ["index.js", "--port", String(PORT)], {
    cwd: SERVER_CWD,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...ENV, ...extraEnv },
  });
  const w = { name, proc: p, buf: "", err: "", exited: false };
  p.stdout.on("data", (d) => (w.buf += d.toString()));
  p.stderr.on("data", (d) => (w.err += d.toString()));
  p.on("exit", () => (w.exited = true));
  workers.push(w);
  return w;
}

let rpcId = 100;
async function call(w, tool = "list_tabs", timeoutMs = 25000) {
  const id = ++rpcId;
  w.proc.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: tool,
        arguments: {},
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: w.name, version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }) + "\n",
  );
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const line of w.buf.split("\n")) {
      if (!line.includes(`"id":${id}`)) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id === id) return msg;
      } catch (_) {}
    }
    await sleep(50);
  }
  throw new Error(`${w.name}: no response to ${tool} (id ${id})`);
}

function readLock() {
  try {
    return JSON.parse(fs.readFileSync(LOCK, "utf8"));
  } catch (_) {
    return null;
  }
}

// A socket to the bridge: by extension origin or by token. With instanceId it
// links as a browser (KEEPALIVE) and answers every TOOL_CALL.
function connect({ token, origin, instanceId }) {
  const url = token ? `ws://127.0.0.1:${PORT}/?token=${encodeURIComponent(token)}` : `ws://127.0.0.1:${PORT}/`;
  const ws = new WebSocket(url, origin ? { origin } : {});
  const b = { ws, seen: [], closeCode: null, closedAt: 0 };
  sockets.push(ws);
  ws.on("message", (data) => {
    try {
      const raw = data.toString();
      const m = raw.charCodeAt(0) === 91 ? JSON.parse(raw)[0] : JSON.parse(raw);
      if (!m) return;
      b.seen.push(m);
      if (instanceId && m.type === "TOOL_CALL") {
        ws.send(JSON.stringify({ type: "TOOL_RESULT", id: m.id, result: { ok: true } }));
      }
    } catch (_) {}
  });
  ws.on("close", (code) => {
    b.closeCode = code;
    b.closedAt = Date.now();
  });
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

async function main() {
  const bc = await import(pathToFileURL(path.join(SERVER_CWD, "bridge-client.js")).href);
  const status = (token) => bc.queryBridgeStatus(PORT, token);
  const stale = readLock();
  if (stale && alive(stale.pid)) return fail(`a bridge already serves port ${PORT}; stop it first`);
  fs.rmSync(LOCK, { force: true });

  // 1 ── worker A starts the broker; a browser links by extension origin
  const a = spawnWorker("ide-a");
  await waitFor(() => !!readLock()?.token, 15000, "broker lock file");
  const lock1 = readLock();
  brokerPids.add(lock1.pid);
  if (lock1.pid === a.proc.pid) return fail("the stdio worker owns the port, not a broker");
  await waitFor(async () => (await status(lock1.token))?.proxies?.length >= 1, 15000, "worker A attached");
  const browser = await connect({ origin: EXT_ORIGIN, instanceId: "browser-A" });
  await waitFor(() => browser.seen.some((m) => m.type === "SERVER_INFO"), 5000, "browser link (SERVER_INFO)");
  ok(`broker pid ${lock1.pid} up, worker A attached, browser linked`);

  // 2 ── retire while A is attached: accepted, but the broker stays up
  if (typeof bc.retireBridge !== "function") return fail("bridge-client.js exports no retireBridge");
  const r1 = await bc.retireBridge(PORT);
  if (!r1 || r1.ok !== true) return fail(`retireBridge while busy: ${JSON.stringify(r1)}`);
  if (r1.pid !== lock1.pid) return fail(`retire answered by pid ${r1.pid}, broker is ${lock1.pid}`);
  if (!(r1.proxyPeers >= 1)) return fail(`busy retire reply should carry the worker count: ${JSON.stringify(r1)}`);
  const retiredAt = Date.now();
  ok(`retire accepted while busy (${JSON.stringify(r1)})`);

  // 2b ── the retiring broker refuses new workers
  const raw = await connect({ token: lock1.token });
  raw.ws.send(JSON.stringify({ type: "PROXY_HELLO", pid: process.pid, clientId: "raw" }));
  await waitFor(() => raw.closeCode != null, 3000, "refused hello socket close");
  const refused = raw.seen.find((m) => m.type === "PROXY_REFUSED");
  if (!refused || refused.reason !== "retiring") return fail(`expected PROXY_REFUSED retiring, got ${JSON.stringify(raw.seen)}`);
  if (raw.closeCode !== 1013) return fail(`refused hello closed with ${raw.closeCode}, expected 1013`);
  const b = spawnWorker("ide-b");
  const c = spawnWorker("ide-c", { AUTODOM_RETIRE_WAIT_MS: "1000" });
  await waitFor(() => b.err.includes(REFUSED_LOG) && c.err.includes(REFUSED_LOG), 15000, "workers B and C refused");
  const s1 = await status(lock1.token);
  const peerPids = (s1?.proxies || []).map((p) => p.pid);
  if (peerPids.length !== 1 || peerPids[0] !== a.proc.pid) return fail(`proxyPeers should be A only, got ${peerPids}`);
  ok("PROXY_REFUSED + 1013 for a new hello; workers B and C refused, proxyPeers is A only");

  await sleep(2000); // C: 1 s wait + one poll, then degraded
  const rc = await call(c);
  const rcText = JSON.stringify(rc.result ?? rc.error ?? rc);
  if (!/older AutoDOM/.test(rcText) || !/restart your other AI tools/.test(rcText)) {
    return fail(`C's tool call should name the older AutoDOM, got ${rcText}`);
  }
  if (/--stop/.test(rcText)) return fail(`C's tool call should not say to stop the bridge by hand, got ${rcText}`);
  c.proc.kill("SIGKILL");
  ok("worker C gave up after its wait; its tool call says an older AutoDOM is still in use, with no --stop advice");

  await sleep(Math.max(0, 3000 - (Date.now() - retiredAt)));
  if (!alive(lock1.pid)) return fail("broker exited while worker A was still attached");
  if (browser.ws.readyState !== WebSocket.OPEN) return fail("browser socket closed while the broker was busy");
  ok("retiring broker still alive ≥ 3 s after retire while A is attached");

  // 3 ── A exits → the old broker exits (browser closed 1000); B re-elects
  a.proc.kill("SIGKILL");
  await waitFor(() => !alive(lock1.pid), 5000, "retiring broker to exit once idle");
  await waitFor(() => browser.closeCode != null, 2000, "browser socket close");
  if (browser.closeCode !== 1000) return fail(`browser socket closed with ${browser.closeCode}, expected 1000`);
  if (browser.seen.some((m) => m.type === "SESSION_TIMEOUT")) return fail("browser was sent SESSION_TIMEOUT");
  ok("A gone → old broker exited within 5 s; browser closed 1000, no SESSION_TIMEOUT");

  // 3b ── the helper's ensure (here: the test calls ensureBroker with the sandbox env, under the
  // same spawn lock B's re-election uses) leaves one fresh broker on the port
  const bs = await import(pathToFileURL(path.join(SERVER_CWD, "broker-spawn.js")).href);
  const ensured = await bs.ensureBroker({
    indexJs: path.join(SERVER_CWD, "index.js"),
    port: PORT,
    spawnFn: (o) => {
      const pid = bs.spawnBrokerProcess({ ...o, env: ENV });
      brokerPids.add(pid);
      return pid;
    },
  });
  if (!ensured.ok) return fail(`ensureBroker after the retire: ${JSON.stringify(ensured)}`);

  let lock2 = null;
  await waitFor(async () => {
    const l = readLock();
    if (!l?.token || l.pid === lock1.pid) return false;
    const s = await status(l.token);
    if (!s || s.pid === lock1.pid || !s.proxies.some((p) => p.pid === b.proc.pid)) return false;
    lock2 = l;
    return true;
  }, 15000, "worker B attached to a fresh broker");
  brokerPids.add(lock2.pid);
  ok(`waiting worker B re-elected: attached to fresh broker pid ${lock2.pid} (ensure: ${JSON.stringify(ensured)})`);

  // 3c ── the browser whose socket the retiring broker closed relinks to the fresh one
  const relinked = await connect({ origin: EXT_ORIGIN, instanceId: "browser-A" });
  await waitFor(() => relinked.seen.some((m) => m.type === "SERVER_INFO"), 5000, "browser relink (SERVER_INFO)");
  let s3 = null;
  await waitFor(async () => {
    s3 = await status(lock2.token);
    return !!s3?.browsers?.some((x) => x.instanceId === "browser-A");
  }, 5000, "browser-A listed by the fresh broker");
  if (s3.pid === lock1.pid || s3.pid !== lock2.pid) return fail(`relinked to pid ${s3.pid}; old ${lock1.pid}, fresh ${lock2.pid}`);
  relinked.ws.close();
  await waitFor(() => relinked.closeCode != null, 2000, "relinked browser close");
  ok(`browser relinked to the fresh broker pid ${s3.pid} (old pid ${lock1.pid})`);

  // 4 ── the fresh broker refuses BRIDGE_RETIRE from browser sockets
  const byOrigin = await connect({ origin: EXT_ORIGIN });
  const linked = await connect({ token: lock2.token, instanceId: "browser-B" });
  await waitFor(() => linked.seen.some((m) => m.type === "SERVER_INFO"), 5000, "token browser link");
  byOrigin.ws.send(JSON.stringify({ type: "BRIDGE_RETIRE", id: "o" }));
  linked.ws.send(JSON.stringify({ type: "BRIDGE_RETIRE", id: "l" }));
  await sleep(1000);
  for (const [label, s] of [["extension-origin socket", byOrigin], ["linked token socket", linked]]) {
    const res = s.seen.filter((m) => m.type === "BRIDGE_RETIRE_RESULT");
    if (res.some((m) => m.ok !== false)) return fail(`${label} was allowed to retire: ${JSON.stringify(res)}`);
    if (!res.length) return fail(`${label} got no refusal reply`);
  }
  b.proc.kill("SIGKILL");
  await waitFor(async () => (await status(lock2.token))?.proxies?.length === 0, 5000, "worker B detach");
  await sleep(2000);
  if (!alive(lock2.pid)) return fail("broker exited after a refused BRIDGE_RETIRE");
  byOrigin.ws.close();
  ok("extension-origin and linked token sockets refused; broker stays up with no worker");

  // 5 ── a browser-started run holds the retire until it has answered
  fs.mkdirSync(path.join(AUTODOM_HOME, "scripts"), { recursive: true });
  fs.writeFileSync(
    path.join(AUTODOM_HOME, "scripts", "slow.json"),
    JSON.stringify({ id: "slow", name: "Slow", code: "await sleep(2500); return 1;", allow: "read", timeoutMs: 20000 }),
  );
  linked.ws.send(JSON.stringify({ type: "RUN_SCRIPT", id: "run1", scriptId: "slow", keepTab: true, trigger: "schedule" }));
  await sleep(400);
  const r2 = await bc.retireBridge(PORT);
  if (!r2 || r2.ok !== true) return fail(`retireBridge during a run: ${JSON.stringify(r2)}`);
  if (!(r2.localRuns >= 1)) return fail(`retire reply should count the browser's run: ${JSON.stringify(r2)}`);
  await sleep(1200);
  if (!alive(lock2.pid)) return fail("broker exited while a browser-started run was going");
  await waitFor(() => linked.seen.some((m) => m.type === "RUN_SCRIPT_RESULT"), 10000, "RUN_SCRIPT_RESULT");
  const result = linked.seen.find((m) => m.type === "RUN_SCRIPT_RESULT");
  await waitFor(() => !alive(lock2.pid), 5000, "broker to exit once the run answered");
  await waitFor(() => linked.closeCode != null, 2000, "linked browser close");
  if (linked.closeCode !== 1000) return fail(`linked browser closed with ${linked.closeCode}, expected 1000`);
  await waitFor(() => !fs.existsSync(LOCK), 2000, "lock file removal");
  const r3 = await bc.retireBridge(PORT);
  if (r3.ok !== false) return fail(`retireBridge with no bridge should be ok:false, got ${JSON.stringify(r3)}`);
  ok(`run held the retire (${JSON.stringify(r2)}); result ${JSON.stringify(result.result?.status ?? result.result)} came first, then exit, close 1000, lock removed`);

  console.log("PASS — bridge retire");
  cleanup();
  process.exit(0);
}

main().catch((e) => fail(e.stack || e.message));
setTimeout(() => fail("overall timeout"), 120000).unref();
