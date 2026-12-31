// Sessions and the proven link, with the real server: what an unproven program says about a
// session counts for nothing, and a session outlives a new token, a revoked link and a browser
// that cannot prove itself for a while. The browsers here are fakes that prove themselves
// (helpers/link.cjs), or not.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { freePort } from "./e2e/mcp-client.mjs";
import { startBridge } from "./helpers/fake-bridge.mjs";
import { linkBrowser } from "./helpers/link.cjs";
import { revokeBridge } from "../server/bridge-client.js";
import { bridgeLockPath, readBridgeSecret } from "../server/link-auth.js";

const WebSocket = createRequire(new URL("../server/package.json", import.meta.url))("ws");
const { WebSocketServer } = WebSocket;
const ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const textsOf = (r) => (r.content || []).map((c) => c.text ?? "").join("\n");
const idIn = (r) => /session: (ses_[0-9a-f]{16})/.exec(textsOf(r))?.[1] ?? assert.fail(textsOf(r).slice(0, 300));
async function until(fn, what, ms = 10000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(30)) {
    const got = await fn();
    if (got) return got;
  }
  assert.fail(`never came: ${what}`);
}

// A browser that has proven itself, with the sessions it keeps.
async function browser(port, instanceId, { ids = [], over = [], announces = true } = {}) {
  const ws = await linkBrowser(port, { origin: ORIGIN });
  const b = { ws, seen: [], closed: false };
  ws.on("close", () => (b.closed = true));
  ws.on("message", (data) => {
    const m = JSON.parse(String(data));
    b.seen.push(m);
    if (m.type === "TOOL_CALL") ws.send(JSON.stringify({ type: "TOOL_RESULT", id: m.id, result: { from: instanceId } }));
  });
  ws.send(JSON.stringify({ type: "KEEPALIVE", instanceId, browser: { name: instanceId, hasWindow: true } }));
  if (announces) ws.send(JSON.stringify({ type: "SESSIONS", ids, over }));
  await until(() => b.seen.some((m) => m.type === "SERVER_INFO"), "SERVER_INFO");
  return b;
}
const named = (b, type) => b.seen.filter((m) => m.type === type).flatMap((m) => m.sessions || m.ids);

// A server with no browser yet, and a second process that goes through it.
async function pair(t, env = {}) {
  const all = { AUTODOM_SESSIONS: "strict", AUTODOM_TAKEOVER_GRACE_MS: "500", AUTODOM_RECONNECT_GRACE: "2500", ...env };
  const holder = await startBridge(undefined, all);
  t.after(() => holder.stop());
  holder.ws.terminate(); // its own fake browser: the tests bring theirs
  await sleep(100);
  const worker = await startBridge(undefined, all, { port: holder.port, worker: true });
  t.after(() => worker.stop());
  return { holder, worker, port: holder.port };
}

test("autodom revoke closes every link and ends no session, in either process", async (t) => {
  const { holder, worker, port } = await pair(t);
  const first = await browser(port, "one");
  const mine = idIn(await holder.callRaw("click", { selector: "#a", task: "holder" }));
  const theirs = idIn(await worker.callRaw("click", { selector: "#a", task: "worker" }));
  const before = (await readBridgeSecret(port)).token;
  const res = await revokeBridge(port);
  assert.deepEqual([res.ok, res.browsers, res.programs], [true, 1, 1], JSON.stringify(res));
  await until(() => first.closed, "the browser's link to close");
  assert.notEqual((await readBridgeSecret(port)).token, before);
  assert.deepEqual(named(first, "CLIENT_GONE"), [], "the clients are alive");
  // While nothing is linked a call waits, then is told to try again.
  assert.match(textsOf(await holder.callRaw("click", { selector: "#a", session: mine })), /not linked to AutoDOM right now.*Try the same call again/s);

  const second = await browser(port, "one", { ids: [mine, theirs] });
  assert.match(textsOf(await holder.callRaw("click", { selector: "#a", session: mine })), /"from":"one"/);
  assert.match(textsOf(await worker.callRaw("click", { selector: "#a", session: theirs })), /"from":"one"/);
  assert.ok(second.seen.filter((m) => m.type === "TOOL_CALL").every((m) => m.session.start === false));
  await until(() => named(second, "SESSIONS_SERVED").includes(theirs), "the worker's session has a server again");
  assert.deepEqual(named(second, "CLIENT_GONE"), []);
});

