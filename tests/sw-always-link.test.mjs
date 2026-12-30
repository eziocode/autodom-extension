// The worker links to the bridge by itself, starts it through the native
// helper when nothing listens, tells the bridge about its windows and released
// sessions, and keeps one steady status for the popup. Loads the real service
// worker (tests/helpers/sw-harness.mjs) with scripted sockets and a fake clock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { autoStub, event, loadSw, panelSender, plain, provenServer } from "./helpers/sw-harness.mjs";

const realSetTimeout = setTimeout;
const tick = (ms = 2) => new Promise((r) => realSetTimeout(r, ms));
async function until(fn, what, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await tick();
  }
  throw new Error(`timed out waiting for ${what}`);
}

// Timers and Date for the worker's sandbox. Storage callbacks in the harness
// keep real timers, so `advance` lets real time pass between fake steps.
const STARTED = Date.parse("2026-12-18T10:00:00Z");
function fakeClock() {
  let now = STARTED;
  let seq = 0;
  const timers = new Map();
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...a) {
      if (a.length === 0) super(now);
      else super(...a);
    }
    static now() {
      return now;
    }
  }
  const globals = {
    Date: FakeDate,
    setTimeout: (fn, ms = 0, ...args) => {
      const id = ++seq;
      timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn, args });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    setInterval: () => 0,
    clearInterval() {},
  };
  async function advance(ms) {
    const end = now + ms;
    for (let guard = 0; guard < 10000; guard++) {
      let next = null;
      for (const [id, t] of timers) if (t.at <= end && (!next || t.at < next[1].at)) next = [id, t];
      if (!next) break;
      timers.delete(next[0]);
      now = next[1].at;
      try {
        next[1].fn(...next[1].args);
      } catch (_) {}
      await tick(1);
    }
    now = end;
    await tick(5);
  }
  return { globals, advance };
}

function linkEnv({ local = { autodomInstanceId: "inst-stored" }, holdInstanceId = false, windowsFail = false, session } = {}) {
  const clock = fakeClock();
  const sockets = [];
  class TestSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      this.bufferedAmount = 0;
      sockets.push(this);
    }
    send(data) {
      const message = JSON.parse(data);
      if (!provenServer.took(this, message)) this.sent.push(message);
    }
    close(code = 1000, reason = "") {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.({ code, reason, wasClean: true });
    }
    open() {
      this.readyState = 1;
      this.onopen?.();
      provenServer.opened(this);
    }
    refuse() {
      this.onerror?.({ type: "error" });
      this.readyState = 3;
      this.onclose?.({ code: 1006, reason: "", wasClean: false });
    }
    deliver(msg) {
      return this.onmessage?.({ data: JSON.stringify(msg) });
    }
  }
  const runtimeMsgs = [];
  const tabMsgs = [];
  const native = [];
  const win = { list: [{ id: 1, type: "normal" }], fail: windowsFail };
  let heldInstanceRead = null;
  const sw = loadSw({
    session,
    noSocket: true,
    WebSocket: TestSocket,
    local,
    globals: clock.globals,
    setup(chrome) {
      chrome.runtime.sendMessage = (m) => {
        runtimeMsgs.push(plain(m));
        return Promise.resolve();
      };
      chrome.runtime.onInstalled = event();
      chrome.runtime.sendNativeMessage = (host, msg, cb) => {
        native.push(plain({ host, msg }));
        realSetTimeout(() => cb(provenServer.helper(msg) ?? { ok: true }), 0);
      };
      chrome.tabs.sendMessage = (_id, m) => {
        tabMsgs.push(plain(m));
        return Promise.resolve();
      };
      chrome.windows = autoStub();
      Object.assign(chrome.windows, {
        onCreated: event(),
        onRemoved: event(),
        getAll: async () => {
          if (win.fail) throw new Error("windows unavailable");
          return win.list.map((w) => ({ ...w }));
        },
      });
      chrome.alarms = autoStub();
      Object.assign(chrome.alarms, { onAlarm: event(), get: (_n, cb) => cb?.(undefined) });
      if (holdInstanceId) {
        const get = chrome.storage.local.get;
        chrome.storage.local.get = (k, cb) => {
          if (k === "autodomInstanceId") {
            heldInstanceRead = () => cb(structuredClone({ autodomInstanceId: local.autodomInstanceId }));
            return Promise.resolve({});
          }
          return get(k, cb);
        };
      }
    },
  });
  const message = (msg) =>
    new Promise((resolve) => {
      let done = false;
      const respond = (r) => {
        if (!done) {
          done = true;
          resolve(plain(r));
        }
      };
      for (const fn of sw.chrome.runtime.onMessage.listeners) fn(msg, panelSender(sw.chrome), respond);
    });
  const firstSocket = () => until(() => sockets[0], "the first WebSocket");
  // Open the worker's socket and wait for its first keepalive.
  const link = async () => {
    const s = await firstSocket();
    s.open();
    await until(() => s.sent.find((f) => f.type === "KEEPALIVE"), "the first KEEPALIVE");
    return s;
  };
  return {
    sw,
    clock,
    sockets,
    runtimeMsgs,
    tabMsgs,
    native,
    win,
    message,
    firstSocket,
    link,
    releaseInstanceRead: () => heldInstanceRead?.(),
    instanceReadHeld: () => !!heldInstanceRead,
  };
}

