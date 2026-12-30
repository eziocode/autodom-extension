// What the popup's notices and Config tab read from the worker: both versions and
// whether the extension is linked (GET_STATUS / STATUS_UPDATE), and the native
// helper's version and install folder (GET_INSTALL_INFO). Loads the real service
// worker (tests/helpers/sw-harness.mjs) with a scripted socket, a fake clock and a
// scripted native helper.
import { test } from "node:test";
import assert from "node:assert/strict";
import { autoStub, event, loadSw, panelSender, plain, provenServer } from "./helpers/sw-harness.mjs";

const realSetTimeout = setTimeout;
const tick = (ms = 2) => new Promise((r) => realSetTimeout(r, ms));
async function until(fn, what, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await tick();
  }
  throw new Error(`timed out waiting for ${what}`);
}

// Timers and Date for the worker's sandbox (as tests/sw-always-link.test.mjs):
// nothing the worker schedules runs unless a test advances the clock.
function fakeClock() {
  let now = Date.parse("2026-12-19T10:00:00Z");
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

// helperReply: what the native helper answers to every request.
function infoEnv({ helperReply = { ok: true } } = {}) {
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
    deliver(msg) {
      return this.onmessage?.({ data: JSON.stringify(msg) });
    }
  }
  const native = [];
  const runtimeMsgs = [];
  const sw = loadSw({
    noSocket: true,
    WebSocket: TestSocket,
    local: { autodomInstanceId: "inst-info", autodomAutoUpdateEnabled: false },
    globals: { ...clock.globals, fetch: async () => new Response("not found", { status: 404 }) },
    setup(chrome) {
      chrome.runtime.sendMessage = (m) => {
        runtimeMsgs.push(plain(m));
        return Promise.resolve();
      };
      chrome.runtime.onInstalled = event();
      chrome.runtime.id = "kpjdffgogiajnkajnjneiboaincnaokf";
      chrome.runtime.sendNativeMessage = (host, msg, cb) => {
        native.push(plain({ host, msg }));
        realSetTimeout(() => cb(provenServer.helper(msg) ?? structuredClone(helperReply)), 0);
      };
      chrome.management = { getSelf: (cb) => cb({ installType: "development" }) };
      chrome.windows = autoStub();
      Object.assign(chrome.windows, {
        onCreated: event(),
        onRemoved: event(),
        getAll: async () => [{ id: 1, type: "normal" }],
      });
      chrome.alarms = autoStub();
      Object.assign(chrome.alarms, { onAlarm: event(), get: (_n, cb) => cb?.(undefined) });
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
  const link = async () => {
    const s = await until(() => sockets[0], "the first WebSocket");
    s.open();
    await until(() => s.sent.find((f) => f.type === "KEEPALIVE"), "the first KEEPALIVE");
    return s;
  };
  const versionRequests = () => native.filter((n) => n.msg?.cmd === "version").length;
  return { sw, clock, sockets, native, runtimeMsgs, message, link, versionRequests };
}

const OWNED = { kind: "owned", root: "/h/AutoDOM", marker: "m", launcherUpdate: false };
const serverInfo = (s, extra) =>
  s.deliver({ type: "SERVER_INFO", serverPath: "/h/AutoDOM/server/index.js", port: 9876, ...extra });

test("status carries both versions", async () => {
  const env = infoEnv();
  const s = await env.link();
  await serverInfo(s, { version: "8.5.0", install: OWNED });
  const st = await env.message({ type: "GET_STATUS" });
  assert.equal(st.serverVersion, "8.5.0");
  assert.equal(st.extensionVersion, env.sw.chrome.runtime.getManifest().version);
  assert.equal(st.linked, true);
  assert.equal(st.linked, st.connected);
  // STATUS_UPDATE carries the same fields.
  env.runtimeMsgs.length = 0;
  env.sw.run('broadcastStatus(true, "x")');
  const update = await until(() => env.runtimeMsgs.find((m) => m.type === "STATUS_UPDATE"), "a STATUS_UPDATE");
  assert.equal(update.serverVersion, "8.5.0");
  assert.equal(update.extensionVersion, "8.0.1");
  assert.equal(update.linked, true);
});

test("an older bridge has no server version until it says one", async () => {
  const env = infoEnv();
  const before = await env.message({ type: "GET_STATUS" });
  assert.equal(before.serverVersion, null);
  assert.equal(before.linked, false);
  const s = await env.link();
  await serverInfo(s, {});
  await tick(10);
  const st = await env.message({ type: "GET_STATUS" });
  assert.equal(st.serverVersion, null);
  assert.equal(st.linked, true);
});

test("a long drop clears the server version", async () => {
  const env = infoEnv();
  const s = await env.link();
  await serverInfo(s, { version: "8.5.0", install: OWNED });
  assert.equal((await env.message({ type: "GET_STATUS" })).serverVersion, "8.5.0");
  s.close(1006, "gone");
  // A blip keeps it.
  await env.clock.advance(5000);
  const blip = await env.message({ type: "GET_STATUS" });
  assert.equal(blip.linked, false);
  assert.equal(blip.serverVersion, "8.5.0");
  // Past LINK_BLIP_GRACE_MS it is gone.
  await env.clock.advance(5001);
  const st = await env.message({ type: "GET_STATUS" });
  assert.equal(st.serverVersion, null);
  assert.equal(st.linked, false);
});

test("install info comes from the helper", async () => {
  const env = infoEnv({
    helperReply: {
      ok: true,
      version: "8.5.0",
      node: "v22",
      install: { kind: "owned", root: "/h/AutoDOM" },
      launcherVersion: "8.5.0",
    },
  });
  const info = await env.message({ type: "GET_INSTALL_INFO" });
  assert.deepEqual(info, {
    helper: { ok: true, version: "8.5.0", launcherVersion: "8.5.0", kind: "owned", root: "/h/AutoDOM" },
    appExtensionDir: "/h/AutoDOM/extension",
  });
});

test("no helper", async () => {
  const env = infoEnv({ helperReply: { ok: false, unavailable: true } });
  const info = await env.message({ type: "GET_INSTALL_INFO" });
  assert.equal(info.helper.ok, false);
  assert.equal(info.appExtensionDir, null);
});

test("the helper is asked at most once per ten seconds", async () => {
  const env = infoEnv({
    helperReply: { ok: true, version: "8.5.0", install: { kind: "owned", root: "/h/AutoDOM" }, launcherVersion: null },
  });
  const before = env.versionRequests();
  const first = await env.message({ type: "GET_INSTALL_INFO" });
  await env.clock.advance(1000);
  const second = await env.message({ type: "GET_INSTALL_INFO" });
  assert.equal(env.versionRequests() - before, 1);
  assert.deepEqual(second, first);
  // Past ten seconds it asks again.
  await env.clock.advance(9000);
  await env.message({ type: "GET_INSTALL_INFO" });
  assert.equal(env.versionRequests() - before, 2);
});
