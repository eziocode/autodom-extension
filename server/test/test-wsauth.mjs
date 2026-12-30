import { WebSocket } from "ws";
import { spawn } from "child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { firefoxToken } from "../bridge-client.js";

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
    ws.on("open", () => ws.send(JSON.stringify({ type: "BRIDGE_RETIRE", id: "t" })));
    ws.on("message", (d) => {
      const m = JSON.parse(d);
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
const lock = JSON.parse(readFileSync(lockPath, "utf8"));
const st = statSync(lockPath);
const mode = (st.mode & 0o777).toString(8);

const results = [];
results.push(await tryConnect({}, "no-origin-no-token"));
results.push(await tryConnect({ headers: { Origin: "https://evil.example" } }, "evil-origin"));
results.push(await tryConnect({ headers: { Origin: PACKAGED_CHROME_ORIGIN } }, "packaged-chrome-origin"));
results.push(await tryConnect({ headers: { Origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } }, "unknown-chrome-origin"));
results.push(await tryConnect({ headers: { Origin: CONFIGURED_MOZ_ORIGIN } }, "configured-moz-origin"));
results.push(await tryConnect({ headers: { Origin: "moz-extension://22222222-2222-2222-2222-222222222222" } }, "unknown-moz-origin"));
results.push(await tryConnect({ path: `/?token=${lock.token}` }, "valid-token"));
results.push(await tryConnect({ path: `/?token=wrongtoken` }, "wrong-token"));

// Firefox gives every install a random origin, so its token decides.
const MOZ = { Origin: "moz-extension://22222222-2222-2222-2222-222222222222" };
const fxToken = firefoxToken(lock.token);
const fx = { path: `/?token=${fxToken}`, headers: MOZ };
results.push(await tryConnect(fx, "firefox-token"));
results.push(await tryConnect({ headers: MOZ }, "firefox-no-token"));
results.push(await tryConnect({ path: `/?token=${"0".repeat(64)}`, headers: MOZ }, "firefox-wrong-token"));
results.push(await tryConnect({ path: fx.path }, "firefox-token-no-origin"));
results.push(await tryConnect({ path: fx.path, headers: { Origin: "https://evil.example" } }, "firefox-token-web-origin"));
results.push(await tryConnect({ path: fx.path, headers: { Origin: "https://evil.example/moz-extension://22222222-2222-2222-2222-222222222222" } }, "firefox-token-lookalike-origin"));
results.push(await tryConnect({ path: fx.path, headers: { Origin: "moz-extension://not-a-uuid" } }, "firefox-token-bad-moz-origin"));
results.push(await tryConnect({ path: fx.path, headers: { Origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } }, "firefox-token-chrome-origin"));
const gates = [await authBy(fx), await authBy({ path: `/?token=${lock.token}` }), await authBy({ headers: { Origin: PACKAGED_CHROME_ORIGIN } })];
console.log("let in by:", gates.join(" "));

console.log("lockfile mode:", mode, "token len:", lock.token?.length);
for (const r of results) console.log(JSON.stringify(r));

// Reject at the transport layer, before allocating/parsing the entire JSON
// message. An invalid frame must close only that connection, not the bridge.
const oversizedCode = await new Promise((resolve) => {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/?token=${lock.token}`);
  const timer = setTimeout(() => { ws.terminate(); resolve(0); }, 5000);
  ws.on("open", () => ws.send(Buffer.alloc(32 * 1024 * 1024 + 1, 32)));
  ws.on("error", () => {});
  ws.on("close", (code) => { clearTimeout(timer); resolve(code); });
});
results.push(await tryConnect({ path: `/?token=${lock.token}` }, "valid-after-oversized"));
console.log("oversized frame close code:", oversizedCode);

const expected = {
  "no-origin-no-token": false,
  "evil-origin": false,
  "packaged-chrome-origin": true,
  "unknown-chrome-origin": false,
  "configured-moz-origin": true,
  "unknown-moz-origin": false,
  "valid-token": true,
  "wrong-token": false,
  "valid-after-oversized": true,
  "firefox-token": true,
  "firefox-no-token": false,
  "firefox-wrong-token": false,
  "firefox-token-no-origin": false,
  "firefox-token-web-origin": false,
  "firefox-token-lookalike-origin": false,
  "firefox-token-bad-moz-origin": false,
  "firefox-token-chrome-origin": false,
};
let pass = gates.join() === "origin,token,origin" && !/[0-9a-f]{64}/.test(serverLog) && mode === "600" && lock.token?.length === 64 && oversizedCode === 1009;
for (const r of results) if (!!r.ok !== expected[r.label]) pass = false;
console.log(pass ? "PASS" : "FAIL");
proc.kill();
process.exit(pass ? 0 : 1);