test("links without a click", async () => {
  const env = linkEnv({ local: {} });
  const s = await env.firstSocket();
  assert.equal(s.url, "ws://127.0.0.1:9876");
  assert.equal((await env.message({ type: "GET_STATUS" })).running, true);
});

test("links after install or update whatever autoConnect holds", async () => {
  for (const local of [{}, { autoConnect: false }]) {
    const env = linkEnv({ local });
    for (const reason of ["install", "update"]) {
      env.sw.chrome.runtime.onInstalled.fire({ reason });
      await tick(20);
      const status = await env.message({ type: "GET_STATUS" });
      assert.equal(status.running, true, `${reason} with ${JSON.stringify(local)}`);
      // The link is live: drop whatever socket exists and a new one to 9876 is built.
      const before = env.sockets.length;
      for (const s of env.sockets) if (s.readyState !== 3) s.refuse();
      await env.clock.advance(5000);
      const fresh = env.sockets.slice(before);
      assert.ok(
        fresh.some((s) => s.url === "ws://127.0.0.1:9876"),
        `a WebSocket to 9876 after ${reason} with ${JSON.stringify(local)}`,
      );
    }
  }
});

test("a new port drops the old link and connects to the new one", async () => {
  const env = linkEnv();
  const first = await env.link();
  assert.equal(first.url, "ws://127.0.0.1:9876");
  const res = await env.message({ type: "START_MCP", port: 9877 });
  assert.equal(res.success, true);
  assert.equal(first.readyState, 3, "the socket on 9876 was closed");
  await until(() => env.sockets.find((s) => s.url === "ws://127.0.0.1:9877"), "a WebSocket to 9877");
  assert.equal((await env.message({ type: "GET_STATUS" })).port, 9877);
});

test("asks the helper to start the bridge on the first refusal", async () => {
  const env = linkEnv();
  const s = await env.firstSocket();
  s.refuse();
  await until(() => env.native.length, "a native helper request");
  assert.deepEqual(env.native[0], { host: "com.autodom.bridge", msg: { cmd: "ensure", port: 9876 } });
});

test("keepalive carries the browser", async () => {
  const env = linkEnv();
  const s = await env.link();
  const first = s.sent[0];
  assert.equal(first.type, "KEEPALIVE");
  assert.equal(typeof first.browser.name, "string");
  assert.ok(first.browser.name.length > 0);
  assert.equal(first.browser.hasWindow, true);
});

test("the first keepalive waits for the browser id", async () => {
  const env = linkEnv({ holdInstanceId: true });
  const s = await env.firstSocket();
  assert.ok(env.instanceReadHeld(), "the instance id read is pending");
  s.open();
  await tick(30);
  assert.equal(s.sent.length, 0);
  env.releaseInstanceRead();
  await until(() => s.sent.length, "a frame after the id loads");
  assert.equal(s.sent[0].type, "KEEPALIVE");
  assert.equal(s.sent[0].instanceId, "inst-stored");
});