test("the token changes under open links and live sessions; new links need the new one", async (t) => {
  const { holder, worker, port } = await pair(t, { AUTODOM_LINK_TOKEN_MS: "1500" });
  const one = await browser(port, "one");
  const id = idIn(await worker.callRaw("click", { selector: "#a", task: "worker" }));
  const before = (await readBridgeSecret(port)).token;
  await until(async () => (await readBridgeSecret(port)).token !== before, "a new token");
  assert.equal(one.closed, false);
  assert.match(textsOf(await worker.callRaw("click", { selector: "#a", session: id })), /"from":"one"/);
  assert.deepEqual(named(one, "CLIENT_GONE"), []);
  one.ws.terminate();
  await sleep(100);
  await browser(port, "one", { ids: [id] });
  assert.match(textsOf(await worker.callRaw("click", { selector: "#a", session: id })), /"from":"one"/);
  assert.match(textsOf(await holder.callRaw("click", { selector: "#a", session: id })), /"from":"one"/, "any process may go on with it");
});

test("what an unproven browser says about sessions is not read", async (t) => {
  const { holder, worker, port } = await pair(t);
  const one = await browser(port, "one");
  const id = idIn(await worker.callRaw("click", { selector: "#a", task: "worker" }));
  for (const frame of [
    { type: "SESSIONS", ids: [id], over: [] },
    { type: "SESSIONS", ids: [], over: [id] },
    { type: "SESSION_RELEASED", clientId: id, reason: "idle" },
    { type: "KEEPALIVE", instanceId: "one", browser: { name: "one", hasWindow: true } },
    { type: "PROXY_HELLO", clientId: "mcp_00000000000000aa", pid: process.pid, sessions: [id] },
    { type: "CLIENT_IDLE", clientId: "mcp_00000000000000aa" },
  ]) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin: ORIGIN });
    const closed = new Promise((r) => ws.on("close", r).on("error", () => {}));
    await new Promise((r) => ws.once("message", r)); // the challenge
    ws.send(JSON.stringify(frame));
    ws.send(JSON.stringify({ type: "SESSIONS", ids: [], over: [id] }));
    await closed;
    assert.match(textsOf(await worker.callRaw("click", { selector: "#a", session: id })), /"from":"one"/, frame.type);
  }
  assert.deepEqual([named(one, "CLIENT_GONE"), named(one, "SESSIONS_SERVED")], [[], []]);
  assert.equal((await holder.call("autodom_diagnostics", {})).bridge.proxies, 1);
});

test("two browsers, one cannot prove itself: its session is not asked for in the other, and the agent hears why", async (t) => {
  const { worker, port } = await pair(t);
  // As after a server's restart: the session was in "two".
  await browser(port, "one");
  const stranger = new WebSocket(`ws://127.0.0.1:${port}`, { origin: ORIGIN });
  stranger.on("error", () => {});
  await new Promise((r) => stranger.once("message", r));
  stranger.close(4003, "not proven"); // what the extension does without its helper
  await sleep(700);
  const id = "ses_0123456789abcdef";
  const away = JSON.parse(textsOf(await worker.callRaw("click", { selector: "#a", session: id })));
  assert.equal(away.code, "browser_not_linked");
  assert.match(away.hint, /could not prove.*AutoDOM popup/);
  await browser(port, "two", { ids: [id] });
  assert.match(textsOf(await worker.callRaw("click", { selector: "#a", session: id })), /"from":"two"/);
});

test("an extension from before the proof: the agent is told what to ask the user for", async (t) => {
  const { holder, worker, port } = await pair(t);
  for (let i = 0; i < 2; i++) {
    const old = new WebSocket(`ws://127.0.0.1:${port}`, { origin: ORIGIN });
    const closed = new Promise((r) => old.on("close", r).on("error", () => {}));
    old.on("open", () => old.send(JSON.stringify({ type: "KEEPALIVE", instanceId: "old", browser: { name: "Chrome", hasWindow: true } })));
    await closed;
  }
  for (const agent of [holder, worker]) {
    const r = await agent.callRaw("click", { selector: "#a", task: "new" });
    assert.match(textsOf(r), /extension in the browser is older than this server.*press Reload/s);
    const id = idIn(r);
    assert.equal(id.length, 20);
  }
});

