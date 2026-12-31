// Primary + proxy bridges (two IDEs) both running old code when an update
// lands. One RESTART_STALE request must move BOTH onto the new version, keep
// both IDEs' pipes working, and leave exactly one primary with the proxy
// re-joined to it.
//
// Before that the joined one restarts alone, with a session of its own: its client
// is alive, so the browser must not be left counting the time of a gone server.
require("../../tests/helpers/isolate.cjs"); // first: own home, temp and data folders
const cp = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const WebSocket = require("ws");
// A throwaway data folder, so the bridge never reads or writes the developer's ~/.autodom.
const AUTODOM_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "autodom-test-"));
process.on("exit", () => fs.rmSync(AUTODOM_HOME, { recursive: true, force: true }));

const PORT = 19897;
const LOCK = path.join(os.tmpdir(), `autodom-bridge-${PORT}.json`);
fs.rmSync(LOCK, { force: true });

const REAL = path.resolve(__dirname, "..");
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "autodom-fleet-"));
const DIR = path.join(ROOT, "server");
fs.mkdirSync(DIR);
for (const f of ["index.js", "self-restart.js", "update-utils.js", "bridge-reaper.js", "broker-spawn.js", "native-host.js", "bridge-client.js", "link-auth.js", "http-guard.js", "redact.js", "domain-policy.js", "tool-tiers.js", "approvals.js", "file-access.js", "cli-args.js", "page-text.js", "provider-url.js", "automation-store.js", "har-export.js", "viewer-app.js", "upload-bytes.js", "timing-stats.js", "browser-registry.js", "step-trail.js", "tool-args.js", "client-profile.js", "guide.js", "site-memory.js", "sessions.js", "waiting-sessions.js", "provider-tuning.js", "cli-resolver.js", "cli-detector.js", "app-home.js", "browser-name.js", "native-host-install.js", "package.json"]) {
  fs.copyFileSync(path.join(REAL, f), path.join(DIR, f));
}
fs.cpSync(path.join(REAL, "atk"), path.join(DIR, "atk"), { recursive: true });
fs.cpSync(path.join(REAL, "codemode"), path.join(DIR, "codemode"), { recursive: true });
fs.symlinkSync(path.join(REAL, "node_modules"), path.join(DIR, "node_modules"));
const writeVersion = (v) => {
  const pkg = JSON.parse(fs.readFileSync(path.join(DIR, "package.json"), "utf8"));
  pkg.version = v;
  fs.writeFileSync(path.join(DIR, "package.json"), JSON.stringify(pkg, null, 2));
};
writeVersion("9.1.1");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clients = [];
function ide(name, extra = {}) {
  const proc = cp.spawn("node", [path.join(DIR, "index.js"), "--port", String(PORT)], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, AUTODOM_SESSIONS: "strict", AUTODOM_HOME, AUTODOM_INACTIVITY_TIMEOUT: "0", AUTODOM_RESTART_IDLE_MS: "200", AUTODOM_BROKER: "0", ...extra },
  });
  const c = { name, proc, waiters: new Map(), nextId: 1, buf: "", err: [] };
  proc.stderr.on("data", (d) => c.err.push(String(d)));
  proc.stdout.on("data", (d) => {
    c.buf += d.toString();
    let nl;
    while ((nl = c.buf.indexOf("\n")) >= 0) {
      const line = c.buf.slice(0, nl); c.buf = c.buf.slice(nl + 1);
      try {
        const m = JSON.parse(line);
        if (m.id !== undefined && c.waiters.has(m.id)) { c.waiters.get(m.id)(m); c.waiters.delete(m.id); }
      } catch (_) {}
    }
  });
  c.rpc = (method, params, ms = 15000) => new Promise((resolve, reject) => {
    const id = c.nextId++;
    const t = setTimeout(() => reject(new Error(`${name}: timeout on ${method}`)), ms);
    c.waiters.set(id, (m) => { clearTimeout(t); resolve(m); });
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  c.notify = (method) => proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
  c.diag = async () => {
    const r = await c.rpc("tools/call", { name: "autodom_diagnostics", arguments: {} });
    const { bridge } = JSON.parse(r.result.content[0].text);
    if (bridge.pid !== proc.pid) successors.add(bridge.pid);
    return bridge;
  };
  clients.push(c);
  return c;
}
const successors = new Set(); // a killed relay leaves its successor behind, on the port
function cleanup() {
  for (const c of clients) try { c.proc.kill("SIGKILL"); } catch (_) {}
  for (const pid of successors) try { process.kill(pid, "SIGKILL"); } catch (_) {}
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch (_) {}
  fs.rmSync(LOCK, { force: true });
}
function fail(msg) {
  console.error("FAIL:", msg);
  for (const c of clients) console.error(`--- ${c.name} stderr ---\n${c.err.join("").split("\n").slice(-12).join("\n")}`);
  cleanup();
  process.exit(1);
}

async function handshake(c) {
  const init = await c.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: c.name, version: "1" } });
  if (!init.result) throw new Error(`${c.name}: initialize failed`);
  c.notify("notifications/initialized");
}