test("the first keepalive goes without the id after 2 s", async () => {
  const env = linkEnv({ holdInstanceId: true });
  const s = await env.firstSocket();
  s.open();
  await until(() => env.sw.run("isConnected"), "the link"); // the wait starts there
  await env.clock.advance(1999);
  assert.equal(s.sent.length, 0);
  await env.clock.advance(1);
  await until(() => s.sent.length, "a frame after 2 s");
  assert.equal(s.sent[0].type, "KEEPALIVE");
  assert.equal(s.sent[0].instanceId, undefined);
});

test("a window lookup that fails counts as a window", async () => {
  const env = linkEnv({ windowsFail: true });
  const s = await env.link();
  assert.equal(s.sent[0].browser.hasWindow, true);
});

test("reports the last window closing", async () => {
  const env = linkEnv();
  const s = await env.link();
  env.win.list = [];
  env.sw.chrome.windows.onRemoved.fire(1);
  const frame = await until(() => s.sent.find((f) => f.type === "BROWSER_WINDOWS"), "BROWSER_WINDOWS");
  assert.deepEqual(frame, { type: "BROWSER_WINDOWS", hasWindow: false });
});

test("reports a released session", async () => {
  const env = linkEnv();
  const s = await env.link();
  env.sw.run('AutoDOMTabGroup.release("mcp_x", "idle")');
  const frame = await until(() => s.sent.find((f) => f.type === "SESSION_RELEASED"), "SESSION_RELEASED");
  assert.deepEqual(frame, { type: "SESSION_RELEASED", clientId: "mcp_x", reason: "idle" });
});

test("standby state reaches the popup", async () => {
  const env = linkEnv();
  const s = await env.link();
  await s.deliver({ type: "BROWSER_STATE", you: "i", state: "standby", activeLabel: "Ulaa", browsers: [], clients: 0 });
  const status = await env.message({ type: "GET_STATUS" });
  assert.deepEqual(status.link, { word: "Standby", detail: "Ulaa is active", button: "use" });
  assert.deepEqual(status.browsers, []);
});

test("use this browser", async () => {
  const env = linkEnv();
  const s = await env.link();
  const res = await env.message({ type: "USE_THIS_BROWSER" });
  assert.deepEqual(res, { ok: true });
  assert.ok(s.sent.some((f) => f.type === "BROWSER_USE"));
});

test("an old bridge that refuses is a problem, not a loop", async () => {
  const env = linkEnv();
  const s = await env.link();
  await s.deliver({ type: "PORT_BUSY_OTHER_BROWSER", port: 9876 });
  assert.equal((await env.message({ type: "GET_STATUS" })).link.word, "Problem");
  s.close(1000, "busy"); // the old bridge drops the socket
  const before = env.sockets.length;
  for (let i = 0; i < 4; i++) {
    env.sw.chrome.alarms.onAlarm.fire({ name: "autodom-bridge-watchdog" });
    await env.clock.advance(15000);
  }
  assert.equal(env.sockets.length, before);
  assert.equal((await env.message({ type: "GET_STATUS" })).link.word, "Problem");
});

test("a short drop is silent", async () => {
  const env = linkEnv();
  const s = await env.link();
  env.runtimeMsgs.length = 0;
  env.tabMsgs.length = 0;
  s.close(1006, "blip");
  await env.clock.advance(2000);
  for (const r of env.sockets.slice(1)) if (r.readyState === 0) r.refuse();
  await env.clock.advance(5000);
  const disconnected = (m) => m.type === "STATUS_UPDATE" && m.connected === false;
  assert.equal(env.runtimeMsgs.filter(disconnected).length, 0, JSON.stringify(env.runtimeMsgs));
  assert.equal(env.tabMsgs.filter((m) => m.type === "HIDE_SESSION_BORDER").length, 0);
  assert.equal((await env.message({ type: "GET_STATUS" })).link.word, "Ready");
  // A drop that outlasts the grace is shown.
  await env.clock.advance(5000);
  assert.ok(env.runtimeMsgs.some(disconnected));
  await until(() => env.tabMsgs.some((m) => m.type === "HIDE_SESSION_BORDER"), "a HIDE_SESSION_BORDER tab message");
});

