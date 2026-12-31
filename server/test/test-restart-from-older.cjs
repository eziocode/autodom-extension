// A conversation that is open while an update lands keeps the tool list it was given. A
// server from before sessions restarts in place onto this one, and its client's list has no
// `session` and no `task`: every call after it has to work without them, also after the next
// in-place restart. Real files of released versions, the server as the port's holder and as
// a worker behind a broker.
//
// Usage:  node server/test/test-restart-from-older.cjs
// Needs the tags v8.6.2 and v9.0.0; a checkout without them says so and tests nothing of it.
require("../../tests/helpers/isolate.cjs"); // first: own home, temp and data folders
const cp = require("child_process");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const { linkBrowser } = require("../../tests/helpers/link.cjs");

const REPO = path.resolve(__dirname, "../..");
const VERSIONS = ["v8.6.2", "v9.0.0"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer().once("error", reject).listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => (port >= 9876 && port <= 9880 ? resolve(freePort()) : resolve(port)));
    });
  });
async function until(what, get, ms = 25000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    const got = await Promise.resolve().then(get).catch((err) => {
      if (err.final) throw err;
    });
    if (got) return got;
  }
  throw new Error(`timed out: ${what}`);
}
function assert(ok, what) {
  if (!ok) throw new Error(what);
}

// The released server's files, or null without its tag.
function released(tag, into) {
  const tar = cp.spawnSync("git", ["-C", REPO, "archive", tag, "server"], { maxBuffer: 1 << 28 });
  if (tar.status !== 0) return null;
  fs.mkdirSync(into, { recursive: true });
  assert(cp.spawnSync("tar", ["-x", "-C", into], { input: tar.stdout }).status === 0, "tar");
  const dir = path.join(into, "server");
  fs.symlinkSync(fs.realpathSync(path.join(REPO, "server", "node_modules")), path.join(dir, "node_modules"));
  return dir;
}

function setVersion(dir, version) {
  const file = path.join(dir, "package.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), version }, null, 2));
}

async function run(tag, broker) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "restart-older-"));
  const dir = released(tag, path.join(home, "app"));
  if (!dir) return console.log(`  not tested: this checkout has no tag ${tag}`);
  const port = await freePort();
  const env = {
    ...process.env, // this test's own home and temp folder (isolate.cjs), where its helpers find the server's token
    AUTODOM_HOME: path.join(home, "data"),
    AUTODOM_BROKER: broker, AUTODOM_SERVER_SELF_UPDATE: "0", AUTODOM_INACTIVITY_TIMEOUT: "0",
    AUTODOM_RESTART_CHECK_MS: "500", AUTODOM_RESTART_IDLE_MS: "300", AUTODOM_RESTART_SETTLE_MS: "300",
  };
  for (const name of ["AUTODOM_SESSIONS", "AUTODOM_SESSION_HANDOVER", "AUTODOM_RESTARTED_FROM"]) delete env[name];
  const proc = cp.spawn(process.execPath, [path.join(dir, "index.js"), "--port", String(port)], { cwd: home, env, stdio: ["pipe", "pipe", "pipe"] });
  let log = "";
  proc.stderr.on("data", (d) => (log += d));
  let buffer = "";
  const waiting = new Map();
  proc.stdout.on("data", (d) => {
    buffer += d;
    for (let i; (i = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(i + 1)) {
      const m = JSON.parse(buffer.slice(0, i));
      waiting.get(m.id)?.(m);
    }
  });
  let id = 0;
  const send = (m) => proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const mine = ++id;
      const timer = setTimeout(() => reject(new Error(`no answer to ${method}`)), 25000);
      waiting.set(mine, (m) => (clearTimeout(timer), resolve(m.result ?? m.error)));
      send({ id: mine, method, params });
    });
  const call = async (name, args = {}) => (await rpc("tools/call", { name, arguments: args })).content?.map((c) => c.text).join("\n") ?? "";
  const restarts = () => (log.match(/\] Restarting onto v/g) || []).length;
  // Three calls without an id. The broker restarts as well, in its own time, and drops the
  // browser then: it links again, as the extension does, and the call is made again.
  const threeCalls = async (when) => {
    const clicks = [];
    let browser = null;
    const link = async () => {
      browser = await until(`the browser links ${when}`, () => linkBrowser(port));
      browser.on("close", () => (browser = null));
      browser.on("message", (data) => {
        const m = JSON.parse(String(data));
        if (m.type !== "TOOL_CALL") return;
        if (m.tool === "click") clicks.push(m);
        browser?.send(JSON.stringify({ type: "TOOL_RESULT", id: m.id, result: { ok: true } }));
      });
      browser.send(JSON.stringify({ type: "KEEPALIVE", instanceId: "mock" }));
      await sleep(500);
    };
    for (const n of [1, 2, 3]) {
      await until(`call ${n} ${when}`, async () => {
        if (!browser) await link();
        const text = await call("click", { selector: `#n${n}` });
        if (/SESSION_|session: ses_/.test(text)) throw Object.assign(new Error(`call ${n} ${when}: ${text}`), { final: true });
        return /"ok":true/.test(text);
      });
    }
    browser?.close();
    assert(new Set(clicks.map((m) => m.clientId)).size === 1, `${when} the browser saw ${JSON.stringify(clicks)}`);
    return clicks[0].clientId;
  };
  try {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "some-app", version: "1" } });
    send({ method: "notifications/initialized" });
    assert(`v${init.serverInfo.version}` === tag, `it is ${init.serverInfo.version}`);
    const { tools } = await rpc("tools/list");
    assert(!("session" in tools.find((t) => t.name === "click").inputSchema.properties), "the old list has no session");
    await sleep(1500); // the port, or the broker

    // The update lands.
    for (const name of fs.readdirSync(path.join(REPO, "server"))) {
      if (!["node_modules", "test"].includes(name)) fs.cpSync(path.join(REPO, "server", name), path.join(dir, name), { recursive: true });
    }
    setVersion(dir, "9.90.1");
    await until("the first restart", () => restarts() === 1);
    const client = await threeCalls("after the update");
    setVersion(dir, "9.90.2");
    await until("the second restart", () => restarts() === 2);
    assert((await threeCalls("after the next one")) === client, "it is another client now");
    console.log(`  ok: ${tag}, ${broker === "1" ? "a worker" : "the port's holder"}`);
  } catch (err) {
    err.message += `\n${log.split("\n").slice(-20).join("\n")}`;
    throw err;
  } finally {
    proc.stdin.end();
    await sleep(300);
    proc.kill("SIGKILL");
  }
}

(async () => {
  for (const tag of VERSIONS) for (const broker of ["0", "1"]) await run(tag, broker);
  console.log("PASS: a conversation from before sessions goes on after the update");
  process.exit(0);
})().catch((err) => {
  console.error("FAIL:", err.message);
  process.exit(1);
});
