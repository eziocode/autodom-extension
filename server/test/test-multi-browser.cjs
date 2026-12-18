// Several browsers linked to one broker at once, exactly one active.
//
//   1. Browser A links → it is active.
//   2. Browser B links → standby, A untouched, nobody refused.
//   3. A worker's call lands on the active browser (A).
//   4. B sends BROWSER_USE → B active, A standby.
//   5. A drops; inside the grace window nothing is pushed.
//   6. After the grace window A leaves the list.
//   7. An older extension (no instanceId, no browser field) links as "Browser".
//   8. The active browser drops; after grace the remaining one takes over.
//   9. The same browser relinks on a second socket; calls go to the new one.
//  10. A KEEPALIVE sent before the extension knows its id is re-registered
//      under the real id when it arrives.
const cp = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const WebSocket = require("ws");

const PORT = 19911;
const LOCK = path.join(os.tmpdir(), `autodom-bridge-${PORT}.json`);
const SERVER_CWD = path.resolve(__dirname, "..");
const ORIGIN = "chrome-extension://kpjdffgogiajnkajnjneiboaincnaokf";
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "autodom-multi-browser-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ENV = {
  ...process.env,
  AUTODOM_HOME: HOME,
  AUTODOM_TAKEOVER_GRACE_MS: "600",
  AUTODOM_INACTIVITY_TIMEOUT: "0",
  AUTODOM_AUTO_RESTART: "0",
};
delete ENV.AUTODOM_BROKER;

const workers = [];
const sockets = [];
let brokerPid = null;

function brokers() {
  const out = cp.execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
  return out
    .split("\n")
    .filter((l) => l.includes("--bridge-only") && l.includes(`--port ${PORT}`) && l.includes(SERVER_CWD))
    .map((l) => Number.parseInt(l.trim(), 10))
    .filter(Boolean);
}

function spawnWorker(name) {
  const p = cp.spawn("node", ["index.js", "--port", String(PORT)], {
    cwd: SERVER_CWD,
    stdio: ["pipe", "pipe", "pipe"],
    env: ENV,
  });
  const w = { name, proc: p, buf: "", err: "" };
  p.stdout.on("data", (d) => (w.buf += d.toString()));
  p.stderr.on("data", (d) => (w.err += d.toString()));
  workers.push(w);
  return w;
}

let rpcId = 100;
async function call(w, tool = "list_tabs", timeoutMs = 20000) {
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
  throw new Error(`${w.name}: no response to ${tool} (id ${id})\n${w.err.split("\n").slice(-15).join("\n")}`);
}

// The fake browser's name, as it came back in the tool result.
function fromOf(resp) {
  const m = /from\\*":\\*"([A-Za-z0-9]+)/.exec(JSON.stringify(resp));
  return m ? m[1] : null;
}

