// Several browsers linked to one broker at once, exactly one active.
//
//   1. Browser A links → it is active.
//   2. Browser B links → standby, A untouched, nobody refused.
//   3. A worker's call lands on the active browser (A); A's BROWSER_STATE
//      then counts one client.
//   4. B sends BROWSER_USE → B active, A standby; the choice and the last
//      active browser land in this port's own state file.
//  4a. A worker that already used A keeps calling A after the switch.
// 4a2. A session can only be released by its own browser: B's
//      SESSION_RELEASED for A's client changes nothing.
//  4b. A worker that never called lands on the active browser (B).
//  4c. A call in flight stays on its browser while the active one changes.
//  4d. SESSION_RELEASED from the browser moves its client to the active one,
//      and A's BROWSER_STATE counts no client.
//  4e. A TOOL_RESULT from another browser for the same id is ignored.
//  4f. A drop and relink inside the grace is silent: the new socket gets
//      exactly one BROWSER_STATE, B gets none.
//   5. A drops; inside the grace window nothing is pushed.
//   6. After the grace window A leaves the list.
//   7. An older extension (no instanceId, no browser field) links as "Browser".
//   8. A worker's browser drops; after grace exactly one call fails with
//      browser_closed.
//  8a. The next call lands on the browser that took over.
//   9. The same browser relinks on a second socket; calls go to the new one.
//  10. A KEEPALIVE sent before the extension knows its id is re-registered
//      under the real id when it arrives.
//  11. Chrome and Firefox (its own origin, signed in with a proof) linked
//      together: a client bound to each gets replies only from its own. An
//      upload keeps its place before the next call, and only the browser the
//      call went to gets the files' contents (11a). When
//      Firefox closes, only its client is told, once.
require("../../tests/helpers/isolate.cjs"); // first: own home, temp and data folders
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
async function call(w, tool = "list_tabs", timeoutMs = 20000, args = {}) {
  const id = ++rpcId;
  w.proc.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: tool,
        arguments: args,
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

// The result's code field, if any.
function codeOf(resp) {
  const m = /code\\*":\\*"([a-z_]+)/.exec(JSON.stringify(resp));
  return m ? m[1] : null;
}

// A fake browser: records every frame, answers TOOL_CALL with its name.
// Setting holdNext delays the answer to the next TOOL_CALL by that many ms.
// prove(challenge): for a browser the bridge challenges first; it links once accepted.
function fakeBrowser(name, keepalive, { prove = null, origin = ORIGIN } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/`, { headers: { Origin: origin } });
  sockets.push(ws);
  const fb = { name, ws, seen: [], holdNext: 0 };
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
      if (m.type === "LINK_CHALLENGE") ws.send(JSON.stringify({ type: "LINK_PROOF", proof: prove(m.challenge) }));
      if (m.type === "LINK_ACCEPTED") fb.link();
      if (m.type === "UPLOAD_CONTENTS" && fb.asksContents) {
        ws.send(JSON.stringify({ type: "TOOL_RESULT", id: m.id, result: { from: name } }));
      }
      if (m.type === "TOOL_CALL") {
        const answer = () => ws.send(JSON.stringify({ type: "TOOL_RESULT", id: m.id, result: { from: name } }));
        if (fb.asksContents && m.tool === "upload_file") {
          ws.send(JSON.stringify({ type: "GET_UPLOAD_CONTENTS", id: m.id }));
          continue; // answered once the contents are here
        }
        const hold = fb.holdNext;
        fb.holdNext = 0;
        if (hold > 0) setTimeout(answer, hold);
        else answer();
      }
    }
  });
  return new Promise((resolve, reject) => {
    fb.link = () => {
      ws.send(JSON.stringify({ type: "KEEPALIVE", ...keepalive }));
      resolve(fb);
    };
    ws.on("open", () => prove || fb.link());
    ws.on("error", reject);
  });
}

const toolCalls = (fb) => fb.seen.filter((m) => m.type === "TOOL_CALL");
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
  const w1Client = toolCalls(A).at(-1).clientId;
  await waitFor(() => lastState(A)?.clients === 1, 3000, "A: BROWSER_STATE with clients 1");
  ok(3, "w1 list_tabs → A; A's BROWSER_STATE has clients 1");

  // 4 ── B is chosen
  const a4 = states(A).length;
  const b4 = states(B).length;
  B.ws.send(JSON.stringify({ type: "BROWSER_USE" }));
  await waitState(B, b4, (s) => s.state === "active", 3000, "active after BROWSER_USE");
  await waitState(A, a4, (s) => s.state === "standby" && s.activeLabel === "Ulaa", 3000, "standby, active Ulaa");
  // The choice is remembered in this port's own file.
  const stateFile = path.join(HOME, `active-browser-${PORT}.json`);
  await waitFor(() => fs.existsSync(stateFile), 3000, "the per-port state file");
  const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  if (saved.instanceId !== "inst-B" || saved.lastActive !== "inst-B") return fail(`state file: ${JSON.stringify(saved)}`);
  if (fs.existsSync(path.join(HOME, "active-browser.json"))) return fail("the default port's file was written");
  ok(4, "BROWSER_USE → B active, A standby (activeLabel Ulaa); remembered in active-browser-<port>.json");

  // 4a ── w1 started on A and stays there
  const r4a = await call(w1);
  if (fromOf(r4a) !== "A") return fail(`w1 list_tabs after the switch answered by ${fromOf(r4a)}: ${JSON.stringify(r4a)}`);
  ok("4a", "w1 (started on A) list_tabs after the switch → A");

  // 4a2 ── B cannot release a session bound to A
  B.ws.send(JSON.stringify({ type: "SESSION_RELEASED", clientId: w1Client, reason: "idle" }));
  await sleep(200);
  const r4a2 = await call(w1);
  if (fromOf(r4a2) !== "A") return fail(`w1 list_tabs after B's SESSION_RELEASED answered by ${fromOf(r4a2)}: ${JSON.stringify(r4a2)}`);
  ok("4a2", "SESSION_RELEASED from B for A's client → w1 list_tabs still → A");

  // 4b ── w2 never called: it lands on the active browser
  const r4b = await call(w2);
  if (fromOf(r4b) !== "B") return fail(`w2 list_tabs answered by ${fromOf(r4b)}: ${JSON.stringify(r4b)}`);
  ok("4b", "w2 (first call) list_tabs → B");

  // 4c ── a call in flight stays on A while the active browser changes twice
  A.holdNext = 500;
  const p4c = call(w1);
  await sleep(150);
  A.ws.send(JSON.stringify({ type: "BROWSER_USE" }));
  await sleep(100);
  B.ws.send(JSON.stringify({ type: "BROWSER_USE" }));
  const r4c = await p4c;
  if (fromOf(r4c) !== "A") return fail(`w1 held call answered by ${fromOf(r4c)}: ${JSON.stringify(r4c)}`);
  ok("4c", "w1's held call stays on A across two switches");

  // 4d ── A releases w1's session: w1 moves to the active browser (B)
  A.ws.send(JSON.stringify({ type: "SESSION_RELEASED", clientId: w1Client, reason: "idle" }));
  await sleep(200);
  const r4d = await call(w1);
  if (fromOf(r4d) !== "B") return fail(`w1 list_tabs after SESSION_RELEASED answered by ${fromOf(r4d)}: ${JSON.stringify(r4d)}`);
  await waitFor(() => lastState(A)?.clients === 0, 3000, "A: BROWSER_STATE with clients 0");
  ok("4d", "SESSION_RELEASED from A → w1 list_tabs → B; A's BROWSER_STATE has clients 0");

  // 4e ── a forged TOOL_RESULT from B for A's call is ignored
  const a4e = states(A).length;
  A.ws.send(JSON.stringify({ type: "BROWSER_USE" }));
  await waitState(A, a4e, (s) => s.state === "active", 3000, "active again");
  const w3 = spawnWorker("ide-3");
  const a4eCalls = toolCalls(A).length;
  A.holdNext = 500;
  const p4e = call(w3);
  await waitFor(() => toolCalls(A).length > a4eCalls, 15000, "w3's TOOL_CALL on A");
  const x = toolCalls(A).at(-1).id;
  B.ws.send(JSON.stringify({ type: "TOOL_RESULT", id: x, result: { from: "B-forged" } }));
  const r4e = await p4e;
  if (fromOf(r4e) !== "A") return fail(`w3 list_tabs answered by ${fromOf(r4e)}: ${JSON.stringify(r4e)}`);
  const b4e = states(B).length;
  B.ws.send(JSON.stringify({ type: "BROWSER_USE" }));
  await waitState(B, b4e, (s) => s.state === "active", 3000, "active again");
  ok("4e", "a TOOL_RESULT from B for A's call is ignored → w3 list_tabs → A");

  // 4f ── A drops and relinks with the same id inside the grace: silent
  const b4f = states(B).length;
  A.ws.close();
  await sleep(100);
  const A2 = await fakeBrowser("A", { instanceId: "inst-A", browser: { name: "Chrome", hasWindow: true } });
  await sleep(400);
  if (states(A2).length !== 1) return fail(`A's new socket got ${states(A2).length} BROWSER_STATE frames: ${JSON.stringify(states(A2))}`);
  if (states(B).length !== b4f) return fail(`B got BROWSER_STATE for A's drop and relink: ${JSON.stringify(states(B).slice(b4f))}`);
  ok("4f", "A dropped and relinked inside grace → one BROWSER_STATE on the new socket, none on B");

  // 5 ── A drops; nothing is pushed inside grace
  const b5 = states(B).length;
  A2.ws.close();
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

  // 8 ── w2's browser (B) drops; after grace exactly one call says so
  B.ws.close();
  await sleep(900);
  const r8 = await call(w2);
  if (codeOf(r8) !== "browser_closed") return fail(`w2 list_tabs after B closed: ${JSON.stringify(r8)}`);
  ok(8, "B closed, after grace w2 list_tabs → browser_closed");

  // 8a ── the next call lands on the browser that took over
  const r8a = await call(w2);
  if (fromOf(r8a) !== "C") return fail(`w2 list_tabs answered by ${fromOf(r8a)}: ${JSON.stringify(r8a)}`);
  ok("8a", "w2 list_tabs again → C");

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

  // 11 ── Chrome and Firefox together
  const { firefoxProof } = await import("../bridge-client.js");
  const { token } = JSON.parse(fs.readFileSync(LOCK, "utf8"));
  const fxOrigin = "moz-extension://22222222-2222-4222-8222-222222222222";
  const chrome = await fakeBrowser("chrome", { instanceId: "inst-chrome", browser: { name: "Chrome", hasWindow: true } });
  const firefox = await fakeBrowser(
    "firefox",
    { instanceId: "inst-firefox", browser: { name: "Firefox", hasWindow: true } },
    { prove: (challenge) => firefoxProof(token, fxOrigin, challenge), origin: fxOrigin },
  );
  const bindTo = async (fb, worker) => {
    await waitState(fb, 0, () => true, 3000, "linked");
    const from = states(fb).length;
    fb.ws.send(JSON.stringify({ type: "BROWSER_USE" }));
    await waitState(fb, from, (s) => s.state === "active", 3000, "active");
    const r = await call(worker);
    if (fromOf(r) !== fb.name) return fail(`${worker.name} is not bound to ${fb.name}: ${JSON.stringify(r)}`);
  };
  const clientA = spawnWorker("client-a");
  const clientB = spawnWorker("client-b");
  await bindTo(chrome, clientA);
  await bindTo(firefox, clientB);
  for (let i = 0; i < 5; i++) {
    const [a, b] = await Promise.all([call(clientA), call(clientB)]);
    if (fromOf(a) !== "chrome" || fromOf(b) !== "firefox") return fail(`round ${i}: A from ${fromOf(a)}, B from ${fromOf(b)}`);
  }
  const labels11 = lastState(chrome).browsers.map((x) => x.label);
  if (!labels11.includes("Chrome") || !labels11.includes("Firefox")) return fail(`labels: ${labels11.join(", ")}`);
  // Uploads. The workers only relay the paths; the broker, which owns the sockets, answers for the contents.
  const small = path.join(HOME, "note.txt");
  fs.writeFileSync(small, "hello");
  const large = path.join(HOME, "large.bin");
  fs.writeFileSync(large, Buffer.alloc(5_000_000, "x"));
  firefox.asksContents = true;
  for (const file of [small, large]) {
    for (const [fb, worker] of [[chrome, clientA], [firefox, clientB]]) {
      const from = toolCalls(fb).length;
      await Promise.all([call(worker, "upload_file", 20000, { selector: "#f", files: [file] }), call(worker, "click", 20000, { selector: "#go" })]);
      const order = toolCalls(fb).slice(from).map((m) => m.tool).join(" ");
      if (order !== "upload_file click") return fail(`${fb.name}, ${path.basename(file)}: ${order}`);
    }
  }
  const answers = () => firefox.seen.filter((m) => m.type === "UPLOAD_CONTENTS");
  const contents = answers();
  if (JSON.stringify(contents[0]?.fileData) !== JSON.stringify([{ name: "note.txt", type: "text/plain", base64: "aGVsbG8=" }])) {
    return fail(`Firefox's upload: ${JSON.stringify(contents[0])}`);
  }
  if (contents[1]?.fileData?.[0]?.base64.length !== Math.ceil(5_000_000 / 3) * 4) return fail("the large file did not arrive whole");
  const [forChrome, forFirefox] = [chrome, firefox].map((fb) => toolCalls(fb).find((m) => m.tool === "upload_file"));
  if (JSON.stringify(Object.keys(forChrome)) !== JSON.stringify(Object.keys(forFirefox))) return fail("the call frame differs between browsers");
  firefox.asksContents = false;
  // Chrome's own call, asked for by Firefox while it is pending.
  chrome.holdNext = 600;
  const before = answers().length;
  const pendingUpload = call(clientA, "upload_file", 20000, { selector: "#f", files: [small] });
  await waitFor(() => toolCalls(chrome).at(-1).tool === "upload_file", 3000, "Chrome's upload");
  firefox.ws.send(JSON.stringify({ type: "GET_UPLOAD_CONTENTS", id: toolCalls(chrome).at(-1).id }));
  await waitFor(() => answers().length > before, 3000, "a refusal");
  if (!answers().at(-1).error || answers().at(-1).fileData) return fail("Firefox was given the files of Chrome's call");
  await pendingUpload;
  ok("11a", "uploads keep their order, small and large; the broker sends contents on request, only to the call's own browser");

  firefox.ws.close();
  await sleep(900);
  const [a11, b11] = await Promise.all([call(clientA), call(clientB)]);
  if (fromOf(a11) !== "chrome") return fail(`A after Firefox closed: ${JSON.stringify(a11)}`);
  if (codeOf(b11) !== "browser_closed") return fail(`B after Firefox closed: ${JSON.stringify(b11)}`);
  const b11b = await call(clientB);
  if (codeOf(b11b) === "browser_closed" || !fromOf(b11b)) return fail(`B is told twice: ${JSON.stringify(b11b)}`);
  ok(11, "Chrome and Firefox: each client hears only its own; Firefox closing tells B once");

  console.log("PASS — multi browser");
  cleanup();
  process.exit(0);
}

main().catch((e) => fail(e.stack || e.message));
setTimeout(() => fail("overall timeout"), 90000).unref();
