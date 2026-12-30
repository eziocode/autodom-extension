// The worker uses a socket only once the server on the port has proven that it is the
// user's own AutoDOM: before that nothing is sent to it and nothing it says is done.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import test from "node:test";
import assert from "node:assert/strict";
import { autoStub, event, loadSw, panelSender, plain } from "./helpers/sw-harness.mjs";

const until = async (fn, what, ms = 3000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 5))) {
    const v = await fn();
    if (v) return v;
  }
  assert.fail(`never came: ${what}`);
};
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const CHALLENGE = { type: "LINK_CHALLENGE", challenge: "c".repeat(64) };
const PROOFS = { ok: true, version: "9.9.9", proof: "P", expect: "E" };

function env({ helper = () => PROOFS, local = {}, manifest = "8.7.0" } = {}) {
  const sockets = [];
  const native = [];
  const shown = [];
  let reloads = 0;
  class TestSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    constructor(url) {
      Object.assign(this, { url, readyState: 0, sent: [], bufferedAmount: 0 });
      sockets.push(this);
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close(code = 1000) {
      if (this.readyState === 3) return;
      Object.assign(this, { readyState: 3, closedWith: code });
      this.onclose?.({ code, reason: "", wasClean: true });
    }
    open() {
      this.readyState = 1;
      this.onopen?.();
    }
    deliver(msg) {
      return this.onmessage?.({ data: JSON.stringify(msg) });
    }
    types() {
      return this.sent.map((m) => m.type);
    }
  }
  const sw = loadSw({
    noSocket: true,
    WebSocket: TestSocket,
    local: { autodomInstanceId: "inst-1", ...local },
    // Reconnects go on for ever: they must not keep this process alive.
    globals: { setTimeout: (...x) => setTimeout(...x).unref(), setInterval: (...x) => setInterval(...x).unref() },
    setup(chrome) {
      chrome.runtime.getManifest = () => ({ version: manifest, manifest_version: 3 });
      chrome.runtime.reload = () => (reloads += 1);
      chrome.runtime.onInstalled = event();
      chrome.runtime.sendMessage = (m) => (shown.push(plain(m)), Promise.resolve());
      chrome.runtime.sendNativeMessage = (_host, msg, cb) => {
        native.push(plain(msg));
        const res = msg.cmd === "link-token" ? helper(msg) : { ok: true };
        chrome.runtime.lastError = res ? undefined : { message: "Specified native messaging host not found." };
        cb(res || undefined);
        chrome.runtime.lastError = undefined;
      };
      chrome.management = { getSelf: (cb) => cb({ installType: "development" }) };
      chrome.windows = Object.assign(autoStub(), { onCreated: event(), onRemoved: event(), getAll: async () => [{ id: 1, type: "normal" }] });
      chrome.alarms = Object.assign(autoStub(), { onAlarm: event(), get: (_n, cb) => cb?.(undefined) });
    },
  });
  const ask = (msg) =>
    new Promise((resolve) => {
      for (const fn of sw.chrome.runtime.onMessage.listeners) fn(msg, panelSender(sw.chrome), (r) => resolve(plain(r)));
    });
  return { sw, sockets, native, shown, ask, reloads: () => reloads, socket: (i = 0) => until(() => sockets[i], `socket ${i}`), linked: () => sw.run("isConnected && !!ws") };
}

async function link(e, i = 0) {
  const s = await e.socket(i);
  s.open();
  s.deliver(CHALLENGE);
  await until(() => s.types().includes("LINK_PROOF"), "our proof");
  s.deliver({ type: "LINK_OK", proof: "E" });
  return s;
}

