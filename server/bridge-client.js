// Reaching a running bridge from another local process: read the lock file the primary writes
// (OS temp folder, autodom-bridge-<port>.json) and ask it for BRIDGE_STATUS over its WebSocket
// with the lock file's token. Shared by the native helper (native-host.js) and `autodom setup`
// (setup/cli.js). Never throws: a missing lock or an unreachable bridge is null.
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
