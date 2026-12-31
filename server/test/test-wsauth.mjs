import "../../tests/helpers/isolate.cjs"; // first: own home, temp and data folders
import readLock from "./read-lock.cjs";
import { WebSocket } from "ws";
import { spawn } from "child_process";
import { mkdtempSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { linkProof } from "../link-auth.js";

const PORT = 19876;
// A throwaway data folder, so the bridge never reads or writes the developer's ~/.autodom.
const AUTODOM_HOME = mkdtempSync(join(tmpdir(), "autodom-test-"));
process.on("exit", () => rmSync(AUTODOM_HOME, { recursive: true, force: true }));
const PACKAGED_CHROME_ORIGIN = "chrome-extension://kpjdffgogiajnkajnjneiboaincnaokf";
const CONFIGURED_MOZ_ORIGIN =
  "moz-extension://11111111-1111-1111-1111-111111111111";
const proc = spawn("node", ["index.js", "--port", String(PORT)], {
  cwd: new URL("..", import.meta.url),
  stdio: ["pipe", "pipe", "pipe"],
  env: {
    ...process.env,
    AUTODOM_HOME,
    AUTODOM_INACTIVITY_TIMEOUT: "0",
    AUTODOM_ALLOWED_EXTENSION_ORIGINS: CONFIGURED_MOZ_ORIGIN,
  },
});
let serverLog = "";
proc.stderr.on("data", (d) => {
  serverLog += d;
  process.stderr.write("[srv] " + d);
});
proc.on("exit", (c) => console.log("[srv exited]", c));

await new Promise((r) => setTimeout(r, 1500));

// Which gate let a socket in: only a "token" socket may ask the bridge to retire, and
// this one is no broker, so the two refusals differ.
function authBy(opts) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}${opts.path || ""}`, undefined, { headers: opts.headers || {} });
    const timer = setTimeout(() => finish("timeout"), 1500);
    const finish = (by) => { clearTimeout(timer); resolve(by); ws.terminate(); };
    const ask = () => ws.send(JSON.stringify({ type: "BRIDGE_RETIRE", id: "t" }));
    if (!opts.headers?.Origin) ws.on("open", ask);
    ws.on("message", (d) => {
      const m = JSON.parse(d);
      if (m.type === "LINK_CHALLENGE") ws.send(JSON.stringify(rightProof(m.challenge, opts.headers.Origin)));
      if (m.type === "LINK_OK") ask();
      if (m.type === "BRIDGE_RETIRE_RESULT") finish(/lockfile token/.test(m.error) ? "origin" : "token");
    });
    ws.on("error", () => finish("refused"));
  });
}

function tryConnect(opts, label) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}${opts.path||""}`, undefined, {
      headers: opts.headers || {},
    });
    let done = false;
    const finish = (result) => { if (!done) { done = true; resolve({ label, ...result }); ws.terminate(); } };
    ws.on("open", () => finish({ ok: true }));
    ws.on("unexpected-response", (req, res) => finish({ ok: false, status: res.statusCode }));
    ws.on("error", (e) => finish({ ok: false, err: e.message }));
    setTimeout(() => finish({ ok: false, err: "timeout" }), 1500);
  });
}

const lockPath = join(tmpdir(), `autodom-bridge-${PORT}.json`);
const lock = readLock(lockPath);
const st = statSync(lockPath);
const mode = (st.mode & 0o777).toString(8);

const results = [];
results.push(await tryConnect({}, "no-origin-no-token"));
results.push(await tryConnect({ headers: { Origin: "https://evil.example" } }, "evil-origin"));
results.push(await tryConnect({ headers: { Origin: PACKAGED_CHROME_ORIGIN } }, "packaged-chrome-origin"));
results.push(await tryConnect({ headers: { Origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } }, "unknown-chrome-origin"));
results.push(await tryConnect({ headers: { Origin: CONFIGURED_MOZ_ORIGIN } }, "configured-moz-origin"));
results.push(await tryConnect({ headers: { Origin: "moz-extension://22222222-2222-2222-2222-222222222222" } }, "unknown-moz-origin"));
const bearer = (token) => ({ headers: { Authorization: `Bearer ${token}` } });
results.push(await tryConnect(bearer(lock.token), "valid-token"));
results.push(await tryConnect(bearer("wrongtoken"), "wrong-token"));
results.push(await tryConnect({ path: `/?token=${lock.token}` }, "token-in-url"));