test("the server proves itself first, then the browser introduces itself", async () => {
  const e = env();
  const s = await e.socket();
  s.open();
  await pause(30);
  assert.deepEqual(s.sent, [], "nothing goes to a program we do not know");
  assert.equal(e.linked(), false);
  s.deliver(CHALLENGE);
  await until(() => s.types().includes("LINK_PROOF"), "our proof");
  const asked = e.native.find((m) => m.cmd === "link-token");
  assert.equal(asked.port, 9876);
  assert.equal(asked.challenge, CHALLENGE.challenge);
  assert.deepEqual(s.types(), ["LINK_PROOF"]);
  assert.equal(e.linked(), false, "not before its proof");
  s.deliver({ type: "LINK_OK", proof: "E" });
  assert.equal(e.linked(), true);
  await until(() => s.types().includes("KEEPALIVE"), "KEEPALIVE");
});

test("an unproven server can call no tool and gets nothing", async () => {
  const e = env();
  const s = await e.socket();
  s.open();
  s.deliver({ type: "TOOL_CALL", id: 1, tool: "list_tabs", params: {}, clientId: "x" });
  await pause(50);
  assert.deepEqual(s.sent, []);
  assert.equal(s.readyState, 3, "closed");
  assert.equal(e.linked(), false);
});

test("a chat prompt does not go to a server that has not proven itself", async () => {
  const e = env();
  const s = await e.socket();
  s.open();
  s.deliver(CHALLENGE);
  await until(() => s.types().includes("LINK_PROOF"), "our proof");
  void e.ask({ type: "CHAT_AI_MESSAGE", id: "m1", text: "my secret plan", messages: [], conversationId: "c1" });
  await pause(60);
  assert.ok(!JSON.stringify(s.sent).includes("secret plan"), JSON.stringify(s.sent));
});

test("a wrong proof: closed, and after a few tries the user is told", async () => {
  const e = env();
  const s = await e.socket();
  s.open();
  s.deliver(CHALLENGE);
  await until(() => s.types().includes("LINK_PROOF"), "our proof");
  s.deliver({ type: "LINK_OK", proof: "X" });
  assert.equal(s.readyState, 3);
  assert.equal(e.linked(), false);
  assert.equal(e.sw.run("_linkProblem"), null, "one failure can be a server that is just starting");
  for (let i = 1; i < 3; i++) {
    e.sw.run("connectWebSocket(9876)");
    const next = await e.socket(i);
    next.open();
    next.deliver({ type: "TOOL_CALL", id: 1, tool: "list_tabs" });
  }
  assert.match(e.sw.run("_linkProblem"), /9876/);
  assert.match(e.sw.run("_linkProblem"), /not your AutoDOM server/);
  e.sw.run("connectWebSocket(9876)");
  await link(e, 3);
  assert.equal(e.linked(), true);
  assert.equal(e.sw.run("_linkProblem"), null);
});

test("no helper: the status says how to set AutoDOM up", async () => {
  const e = env({ helper: () => null });
  const s = await e.socket();
  s.open();
  s.deliver(CHALLENGE);
  await until(() => s.readyState === 3, "closed");
  assert.deepEqual(s.sent, []);
  const st = await e.ask({ type: "GET_STATUS" });
  assert.equal(st.link.word, "Set up AutoDOM", JSON.stringify(st.link));
  assert.match(st.link.detail, /autodom setup/);
});

test("a helper that is older than the extension is named", async () => {
  const e = env({ helper: () => ({ ok: false, error: "unknown cmd: link-token" }) });
  const s = await e.socket();
  s.open();
  s.deliver(CHALLENGE);
  await until(() => s.readyState === 3, "closed");
  assert.match(e.sw.run("_linkProblem"), /helper is older/i);
  assert.match(e.sw.run("_linkProblem"), /setup/);
});