// A fake browser: records every frame, answers TOOL_CALL with its name.
function fakeBrowser(name, keepalive) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/`, { headers: { Origin: ORIGIN } });
  sockets.push(ws);
  const fb = { name, ws, seen: [] };
  ws.on("message", (data) => {
    let frames;
    try {
      const raw = data.toString();
      frames = raw.charCodeAt(0) === 91 ? JSON.parse(raw) : [JSON.parse(raw)];
    } catch (_) {
      return;
    }
    for (const m of frames) {
      if (!m) continue;
      fb.seen.push(m);
      if (m.type === "TOOL_CALL") {
        ws.send(JSON.stringify({ type: "TOOL_RESULT", id: m.id, result: { from: name } }));
      }
    }
  });
  return new Promise((resolve, reject) => {
    ws.on("open", () => {
      ws.send(JSON.stringify({ type: "KEEPALIVE", ...keepalive }));
      resolve(fb);
    });
    ws.on("error", reject);
  });
}

const states = (fb) => fb.seen.filter((m) => m.type === "BROWSER_STATE");
const lastState = (fb) => states(fb).at(-1);

async function waitFor(pred, ms, what) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

// Wait for a BROWSER_STATE arriving after index `from` that matches pred.
function waitState(fb, from, pred, ms, what) {
  return waitFor(() => states(fb).slice(from).some(pred), ms, `${fb.name}: ${what}`);
}

function cleanup() {
  for (const ws of sockets) {
    try {
      ws.terminate();
    } catch (_) {}
  }
  for (const w of workers) {
    try {
      w.proc.kill("SIGKILL");
    } catch (_) {}
  }
  if (brokerPid) {
    try {
      process.kill(brokerPid, "SIGTERM");
    } catch (_) {}
  }
  try {
    fs.rmSync(HOME, { recursive: true, force: true });
  } catch (_) {}
}
function fail(msg) {
  console.error("FAIL:", msg);
  cleanup();
  process.exit(1);
}
function ok(n, msg) {
  console.log(`ok ${n} — ${msg}`);
}

async function main() {
  if (brokers().length) return fail(`a broker already serves port ${PORT}; stop it first`);
  fs.rmSync(LOCK, { force: true });

  const w1 = spawnWorker("ide-1");
  const w2 = spawnWorker("ide-2");
  await waitFor(() => fs.existsSync(LOCK), 10000, "broker lock file");
  await waitFor(() => brokers().length === 1, 10000, "broker process");
  brokerPid = brokers()[0];

  // 1 ── A links and is active
  const A = await fakeBrowser("A", { instanceId: "inst-A", browser: { name: "Chrome", hasWindow: true } });
  await waitState(A, 0, (s) => s.state === "active" && s.browsers.length === 1, 3000, "active, 1 browser");
  ok(1, "A linked → active, 1 browser");

  // 2 ── B links on standby; A keeps its socket; nobody is refused
  const B = await fakeBrowser("B", { instanceId: "inst-B", browser: { name: "Ulaa", hasWindow: true } });
  await waitState(B, 0, (s) => s.state === "standby" && s.activeLabel === "Chrome", 3000, "standby, active Chrome");
  await sleep(200);
  if (A.ws.readyState !== WebSocket.OPEN) return fail("A's socket closed when B linked");
  for (const fb of [A, B]) {
    if (fb.seen.some((m) => m.type === "PORT_BUSY_OTHER_BROWSER")) return fail(`${fb.name} got PORT_BUSY_OTHER_BROWSER`);
  }
  ok(2, "B linked → standby, activeLabel Chrome; A still open; nobody refused");

  // 3 ── a call lands on the active browser
  const r3 = await call(w1);
  if (fromOf(r3) !== "A") return fail(`w1 list_tabs answered by ${fromOf(r3)}: ${JSON.stringify(r3)}`);
  ok(3, "w1 list_tabs → A");

  // 4 ── B is chosen
  const a4 = states(A).length;
  const b4 = states(B).length;
  B.ws.send(JSON.stringify({ type: "BROWSER_USE" }));
  await waitState(B, b4, (s) => s.state === "active", 3000, "active after BROWSER_USE");
  await waitState(A, a4, (s) => s.state === "standby" && s.activeLabel === "Ulaa", 3000, "standby, active Ulaa");
  ok(4, "BROWSER_USE → B active, A standby (activeLabel Ulaa)");

  // 5 ── A drops; nothing is pushed inside grace
  const b5 = states(B).length;
  A.ws.close();
  await sleep(300);
  if (states(B).length !== b5) return fail(`B got BROWSER_STATE inside grace: ${JSON.stringify(lastState(B))}`);
  ok(5, "A closed → no BROWSER_STATE within 300 ms");

  // 6 ── after grace A leaves the list (the 1 s tick may land up to 1 s late)
  await sleep(600);
  await waitState(B, b5, (s) => s.browsers.length === 1, 1500, "list of 1 after grace");
  ok(6, "after grace → B's list has 1 browser");

  // 7 ── an older extension: no instanceId, no browser field
  const b7 = states(B).length;
  const C = await fakeBrowser("C", {});
  await waitState(C, 0, (s) => s.state === "standby", 3000, "standby");
  await waitState(B, b7, (s) => s.browsers.some((x) => x.label === "Browser" && x.state === "standby"), 3000, "C listed as Browser");
  ok(7, "legacy C linked → standby, labelled Browser");

  // 8 ── the active browser drops; after grace C takes over
  B.ws.close();
  await sleep(900);
  const r8 = await call(w2);
  if (fromOf(r8) !== "C") return fail(`w2 list_tabs answered by ${fromOf(r8)}: ${JSON.stringify(r8)}`);
  ok(8, "B closed, after grace w2 list_tabs → C");

  // 9 ── C relinks on a second socket, the first closes
  const C2 = await fakeBrowser("C", {});
  await waitFor(() => states(C2).length > 0, 3000, "C2 BROWSER_STATE");
  C.ws.close();
  await sleep(200);
  const r9 = await call(w2);
  if (fromOf(r9) !== "C") return fail(`w2 list_tabs after relink answered by ${fromOf(r9)}: ${JSON.stringify(r9)}`);
  if (!C2.seen.some((m) => m.type === "TOOL_CALL")) return fail("the call was not answered on C's second socket");
  ok(9, "C relinked on a second socket → w2 list_tabs answered there");

  // 10 ── early keepalive without an id is re-registered once the id arrives
  const D = await fakeBrowser("D", {});
  await sleep(200);
  D.ws.send(JSON.stringify({ type: "KEEPALIVE", instanceId: "D-real", browser: { name: "Edge", hasWindow: true } }));
  await sleep(200);
  const E = await fakeBrowser("E", {});
  await sleep(200);
  E.ws.send(JSON.stringify({ type: "KEEPALIVE", instanceId: "E-real", browser: { name: "Edge", hasWindow: true } }));
  await sleep(1500);
  for (const fb of [D, E]) {
    if (fb.ws.readyState !== WebSocket.OPEN) return fail(`${fb.name}'s socket closed after re-registering`);
    const last = lastState(fb);
    if (!last) return fail(`${fb.name} got no BROWSER_STATE`);
    const labels = last.browsers.map((x) => x.label);
    if (labels.includes("Browser")) return fail(`${fb.name}'s last list still has a "Browser" entry: ${JSON.stringify(labels)}`);
    if (!labels.includes("Edge")) return fail(`${fb.name}'s last list has no "Edge": ${JSON.stringify(labels)}`);
  }
  if (lastState(D).you !== "D-real" || lastState(E).you !== "E-real") {
    return fail(`re-registered ids: D=${lastState(D).you} E=${lastState(E).you}`);
  }
  ok(10, "early keepalive without an id is re-registered (D shows as Edge, both sockets open)");

  console.log("PASS — multi browser");
  cleanup();
  process.exit(0);
}

main().catch((e) => fail(e.stack || e.message));
setTimeout(() => fail("overall timeout"), 90000).unref();
