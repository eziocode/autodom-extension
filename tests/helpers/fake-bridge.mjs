// Shared by the bridge tests: the real server on a free port plus a fake
// extension on its WebSocket that answers TOOL_CALL frames, driven over MCP
// stdio. Returns { call(tool, args), approve(confirmId), tools(), instructions, frames, stop() }.
// opts.join: a bridge from here; this one is a second client of the same port, without
// an extension of its own. opts.worker with opts.port: the same by port alone.
// opts.undecided: asked for the page, the browser cannot say yet whether it is a normal window.
// opts.timeoutMs: the longest wait for a reply (20 s).
// AUTODOM_SESSIONS=single by default: a test that is not about sessions makes one
// conversation and passes no id.
import "./isolate.cjs"; // in any case; a test loads it before everything else
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { freePort } from "./free-port.mjs";
import { linkBrowser } from "./link.cjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const EXT_ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";

export async function startBridge(onToolCall, extraEnv = {}, opts = {}) {
  const home = opts.join?.home ?? (await mkdtemp(join(tmpdir(), "autodom-undo-e2e-")));
  // One the system gives out: another run of the tests may be going on beside this one,
  // and a server that finds its port taken joins the bridge that has it.
  const PORT = opts.join?.port ?? opts.port ?? (await freePort());
  const child = spawn(process.execPath, [resolve(root, "server/index.js"), "--port", String(PORT)], {
    env: { ...process.env, AUTODOM_HOME: home, AUTODOM_BROKER: "0", AUTODOM_AUDIT: "0", AUTODOM_TOOL_ERROR_LOG: join(home, "tool-errors.log"), AUTODOM_SESSIONS: "single", AUTODOM_ALLOWED_EXTENSION_ORIGINS: EXT_ORIGIN, ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
  });
  // An unread stderr pipe fills up and stalls the server.
  child.stderr.resume();
  let buf = "";
  const waiting = new Map();
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id != null && waiting.has(msg.id)) {
        waiting.get(msg.id)(msg);
        waiting.delete(msg.id);
      }
    }
  });
  let rpcId = 0;
  const rpc = (method, params) =>
    new Promise((res, rej) => {
      const id = ++rpcId;
      const t = setTimeout(() => rej(new Error(`timeout ${method}`)), opts.timeoutMs ?? 20000);
      waiting.set(id, (m) => (clearTimeout(t), res(m)));
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  // The client gives up on its last request, and waits for it no longer.
  rpc.cancelLast = async () => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: rpcId, reason: "test" } }) + "\n");
    waiting.get(rpcId)?.({ cancelled: true });
    waiting.delete(rpcId);
  };
  // initialize:false skips the handshake, for 2026-07-28 requests that carry
  // their own client identity in _meta (send those with `rpc`).
  let init = { result: {} };
  if (opts.initialize !== false) {
    init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: opts.clientInfo === undefined ? { name: "undo-e2e", version: "1" } : opts.clientInfo });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  }

  // The fake extension.
  const frames = [];
  const asked = new Map(); // confirmId -> APPROVAL_REQUEST
  // Waits for the server's token, so for the server; a failure ends the test instead of the server living on.
  const ws = opts.join || opts.worker ? null : await linkBrowser(PORT, { origin: EXT_ORIGIN }).catch((err) => {
    child.kill("SIGKILL");
    throw err;
  });
  ws?.on("message", async (data) => {
    const msg = JSON.parse(String(data));
    if (msg.type === "APPROVAL_REQUEST") asked.set(msg.confirmId, msg);
    if (msg.type !== "TOOL_CALL") return;
    // Which page a call would act on: asked before it is held, and does nothing.
    if (msg.tool === "__approval_page") {
      ws.send(JSON.stringify({ type: "TOOL_RESULT", id: msg.id, result: opts.refused ? { refused: opts.refused } : { page: opts.page?.() ?? { site: "page.test", tabId: 1 }, ...(opts.undecided && { __private: "unknown" }) } }));
      return;
    }
    frames.push(msg);
    // What the handler puts in msg.frame is sent beside the result.
    msg.frame = {};
    const result = await onToolCall(msg);
    ws.send(JSON.stringify({ type: "TOOL_RESULT", id: msg.id, result, ...msg.frame }));
  });
  ws?.send(JSON.stringify({ type: "KEEPALIVE", instanceId: "undo-e2e", features: ["domains", "approvals"] }));
  await new Promise((r) => setTimeout(r, 300));

  const call = async (name, args) => {
    const r = await rpc("tools/call", { name, arguments: args });
    const text = r.result?.content?.find((c) => c.type === "text")?.text ?? JSON.stringify(r.error || r.result);
    try { return JSON.parse(text); } catch { return text; }
  };
  // The user answers a held call in the side panel; confirm_action then runs it.
  const approve = async (confirmId, approved = true) => {
    for (let i = 0; i < 80 && !asked.has(confirmId); i++) await new Promise((r) => setTimeout(r, 25));
    const request = asked.get(confirmId);
    assert.ok(request, "the user was asked");
    ws.send(JSON.stringify({ type: "APPROVAL_DECISION", clientId: request.clientId, confirmId, approved }));
  };
  const stop = async () => {
    try { ws.close(); } catch {}
    const exited = new Promise((r) => child.once("exit", r));
    child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGKILL"), 2000);
    await exited;
    clearTimeout(force);
    if (!opts.join) await rm(home, { recursive: true, force: true });
  };
  // The server crashes: its folder stays, for the next one with { AUTODOM_HOME: home }.
  const kill = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((r) => child.once("exit", r));
    child.kill("SIGKILL");
    await exited;
    try { ws.close(); } catch {}
  };
  const tools = async () => (await rpc("tools/list", {})).result.tools.map((t) => t.name);
  // The whole tools/list payload (schemas and descriptions), as a client receives it.
  const listTools = async () => (await rpc("tools/list", {})).result.tools;
  // The raw MCP result (content blocks included), for tools that return images.
  const callRaw = async (name, args) => (await rpc("tools/call", { name, arguments: args })).result;
  // Frames the fake extension sends to the server (STEP_FRAME, STEPS_DROP, ...).
  const send = (frame) => ws.send(JSON.stringify(frame));
  // A second browser, proven, before its first KEEPALIVE.
  const linkOther = () => linkBrowser(PORT, { origin: EXT_ORIGIN });
  return { call, approve, callRaw, rpc, send, ws, linkOther, home, port: PORT, frames, stop, kill, tools, listTools, instructions: init.result?.instructions || "" };
}

