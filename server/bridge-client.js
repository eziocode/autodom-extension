// Reaching a running bridge from another local process: read the lock file the primary writes
// (OS temp folder, autodom-bridge-<port>.json) and ask it for BRIDGE_STATUS over its WebSocket
// with the lock file's token, ask it to retire (BRIDGE_RETIRE) or for a new token (BRIDGE_REVOKE). Shared by the native helper
// (native-host.js) and `autodom setup` (setup/cli.js). Never throws: a missing lock or an
// unreachable bridge is null (status) or { ok: false } (retire).
import { WebSocket } from "ws";
import { bridgeLockPath, readBridgeSecret, readOwnJson } from "./link-auth.js";

export { bridgeLockPath };

/** The lock file of the bridge on `port` ({ pid, port, token, serverPath, … }), or null. */
export async function readBridgeLock(port) {
  return readOwnJson(bridgeLockPath(port));
}

/** A socket to the bridge on `port` for a program that holds its token. */
export function openBridge(port, token) {
  return new WebSocket(`ws://127.0.0.1:${port}`, { headers: { Authorization: `Bearer ${token}` } });
}

// One question to the bridge on `port`. The reply, or { error } when none came.
function askBridge(port, token, frame, replyType, timeoutMs) {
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
    const ws = openBridge(port, token);
    const timer = setTimeout(() => finish({ error: "no answer" }), timeoutMs);
    ws.on("open", () => ws.send(JSON.stringify(frame)));
    ws.on("message", (data) => {
      try {
        const msg = JSON.parse(data.toString("utf8"));
        if (msg?.type === replyType) finish(msg);
      } catch {}
    });
    ws.on("error", () => finish({ error: "unreachable" }));
    ws.on("close", () => finish({ error: "closed" }));
  });
}

/** Ask a primary for BRIDGE_STATUS using the token from its lock file; null on any failure. */
export async function queryBridgeStatus(port, token, timeoutMs = 1500) {
  const msg = await askBridge(port, token, { type: "BRIDGE_STATUS", id: "native-host" }, "BRIDGE_STATUS_RESPONSE", timeoutMs);
  return msg.status || null;
}

/**
 * Ask the bridge on `port` to retire (BRIDGE_RETIRE) with the token from its lock file. The
 * bridge exits once no worker is attached and no call is in flight; until then it stays up and
 * the reply carries those counts. { ok: false } when there is no lock, no answer, or a refusal.
 */
export async function retireBridge(port, timeoutMs = 1500) {
  const lock = await readBridgeLock(port);
  if (!lock?.token) return { ok: false, error: "no bridge lock file" };
  const msg = await askBridge(port, lock.token, { type: "BRIDGE_RETIRE", id: "autodom-setup" }, "BRIDGE_RETIRE_RESULT", timeoutMs);
  if (msg.ok !== true) return { ok: false, error: msg.error || "refused" };
  const { pid, proxyPeers, pendingCalls, localRuns } = msg;
  return { ok: true, pid, proxyPeers, pendingCalls, localRuns };
}

/**
 * Ask the bridge on `port` for a new token (BRIDGE_REVOKE). The one before is dead at once and
 * every link is closed. { ok, browsers, programs }: how many were; { ok: false, error } if not done.
 */
export async function revokeBridge(port, timeoutMs = 3000) {
  const secret = await readBridgeSecret(port);
  if (!secret) return { ok: false, error: "no AutoDOM server of yours is running there" };
  const msg = await askBridge(port, secret.token, { type: "BRIDGE_REVOKE", id: "autodom-revoke" }, "BRIDGE_REVOKE_RESULT", timeoutMs);
  if (msg.ok !== true) {
    return { ok: false, error: msg.error === "no answer" ? "no answer; a server from before 8.7 cannot do this: update or restart it" : msg.error || "refused" };
  }
  return { ok: true, browsers: msg.browsers, programs: msg.programs };
}