// ─── Challenge and proof ─────────────────────────────────────
// Every browser proves itself the same way. Here as Firefox, which gives every install
// a random origin: any of them may try, and the proof says whose it is.
const FX = "moz-extension://22222222-2222-2222-2222-222222222222";
const OTHER_FX = "moz-extension://33333333-3333-3333-3333-333333333333";
const checks = [];
const check = (label, ok, detail = "") => {
  checks.push(!!ok);
  console.log(`${ok ? "ok  " : "FAIL"} proof: ${label}${ok ? "" : ` ${detail}`}`);
};

// Opens a socket and keeps what the bridge sends on it.
function open({ origin = FX, token = null, port = PORT } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, undefined, { headers: { Origin: origin, ...(token && { Authorization: `Bearer ${token}` }) } });
  const got = [];
  const waiting = [];
  ws.on("message", (d) => {
    got.push(JSON.parse(d));
    waiting.splice(0).forEach((look) => look());
  });
  ws.on("error", () => {});
  const closed = new Promise((resolve) => ws.on("close", (code) => resolve(code)));
  const next = (type, ms = 3000) =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), ms);
      const look = () => {
        const found = got.find((m) => m.type === type);
        if (!found) return void waiting.push(look);
        clearTimeout(timer);
        resolve(found);
      };
      look();
      void closed.then(() => resolve(null));
    });
  const send = (m) => ws.send(typeof m === "string" ? m : JSON.stringify(m));
  return { ws, got, closed, next, send };
}
const within = (promise, ms = 3000) => Promise.race([promise, new Promise((r) => setTimeout(r, ms, "still open"))]);
const MINE = "e".repeat(64);
const proofFor = (challenge, origin = FX) => linkProof(lock.token, "browser", { port: PORT, origin, challenge });
const rightProof = (challenge, origin = FX) => ({ type: "LINK_PROOF", proof: proofFor(challenge, origin), challenge: MINE });
async function pending(opts) {
  const c = open(opts);
  c.challenge = (await c.next("LINK_CHALLENGE"))?.challenge;
  return c;
}
async function bridgeStatus() {
  const c = open({ origin: "", token: lock.token });
  c.ws.on("open", () => c.send({ type: "BRIDGE_STATUS", id: "s" }));
  const reply = await c.next("BRIDGE_STATUS_RESPONSE");
  c.ws.terminate();
  return reply?.status;
}

const linked = await pending();
check("the challenge is 32 random bytes", /^[0-9a-f]{64}$/.test(linked.challenge));
const usedProof = proofFor(linked.challenge);
linked.send(rightProof(linked.challenge));
check("the right proof is accepted, and answered with the server's own", (await linked.next("LINK_OK"))?.proof === linkProof(lock.token, "server", { port: PORT, origin: FX, challenge: MINE }));
linked.send({ type: "BRIDGE_RETIRE", id: "t" });
check("the socket is an extension, not a lock file holder", /lockfile token/.test((await linked.next("BRIDGE_RETIRE_RESULT"))?.error));
linked.send({ type: "KEEPALIVE", instanceId: "fx", browser: { name: "Firefox", hasWindow: true } });
check("the linked browser works as before", await linked.next("SERVER_INFO"));

const waitingFx = await pending();
check("each socket has its own challenge", waitingFx.challenge !== linked.challenge);
const seen = await bridgeStatus();
check("a pending socket is not listed", seen?.browsers.length === 1 && seen.browsers[0].instanceId === "fx", JSON.stringify(seen?.browsers));
waitingFx.ws.terminate();