async function main() {
  const a = ide("ide-a");
  await sleep(1800);
  const b = ide("ide-b", { AUTODOM_RESTART_CHECK_MS: "500", AUTODOM_RESTART_SETTLE_MS: "0" });
  await sleep(1500);
  await handshake(a);
  await handshake(b);
  const [da, db] = [await a.diag(), await b.diag()];
  if (da.role !== "primary" || db.role !== "proxy") return fail(`roles: ${da.role}/${db.role}`);

  const lock = JSON.parse(fs.readFileSync(LOCK, "utf8"));
  const ext = new WebSocket(`ws://127.0.0.1:${PORT}`, { headers: { Authorization: `Bearer ${lock.token}` } });
  const seen = [];
  ext.on("message", (m) => {
    const raw = JSON.parse(m.toString());
    for (const msg of [].concat(raw)) {
      seen.push(msg);
      // Answer proxied diagnostics so no call stays in flight (a busy bridge
      // rightly postpones its restart).
      if (msg.type === "TOOL_CALL") ext.send(JSON.stringify({ type: "TOOL_RESULT", id: msg.id, result: {} }));
    }
  });
  await new Promise((resolve, reject) => ext.on("open", resolve).on("error", reject));
  ext.send(JSON.stringify({ type: "KEEPALIVE", instanceId: "mock" }));
  ext.send(JSON.stringify({ type: "SESSIONS", ids: [] }));
  await sleep(200);
  const reply = JSON.stringify((await b.rpc("tools/call", { name: "click", arguments: { selector: "#a", task: "b" } })).result);
  const session = /session: (ses_[0-9a-f]{16})/.exec(reply)?.[1];
  if (!session) return fail(`ide-b got no session: ${reply}`);

  writeVersion("9.1.2");
  await sleep(5000);
  const alone = await b.diag();
  if (alone.version !== "9.1.2" || alone.role !== "proxy") return fail(`ide-b alone: ${alone.version} ${alone.role}`);
  if ((await a.diag()).version !== "9.1.1") return fail("ide-a restarted too early for this test");
  const gone = seen.filter((m) => m.type === "CLIENT_GONE");
  if (gone.length) return fail(`a restarting worker was reported as gone: ${JSON.stringify(gone)}`);
  if (!seen.some((m) => m.type === "SESSIONS_SERVED" && m.ids.includes(session))) return fail("the browser was not told that the session has a server");

  writeVersion("9.1.3");
  ext.send(JSON.stringify({ type: "RESTART_STALE", id: 3 }));
  for (let i = 0; !seen.some((m) => m.type === "RESTART_STALE_RESULT"); i++) {
    if (i > 50) return fail("no RESTART_STALE_RESULT");
    await sleep(100);
  }

  await sleep(7000);
  const [na, nb] = [await a.diag(), await b.diag()];
  if (na.version !== "9.1.3" || nb.version !== "9.1.3") return fail(`versions after restart: ${na.version}/${nb.version}`);
  if (na.pid === da.pid || nb.pid === db.pid) return fail("a bridge kept its old pid");
  const roles = [na.role, nb.role].sort().join("+");
  if (roles !== "primary+proxy") return fail(`roles after restart: ${roles}`);
  for (const c of [a, b]) if (!(await c.rpc("tools/list", {})).result?.tools?.length) return fail(`${c.name}: tools/list empty`);

  console.log(`PASS — primary and proxy both moved to 9.1.3 (${na.role}/${nb.role}), IDE pipes intact`);
  cleanup();
  process.exit(0);
}
main().catch((e) => fail(e.stack || e.message));
setTimeout(() => fail("overall timeout"), 80000).unref();
