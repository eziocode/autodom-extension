import "../../tests/helpers/isolate.cjs"; // first: own home, temp and data folders
import { WebSocket } from "ws";
import { spawn } from "child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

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
proc.stderr.on("data", (d) => process.stderr.write("[srv] " + d));
proc.on("exit", (c) => console.log("[srv exited]", c));

await new Promise((r) => setTimeout(r, 1500));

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
const bearer = (token) => ({ headers: { Authorization: `Bearer ${token}` } });
results.push(await tryConnect(bearer(lock.token), "valid-token"));
results.push(await tryConnect(bearer("wrongtoken"), "wrong-token"));
results.push(await tryConnect({ path: `/?token=${lock.token}` }, "token-in-url"));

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
  "unknown-moz-origin": false,
  "valid-token": true,
  "wrong-token": false,
  "token-in-url": false,
  "valid-after-oversized": true,
};
let pass = mode === "600" && lock.token?.length === 64 && oversizedCode === 1009;
for (const r of results) if (!!r.ok !== expected[r.label]) pass = false;
console.log(pass ? "PASS" : "FAIL");
proc.kill();
process.exit(pass ? 0 : 1);
