// Starts the real server with a fake extension linked to it, for process tests.
// Everything it writes (lock files, logs, ~/.autodom) goes to one throwaway folder.
//
//   const h = await startBridge({ port, env, args, features, meta });
//   h.frames            every TOOL_CALL frame the fake extension received
//   h.reply = (m) => r  the result for a TOOL_CALL (default { success: true })
//   h.approvals         every APPROVAL_REQUEST it received; h.withdrawn: the APPROVAL_DONE ones
//   h.decide(req, yes)  the user's answer to one of them, as the side panel sends it
//   await h.call(tool, args)  an MCP tools/call over stdio, parsed
//   await h.stop()
require("../../tests/helpers/isolate.cjs"); // first: own home, temp and data folders
const cp = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const WebSocket = require("ws");

const SERVER_DIR = path.resolve(__dirname, "..");
const EXTENSION_ORIGIN = "chrome-extension://kpjdffgogiajnkajnjneiboaincnaokf";
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "harness", version: "1" },
  "io.modelcontextprotocol/clientCapabilities": {},
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeRoot() {
  // Short and real: macOS's tmpdir is a symlinked long path.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "adh-")));
  fs.mkdirSync(path.join(root, "tmp"));
  return root;
}

function baseEnv(root, extra) {
  const env = {
    ...process.env,
    TMPDIR: path.join(root, "tmp"),
    TEMP: path.join(root, "tmp"),
    TMP: path.join(root, "tmp"),
    AUTODOM_HOME: path.join(root, "home"),
    AUTODOM_AUTO_RESTART: "0",
    AUTODOM_SERVER_SELF_UPDATE: "0",
    AUTODOM_INACTIVITY_TIMEOUT: "0",
    AUTODOM_BROKER: "0",
  };
  for (const k of Object.keys(env)) {
    if (/^AUTODOM_(TOKEN|CLIENT_ID|LAUNCHER_PID|HTTP_|MCP_HTTP_PORT|ALLOWED_|BLOCKED_|CONFIRM_MODE)/.test(k)) delete env[k];
  }
  return { ...env, ...extra };
}

async function linkExtension(port, { features, instanceId = "inst_harness" } = {}) {
  for (let i = 0; i < 75; i++) {
    const ws = await new Promise((resolve) => {
      const w = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { Origin: EXTENSION_ORIGIN } });
      w.once("open", () => resolve(w));
      w.once("error", () => resolve(null));
    });
    if (ws) {
      ws.send(
        JSON.stringify({
          type: "KEEPALIVE",
          instanceId,
          browser: { name: "Fake", hasWindow: true },
          ...(features ? { features } : {}),
        }),
      );
      return ws;
    }
    await sleep(200);
  }
  throw new Error(`no bridge on port ${port}`);
}

async function startBridge({ port, env = {}, args = [], features = ["domains", "approvals"], root = makeRoot(), link = true, meta = META }) {
  const proc = cp.spawn(process.execPath, ["index.js", "--port", String(port), ...args], {
    cwd: SERVER_DIR,
    env: baseEnv(root, env),
    stdio: ["pipe", "pipe", "pipe"],
  });
  // A test that crashes must not leave its server, and so its port, behind.
  process.on("exit", () => proc.kill("SIGKILL"));
  let out = "";
  const h = { root, proc, frames: [], approvals: [], withdrawn: [], err: "", reply: () => ({ success: true }), ws: null };
  proc.stdout.on("data", (d) => (out += d));
  proc.stderr.on("data", (d) => (h.err += d));

  if (link) {
    h.ws = await linkExtension(port, { features });
    h.ws.on("message", (data) => {
      const m = JSON.parse(data);
      if (m.type === "APPROVAL_REQUEST") h.approvals.push(m);
      if (m.type === "APPROVAL_DONE") h.withdrawn.push(m);
      if (m.type !== "TOOL_CALL") return;
      h.frames.push(m);
      h.ws.send(JSON.stringify({ type: "TOOL_RESULT", id: m.id, result: h.reply(m) }));
    });
    await sleep(200);
  }

  h.decide = ({ clientId, confirmId }, approved) =>
    h.ws.send(JSON.stringify({ type: "APPROVAL_DECISION", clientId, confirmId, approved }));

  let id = 0;
  h.call = async (name, args = {}) => {
    const mine = ++id;
    proc.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: mine, method: "tools/call", params: { name, arguments: args, _meta: meta } }) + "\n",
    );
    for (let i = 0; i < 400; i++) {
      for (const line of out.split("\n")) {
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m.id !== mine) continue;
        const text = m.result?.content?.[0]?.text ?? JSON.stringify(m.error ?? m.result);
        try {
          return JSON.parse(text);
        } catch {
          return text;
        }
      }
      await sleep(25);
    }
    throw new Error(`no reply to ${name}\n${h.err.split("\n").slice(-12).join("\n")}`);
  };

  h.stop = async ({ keepRoot = false } = {}) => {
    try {
      h.ws?.terminate();
    } catch {}
    const gone = new Promise((r) => (proc.exitCode !== null ? r() : proc.once("exit", r)));
    proc.stdin.end();
    proc.kill("SIGTERM");
    await Promise.race([gone, sleep(4000).then(() => proc.kill("SIGKILL"))]);
    if (!keepRoot) fs.rmSync(root, { recursive: true, force: true });
  };
  return h;
}

/** check(name, ok, detail) prints a line; done() exits 1 when any failed. */
function checker() {
  let failed = 0;
  let count = 0;
  return {
    check(name, ok, detail) {
      count++;
      if (!ok) failed++;
      console.log(`${ok ? "PASS" : "FAIL"} - ${name}${ok || detail === undefined ? "" : `: ${JSON.stringify(detail)?.slice(0, 220)}`}`);
    },
    done() {
      console.log(`${count - failed}/${count} passed`);
      process.exit(failed ? 1 : 0);
    },
  };
}

module.exports = { startBridge, linkExtension, checker, makeRoot, baseEnv, sleep, META, SERVER_DIR, EXTENSION_ORIGIN };