const right = rightProof;
const refusals = {
  "no proof": () => ({ type: "LINK_PROOF", challenge: MINE }),
  "a wrong proof": (c) => ({ ...right(c), proof: "0".repeat(64) }),
  "no challenge for the server": (c) => ({ type: "LINK_PROOF", proof: proofFor(c) }),
  "a proof for another origin": (c) => right(c, OTHER_FX),
  "a proof for Chrome's extension": (c) => right(c, PACKAGED_CHROME_ORIGIN),
  "a proof for another port": (c) => ({ ...right(c), proof: linkProof(lock.token, "browser", { port: PORT + 1, origin: FX, challenge: c }) }),
  "the token itself": (c) => ({ ...right(c), proof: lock.token }),
  "a proof made for the server's side": (c) => ({ ...right(c), proof: linkProof(lock.token, "server", { port: PORT, origin: FX, challenge: c }) }),
  "a proof already used": () => ({ ...right(linked.challenge), proof: usedProof }),
  "a proof that is not text": (c) => ({ ...right(c), proof: [proofFor(c)] }),
  "the right proof in another message": (c) => ({ ...right(c), type: "KEEPALIVE" }),
  "a KEEPALIVE with a linked browser's id": () => ({ type: "KEEPALIVE", instanceId: "fx" }),
  "a tool message": () => ({ type: "TOOL_RESULT", id: 1, result: {} }),
  "a server request": () => ({ type: "BRIDGE_STATUS", id: "x" }),
  "a browser's sessions": () => ({ type: "SESSIONS", ids: ["ses_0123456789abcdef"], over: [] }),
  "a worker's hello": () => ({ type: "PROXY_HELLO", clientId: "mcp_0123456789abcdef", pid: process.pid, sessions: ["ses_0123456789abcdef"] }),
  "a list with the right proof": (c) => [right(c)],
  "text that is not JSON": (c) => `{"type":"LINK_PROOF","proof":${proofFor(c)}}`,
  "a proof message over the size cap": (c) => ({ ...right(c), pad: "x".repeat(4096) }),
};
// What an extension from before the proof is told, in answer to its KEEPALIVE.
const TO_AN_OLD_ONE = new Set(["SELF_UPDATE_RESULT", "PORT_BUSY_OTHER_BROWSER"]);
for (const [label, message] of Object.entries(refusals)) {
  const c = await pending();
  c.send(message(c.challenge));
  c.send(right(c.challenge)); // too late: the challenge is spent
  const code = await within(c.closed);
  const told = c.got.filter((m) => !TO_AN_OLD_ONE.has(m.type));
  check(`refused: ${label}`, (code === 1008 || code === 1006) && told.length === 1, `code ${code}, got ${JSON.stringify(c.got.map((m) => m.type))}`);
}
const after = await bridgeStatus();
check("the linked browser was not displaced", after?.browsers.length === 1 && linked.ws.readyState === WebSocket.OPEN);

const seenAfter = await bridgeStatus();
check("nobody was let in as a worker", seenAfter && !seenAfter.proxies.some((p) => p.clientId === "mcp_0123456789abcdef"), JSON.stringify(seenAfter?.proxies));

for (const [label, opts] of Object.entries({
  "a malformed add-on origin": { headers: { Origin: "moz-extension://not-a-uuid" } },
  "a web origin that contains one": { headers: { Origin: `https://evil.example/${FX}` } },
})) {
  const r = await tryConnect(opts, label);
  check(`refused at the upgrade: ${label}`, !r.ok && r.status === 401, JSON.stringify(r));
}

const chrome = await pending({ origin: PACKAGED_CHROME_ORIGIN });
chrome.send(rightProof(chrome.challenge, FX));
check("refused: Firefox's proof on a socket of Chrome's extension", (await within(chrome.closed)) === 1008 && chrome.got.length === 1);

for (const [who, origin] of [["an origin allowed by hand", CONFIGURED_MOZ_ORIGIN], ["the packaged Chrome extension", PACKAGED_CHROME_ORIGIN]]) {
  const c = await pending({ origin });
  check(`${who} has to prove itself too`, c.challenge && c.got.length === 1);
  c.ws.terminate();
}