test("a relink after a short drop is not logged", async () => {
  const env = linkEnv();
  const s = await env.link();
  env.runtimeMsgs.length = 0;
  s.close(1006, "blip");
  await env.clock.advance(2000);
  const again = await until(() => env.sockets.slice(1).find((r) => r.readyState === 0), "a reconnect socket");
  again.open();
  await tick(10);
  const logged = env.runtimeMsgs.filter((m) => m.type === "STATUS_UPDATE" && m.log === "Connected to MCP bridge server");
  assert.equal(logged.length, 0, JSON.stringify(env.runtimeMsgs));
  assert.equal((await env.message({ type: "GET_STATUS" })).connected, true);
});

test("stop and auto-connect switches do nothing", async () => {
  const env = linkEnv();
  await env.link();
  assert.deepEqual(await env.message({ type: "STOP_MCP" }), { ok: true });
  assert.deepEqual(await env.message({ type: "SET_AUTO_CONNECT", value: false }), { ok: true });
  const status = await env.message({ type: "GET_STATUS" });
  assert.equal(status.running, true);
  assert.equal(status.connected, true);
});

// ─── Ten idle minutes, over a restart of the worker ──────────

const ACTIVITY = "autodom.bridgeActivityAt";
const MINUTE = 60000;
// What a worker that starts now does about staying awake: [awake?, the alarm's minutes].
async function startsAfter(env) {
  const alarms = [];
  const awake = [];
  env.sw.chrome.alarms.get = (_name, cb) => cb(undefined);
  env.sw.chrome.alarms.create = (name, { periodInMinutes }) => name === "autodom-bridge-watchdog" && alarms.push(periodInMinutes);
  env.sw.ctx.AutoDOMBrowser.keepAwake = (on) => awake.push(on);
  await env.sw.run("_bridgeActivityLoaded");
  env.sw.run("_syncBridgeWatchdog()");
  await env.sw.run('_syncOffscreenKeepalive("test")');
  return [awake.at(-1), alarms.at(-1)];
}

test("a worker that restarts while no bridge was there for long is still idle", async () => {
  const idle = linkEnv({ session: { [ACTIVITY]: STARTED - 11 * MINUTE } });
  assert.deepEqual(await startsAfter(idle), [false, 2]);
  await until(() => idle.sockets.length, "a look for a bridge all the same");
  const recent = linkEnv({ session: { [ACTIVITY]: STARTED - 4 * MINUTE } });
  assert.deepEqual(await startsAfter(recent), [true, 0.5]);
  assert.ok(recent.sw.run("Date.now() - _lastBridgeActivityAt") >= 4 * MINUTE, "and the time goes on, it does not begin again");
  assert.deepEqual(await startsAfter(linkEnv()), [true, 0.5], "a browser that has just started is not idle");
});

test("a link, a tool call and the end of a link count as activity, and are kept", async () => {
  const env = linkEnv({ session: { [ACTIVITY]: STARTED - 11 * MINUTE } });
  const saved = [];
  env.sw.chrome.storage.session.set = async (o) => void (o[ACTIVITY] && saved.push(o[ACTIVITY]));
  await env.sw.run("_bridgeActivityLoaded");
  const s = await env.link();
  assert.equal(env.sw.run("Date.now() - _lastBridgeActivityAt < 5000"), true);
  assert.equal(saved.length, 1);
  env.sw.run("_noteBridgeActivity(); _noteBridgeActivity()");
  assert.equal(saved.length, 1, "not for every call");
  env.sw.run("_lastBridgeActivityAt -= 60 * 60000; _activitySavedAt = 0");
  s.close(1006, "gone");
  assert.equal(env.sw.run("_bridgeLongIdle()"), false, "the ten minutes begin when the bridge goes");
  assert.equal(saved.length, 2);
});

test("a tool call that comes before the saved time is read is not forgotten", async () => {
  const env = linkEnv({ session: { [ACTIVITY]: STARTED - 11 * MINUTE } });
  env.sw.run("_noteBridgeActivity()");
  await env.sw.run("_bridgeActivityLoaded");
  assert.equal(env.sw.run("_bridgeLongIdle()"), false);
});
