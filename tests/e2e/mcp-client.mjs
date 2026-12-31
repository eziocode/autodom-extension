// An MCP client over stdio for one AutoDOM server that shares nothing with the
// machine: temporary HOME and TMPDIR, its own port, a bare environment.
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "server", "index.js");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The ports of real AutoDOM bridges. Nothing in this suite may use them.
export const LIVE_PORTS = [9876, 9877, 9878, 9879, 9880];

export async function freePort() {
  for (;;) {
    const port = await new Promise((resolve, reject) => {
      const s = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
        const { port } = s.address();
        s.close(() => resolve(port));
      });
    });
    if (!LIVE_PORTS.includes(port)) return port;
  }
}

// What a tools/call reply says: its text, the JSON in it, its images, its error.
export function readResult(raw) {
  const content = raw?.content || [];
  const text = content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  let json;
  try {
    // The result is the first block; a note about a dialog can follow in one of its own.
    json = JSON.parse(content.find((c) => c.type === "text").text);
  } catch (_) {}
  const error = json?.error ?? (raw?.isError ? text : undefined);
  return { raw, text, json, images: content.filter((c) => c.type === "image"), error };
}

export class ToolTimeout extends Error {}

export class McpClient {
  #child;
  #waiting = new Map();
  #id = 0;
  #exited;

  constructor({ port, home, log, env = {}, onSpawn, server = SERVER }) {
    if (LIVE_PORTS.includes(port)) throw new Error(`port ${port} belongs to real AutoDOM bridges`);
    this.port = port;
    this.#child = spawn(process.execPath, [server, "--port", String(port)], {
      cwd: home,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH,
        HOME: home,
        TMPDIR: join(home, "tmp"),
        AUTODOM_BROKER: "0",
        AUTODOM_SERVER_SELF_UPDATE: "0",
        AUTODOM_AUTO_RESTART: "0",
        AUTODOM_TOOLS: "full",
        AUTODOM_PLAYWRIGHT_COMPAT: "1",
        ...env,
      },
    });
    onSpawn?.(this.#child);
    this.#exited = new Promise((resolve) => this.#child.once("exit", resolve));
    this.#exited.then(() => this.#failAll(new Error("the AutoDOM server exited")));
    this.#child.stdin.on("error", () => {});
    const stderr = createWriteStream(log, { flags: "a" });
    this.#child.stderr.pipe(stderr);
    let buffer = "";
    this.#child.stdout.setEncoding("utf8").on("data", (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let message;
        try {
          message = JSON.parse(line);
        } catch (_) {
          continue;
        }
        const waiter = this.#waiting.get(message.id);
        if (!waiter) continue;
        this.#waiting.delete(message.id);
        if (message.error) waiter.reject(new Error(message.error.message));
        else waiter.resolve(message.result);
      }
    });
  }

  #failAll(error) {
    for (const { reject } of this.#waiting.values()) reject(error);
    this.#waiting.clear();
  }

  #send(message) {
    this.#child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  request(method, params = {}, timeout = 15000) {
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(id);
        this.#send({ method: "notifications/cancelled", params: { requestId: id, reason: "test timeout" } });
        reject(new ToolTimeout(`${params.name || method}: no answer in ${timeout} ms`));
      }, timeout);
      const settle = (fn) => (value) => {
        clearTimeout(timer);
        fn(value);
      };
      this.#waiting.set(id, { resolve: settle(resolve), reject: settle(reject) });
      this.#send({ id, method, params });
    });
  }

  async init() {
    await this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "autodom-e2e", version: "1" },
    });
    this.#send({ method: "notifications/initialized" });
  }

  async call(name, args = {}, { timeout = 20000 } = {}) {
    return readResult(await this.request("tools/call", { name, arguments: args }, timeout));
  }

  async listTools() {
    return (await this.request("tools/list")).tools;
  }

  // Resolves once the browser's extension has linked to this server.
  async waitForExtension(timeout = 20000) {
    const deadline = Date.now() + timeout;
    let last = "";
    while (Date.now() < deadline) {
      const { json, text } = await this.call("autodom_diagnostics");
      if (json?.extension && !json.extension.error) return json;
      last = text;
      await sleep(200);
    }
    throw new Error(`the extension did not link to port ${this.port}: ${last.slice(0, 300)}`);
  }

  async close() {
    this.#child.stdin.end();
    if (await Promise.race([this.#exited.then(() => true), sleep(2000)])) return;
    await this.kill();
  }

  // The bridge goes away without a word, so the browser keeps the session's tabs.
  async kill() {
    this.#child.kill("SIGKILL");
    await this.#exited;
  }
}
