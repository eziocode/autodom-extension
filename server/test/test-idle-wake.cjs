// Verify: a tool call that arrives just as an idle worker leaves the broker is answered.
//
// A worker with no calls for AUTODOM_WORKER_IDLE_MS announces that it goes (CLIENT_IDLE) and
// closes its link 50 ms later. This test sends a call the moment the worker says so, and the
// fake browser answers after 200 ms, when that link is closed. The call must have gone out on a
// new link: on the old one its answer is lost, and the client waits until the tool times out.
// Three rounds, each at a new idle moment. The client's tab session must survive all of them
// (no CLIENT_GONE).
//
// Usage:  node server/test/test-idle-wake.cjs
require("../../tests/helpers/isolate.cjs"); // first: own home, temp and data folders
const cp = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const WebSocket = require("ws");

const PORT = 19907;
const ROUNDS = 3;
const SERVER_CWD = path.resolve(__dirname, "..");
// One throwaway folder: the data folder and TMPDIR, which holds the bridge's lock file.
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "autodom-idle-wake-"));
const LOCK = path.join(ROOT, `autodom-bridge-${PORT}.json`);
let worker = null;
let brokerPid = null;
process.on("exit", () => {
  for (const pid of [worker?.pid, brokerPid]) {
    try {
      if (pid) process.kill(pid, "SIGKILL");
    } catch (_) {}
  }
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, ms, what) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = pred();
    if (value) return value;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${what}`);
}

let out = "";
let onIdle = null; // called as soon as the worker logs that it goes
function startWorker() {
  worker = cp.spawn(process.execPath, ["index.js", "--port", String(PORT)], {
    cwd: SERVER_CWD,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      AUTODOM_HOME: ROOT,
      TMPDIR: ROOT,
      TEMP: ROOT,
      TMP: ROOT,
      AUTODOM_SESSIONS: "single", // not about sessions
      AUTODOM_BROKER: "1",
      AUTODOM_AUTO_RESTART: "0",
      AUTODOM_INACTIVITY_TIMEOUT: "0",
      AUTODOM_WORKER_IDLE_MS: "1500",
      AUTODOM_DEBUG: "1",
    },
  });
  worker.stdout.on("data", (d) => (out += d));
  worker.stderr.on("data", (d) => {
    if (process.env.AUTODOM_TEST_VERBOSE) process.stderr.write(d);
    if (onIdle && String(d).includes("going dormant")) onIdle();
  });
}

function send(id) {
  worker.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "list_tabs",
        arguments: {},
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "idle-wake", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }) + "\n",
  );
}
const answer = (id) => out.split("\n").find((line) => line.includes(`"id":${id}`) && line.endsWith("}"));

const seen = [];
function linkBrowser(token) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`, { headers: { Authorization: `Bearer ${token}` } });
  ws.on("message", (data) => {
    for (const m of [JSON.parse(data.toString())].flat()) {
      seen.push(m.type);
      if (m.type !== "TOOL_CALL") continue;
      setTimeout(() => ws.send(JSON.stringify({ type: "TOOL_RESULT", id: m.id, result: { tabs: [{ id: 1, url: "x" }], count: 1 } })), 200);
    }
  });
  return new Promise((resolve, reject) => {
    ws.on("open", () => {
      ws.send(JSON.stringify({ type: "KEEPALIVE", instanceId: "browser-A" }));
      resolve();
    });
    ws.on("error", reject);
  });
}

async function main() {
  startWorker();
  const lock = await waitFor(() => {
    try {
      return JSON.parse(fs.readFileSync(LOCK, "utf8"));
    } catch (_) {
      return null;
    }
  }, 15000, "the broker's lock file");
  brokerPid = lock.pid;
  await linkBrowser(lock.token);

  for (let id = 101; id <= 100 + ROUNDS; id++) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("the worker never went idle")), 15000);
      onIdle = () => {
        onIdle = null;
        clearTimeout(timer);
        send(id);
        resolve();
      };
    });
    const line = await waitFor(() => answer(id), 8000, `the answer to call ${id}, sent as the worker went idle`);
    if (!/\\"count\\":1/.test(line)) throw new Error(`call ${id} got ${line}`);
    console.log(`  ok — call ${id - 100} of ${ROUNDS}, sent as the worker went idle, was answered`);
  }
  if (seen.includes("CLIENT_GONE")) throw new Error("the browser was told that the client is gone");
  if (seen.includes("TOOL_CANCEL")) throw new Error("a call was cancelled in the browser");
  console.log("PASS — idle wake");
  process.exit(0);
}

main().catch((err) => {
  console.error("FAIL:", err.message);
  process.exit(1);
});