test("an older server is not linked: it is asked for its version and told to update", async () => {
  const e = env({ local: { autodomAutoUpdateEnabled: true } });
  e.sw.run("_onWsConn_TOOL_CALL = () => { globalThis.__called = true; }");
  const s = await e.socket();
  s.open();
  await until(() => s.types().includes("BRIDGE_STATUS"), "the question for its version", 4000);
  assert.equal(e.linked(), false);
  assert.ok(!s.types().includes("KEEPALIVE"), "never introduced");
  s.deliver({ type: "TOOL_CALL", id: 1, tool: "list_tabs", params: {} });
  s.deliver({ type: "BRIDGE_STATUS_RESPONSE", status: { version: "8.6.2", staleOnDisk: false } });
  const update = await until(() => s.sent.find((m) => m.type === "SELF_UPDATE"), "SELF_UPDATE");
  assert.equal(update.scope, "server", "our own files are new already");
  assert.equal(e.sw.run("globalThis.__called"), undefined);
  assert.match(e.sw.run("_linkProblem"), /older than this extension/);
  s.deliver({ type: "SELF_UPDATE_RESULT", id: update.id, ok: true, version: "8.7.0", serverUpdated: true, extensionUpdated: true });
  await pause(800);
  assert.equal(e.reloads(), 0, "an unproven server cannot make the extension reload");
  s.close(1001);
  e.sw.run("connectWebSocket(9876)");
  await link(e, 1);
  assert.equal(e.linked(), true, "linked with the updated server");
  assert.equal(e.sw.run("_linkProblem"), null);
});

test("an older server whose files are new already only has to restart", async () => {
  const e = env({ local: { autodomAutoUpdateEnabled: true } });
  const s = await e.socket();
  s.open();
  await until(() => s.types().includes("BRIDGE_STATUS"), "the question for its version", 4000);
  s.deliver({ type: "BRIDGE_STATUS_RESPONSE", status: { version: "8.6.2", staleOnDisk: true } });
  await pause(100);
  assert.deepEqual([...new Set(s.types())], ["BRIDGE_STATUS"]);
});

test("the user's switch still decides: with auto-update off an older server is only named", async () => {
  const e = env({ local: { autodomAutoUpdateEnabled: false } });
  const s = await e.socket();
  s.open();
  await until(() => s.types().includes("BRIDGE_STATUS"), "the question for its version", 4000);
  s.deliver({ type: "BRIDGE_STATUS_RESPONSE", status: { version: "8.6.2" } });
  await pause(100);
  assert.ok(!s.types().includes("SELF_UPDATE"));
  assert.match(e.sw.run("_linkProblem"), /8\.6\.2.*older than this extension/);
  // The Update button in the settings may still use it.
  const r = plain(await e.sw.run('_startBridgeSelfUpdate("popup")'));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(s.sent.find((m) => m.type === "SELF_UPDATE").scope, "server");
});

test("another port while a link is being proven: the old socket is dropped", async () => {
  const e = env();
  const s = await e.socket();
  s.open();
  s.deliver(CHALLENGE);
  await e.ask({ type: "START_MCP", port: 9900 });
  assert.equal(s.readyState, 3);
  const two = await until(() => e.sockets.find((x) => x.url.endsWith(":9900")), "a socket to the new port");
  s.deliver({ type: "LINK_OK", proof: "E" });
  assert.equal(e.linked(), false, "a late answer on the old one links nothing");
  two.open();
  two.deliver(CHALLENGE);
  await until(() => two.types().includes("LINK_PROOF"), "our proof");
  two.deliver({ type: "LINK_OK", proof: "E" });
  assert.equal(e.linked(), true);
});

test("a socket that was dropped before its challenge does not come back as an old server", async () => {
  const e = env();
  const s = await e.socket();
  s.open(); // nothing heard so far
  await e.ask({ type: "START_MCP", port: 9900 });
  assert.equal(s.readyState, 3);
  await pause(1700); // past the wait for an older server
  assert.equal(e.sw.run("_oldServer"), null);
  assert.ok(!s.types().includes("BRIDGE_STATUS"));
  const two = await until(() => e.sockets.find((x) => x.url.endsWith(":9900")), "a socket to the new port");
  two.open();
  two.deliver(CHALLENGE);
  await until(() => two.types().includes("LINK_PROOF"), "our proof");
  two.deliver({ type: "LINK_OK", proof: "E" });
  assert.equal(e.linked(), true);
});