const fourth = await Promise.all(Array.from({ length: 4 }, () => pending()));
check("four add-ons of unknown Firefox origins may wait at once", fourth.every((c) => c.challenge));
check("one more is refused at the upgrade", (await tryConnect({ headers: { Origin: FX } }, "over the cap")).status === 401);
const known = await Promise.all(Array.from({ length: 8 }, () => pending({ origin: PACKAGED_CHROME_ORIGIN })));
check("they take no place from the origins that are known: eight more may wait", known.every((c) => c.challenge));
check("and no ninth", (await tryConnect({ headers: { Origin: PACKAGED_CHROME_ORIGIN } }, "over the other cap")).status === 401);
check("the cap does not stop a program with the token", (await tryConnect(bearer(lock.token), "a program at the cap")).ok);
const crowd = [...fourth, ...known];

// A broker with nothing linked leaves by itself; a waiting socket must not hold it.
const BROKER_PORT = 19894;
const broker = spawn("node", ["index.js", "--bridge-only", "--port", String(BROKER_PORT)], {
  cwd: new URL("..", import.meta.url),
  stdio: "ignore",
  env: { ...process.env, AUTODOM_HOME, AUTODOM_BROKER_ORPHAN_EXIT_MS: "3000" },
});
const brokerGone = new Promise((resolve) => broker.on("exit", () => resolve("gone")));
process.on("exit", () => broker.kill());
const started = Date.now();
let holding = {};
while (!holding.challenge && Date.now() - started < 5000) {
  holding = await pending({ port: BROKER_PORT });
  if (!holding.challenge) await new Promise((r) => setTimeout(r, 100));
}
check("a pending socket does not keep a broker alive", holding.challenge && (await within(brokerGone, 8000)) === "gone");

const codes = await Promise.all(crowd.map((c) => within(c.closed, 12000)));
check("a pending socket is closed after 10 s", codes.every((c) => c === 1008) && crowd.every((c) => c.got.length === 1), codes.join());
const again = await pending();
check("then there is room again", again.challenge);
again.ws.terminate();
linked.ws.terminate();
const gates = [await authBy(bearer(lock.token)), await authBy({ headers: { Origin: PACKAGED_CHROME_ORIGIN } })];
console.log("let in by:", gates.join(" "));

console.log("lockfile mode:", mode, "token len:", lock.token?.length);
for (const r of results) console.log(JSON.stringify(r));

// Reject at the transport layer, before allocating/parsing the entire JSON
// message. An invalid frame must close only that connection, not the bridge.
const oversizedCode = await new Promise((resolve) => {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`, { headers: { Authorization: `Bearer ${lock.token}` } });
  const timer = setTimeout(() => { ws.terminate(); resolve(0); }, 5000);
  ws.on("open", () => ws.send(Buffer.alloc(32 * 1024 * 1024 + 1, 32)));
  ws.on("error", () => {});
  ws.on("close", (code) => { clearTimeout(timer); resolve(code); });
});
results.push(await tryConnect(bearer(lock.token), "valid-after-oversized"));
console.log("oversized frame close code:", oversizedCode);

// An allowed origin is only let in to prove itself: test-link-proof.cjs.
const expected = {
  "no-origin-no-token": false,
  "evil-origin": false,
  "packaged-chrome-origin": true,
  "unknown-chrome-origin": false,
  "configured-moz-origin": true,
  "unknown-moz-origin": true, // its first message has to be the proof
  "valid-token": true,
  "wrong-token": false,
  "token-in-url": false,
  "valid-after-oversized": true,
};
let pass = gates.join() === "token,origin" && checks.every(Boolean) && !/[0-9a-f]{64}/.test(serverLog) && mode === "600" && lock.token?.length === 64 && oversizedCode === 1009;
for (const r of results) if (!!r.ok !== expected[r.label]) pass = false;
console.log(pass ? "PASS" : "FAIL");
proc.kill();
process.exit(pass ? 0 : 1);