// An older server on the port, as far as a worker sees it: it takes the token, says its version
// and has no browser. retires: it leaves when asked, as a broker does once nobody uses it.
async function olderServer(t, version, { retires = false } = {}) {
  const port = await freePort();
  const older = new WebSocketServer({ port, host: "127.0.0.1" });
  const seen = [];
  const close = () => new Promise((r) => (older.clients.forEach((c) => c.terminate()), older.close(r)));
  t.after(close);
  older.on("connection", (ws) =>
    ws.on("message", (data) => {
      const m = JSON.parse(String(data));
      seen.push(m.type);
      if (m.type === "BRIDGE_STATUS") ws.send(JSON.stringify({ type: "BRIDGE_STATUS_RESPONSE", id: m.id, status: { version } }));
      if (m.type === "INTERNAL_PROXY_CALL") ws.send(JSON.stringify({ type: "TOOL_RESULT", id: m.id, result: { error: "Chrome extension is not connected to the primary server." } }));
      if (m.type === "BRIDGE_RETIRE") {
        ws.send(JSON.stringify({ type: "BRIDGE_RETIRE_RESULT", id: m.id, ok: retires, pid: process.pid, ...(!retires && { error: "not a broker (--bridge-only)" }) }));
        if (retires) setTimeout(close, 700);
      }
    }),
  );
  writeFileSync(bridgeLockPath(port), JSON.stringify({ pid: process.pid, port, token: "t".repeat(64) }), { mode: 0o600 });
  const agent = await startBridge(undefined, { AUTODOM_SESSIONS: "strict", AUTODOM_BROKER: "1", AUTODOM_RECONNECT_GRACE: "3000" }, { port, worker: true });
  t.after(() => agent.stop());
  return { port, agent, seen };
}

test("behind a server too old for the browser that cannot leave, the agent is told what helps", async (t) => {
  const { agent } = await olderServer(t, "8.6.2");
  const said = textsOf(await agent.callRaw("click", { selector: "#a", task: "new" }));
  assert.match(said, /server on port \d+ is older \(8\.6\.2\)/);
  assert.match(said, /`autodom setup`.*close all AI tools.*2 minutes/s);
});

for (const version of ["9.0.0", "9.1.0", ""]) {
  test(`a server of version ${version || "(not said)"} without the flag is not called too old, nor asked to leave`, async (t) => {
    const { agent, seen } = await olderServer(t, version, { retires: true });
    const said = textsOf(await agent.callRaw("click", { selector: "#a", task: "new" }));
    assert.match(said, /not connected to the primary server/);
    assert.doesNotMatch(said, /older/);
    assert.equal(seen.includes("BRIDGE_RETIRE"), false);
  });
}

test("a server too old for the browser is asked to leave, and this one takes the port with the session unharmed", async (t) => {
  const { port, agent } = await olderServer(t, "8.6.2", { retires: true });
  const waiting = agent.callRaw("click", { selector: "#a", task: "new" });
  await until(async () => (await readBridgeSecret(port))?.pid !== process.pid && (await readBridgeSecret(port)), "a server of our own on the port", 20000);
  const b = await browser(port, "one");
  t.after(() => b.ws.terminate()); // its server is a broker, which outlives the agent
  const reply = await waiting;
  assert.doesNotMatch(textsOf(reply), /SESSION_REQUIRED/, "the same call goes on, not a nameless one");
  const id = idIn(reply);
  if (!/"from":"one"/.test(textsOf(reply))) {
    assert.match(textsOf(await agent.callRaw("click", { selector: "#a", session: id })), /"from":"one"/);
  }
  assert.deepEqual(b.seen.find((m) => m.type === "TOOL_CALL").session, { start: true, task: "new" }, "it starts here");
});
