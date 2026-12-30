// Reaching a running bridge from another local process: read the lock file the primary writes
// (OS temp folder, autodom-bridge-<port>.json) and ask it for BRIDGE_STATUS over its WebSocket
// with the lock file's token, or ask it to retire (BRIDGE_RETIRE). Shared by the native helper
// (native-host.js) and `autodom setup` (setup/cli.js). Never throws: a missing lock or an
// unreachable bridge is null (status) or { ok: false } (retire).
import { createHmac } from "crypto";
import { promises as fs } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { WebSocket } from "ws";

export function bridgeLockPath(port) {
  return join(tmpdir(), `autodom-bridge-${port}.json`);
}

/** The lock file of the bridge on `port` ({ pid, port, token, serverPath, … }), or null. */
export async function readBridgeLock(port) {
  try {
    return JSON.parse(await fs.readFile(bridgeLockPath(port), "utf8"));
  } catch {
    return null;
  }
}

/**
 * What the AutoDOM add-on in Firefox signs in with, made from the bridge's own token. The bridge
 * accepts it only from a moz-extension:// origin, and as an extension, never as a lock file holder.
 */
export function firefoxToken(authToken) {
  return createHmac("sha256", authToken).update("autodom-firefox-extension").digest("hex");
}

/** Ask a primary for BRIDGE_STATUS using the token from its lock file; null on any failure. */
export function queryBridgeStatus(port, token, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.terminate();
      } catch {}
      resolve(value);
    };
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`,
    );
    const timer = setTimeout(() => finish(null), timeoutMs);
    ws.on("open", () => {
      ws.send(JSON.stringify({ type: "BRIDGE_STATUS", id: "native-host" }));
    });
    ws.on("message", (data) => {
      try {
        const msg = JSON.parse(data.toString("utf8"));
        if (msg?.type === "BRIDGE_STATUS_RESPONSE") finish(msg.status || null);
      } catch {}
    });
    ws.on("error", () => finish(null));
    ws.on("close", () => finish(null));
  });
}

/**
 * Ask the bridge on `port` to retire (BRIDGE_RETIRE) with the token from its lock file. The
 * bridge exits once no worker is attached and no call is in flight; until then it stays up and
 * the reply carries those counts. { ok: false } when there is no lock, no answer, or a refusal.
 */
export async function retireBridge(port, timeoutMs = 1500) {
  const lock = await readBridgeLock(port);
  if (!lock?.token) return { ok: false, error: "no bridge lock file" };
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.terminate();
      } catch {}
      resolve(value);
    };
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/?token=${encodeURIComponent(lock.token)}`,
    );
    const timer = setTimeout(() => finish({ ok: false, error: "no answer" }), timeoutMs);
    ws.on("open", () => {
      ws.send(JSON.stringify({ type: "BRIDGE_RETIRE", id: "autodom-setup" }));
    });
    ws.on("message", (data) => {
      try {
        const msg = JSON.parse(data.toString("utf8"));
        if (msg?.type !== "BRIDGE_RETIRE_RESULT") return;
        if (msg.ok !== true) return finish({ ok: false, error: msg.error || "refused" });
        finish({
          ok: true,
          pid: msg.pid,
          proxyPeers: msg.proxyPeers,
          pendingCalls: msg.pendingCalls,
          localRuns: msg.localRuns,
        });
      } catch {}
    });
    ws.on("error", () => finish({ ok: false, error: "unreachable" }));
    ws.on("close", () => finish({ ok: false, error: "closed" }));
  });
}
