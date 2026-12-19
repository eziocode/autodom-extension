// Where this extension was loaded from, as the popup will show it: the kind of
// install the bridge runs from (SERVER_INFO.install), and whether this copy is
// the one in the bridge's owned folder, proven by reading back the marker file
// the bridge writes there. A copy from elsewhere is never replaced by the
// bridge. Loads the real service worker (tests/helpers/sw-harness.mjs) with a
// scripted socket, a fake clock and a scripted fetch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadSw, autoStub, event, plain } from "./helpers/sw-harness.mjs";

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
  return {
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
}

const MARKER_URL = "chrome-extension://test/install-marker.json";

// markerFile: the body served at install-marker.json, or null for a 404.
function placeEnv({ markerFile = null } = {}) {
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
      this.sent.push(JSON.parse(data));
    }
    close(code = 1000, reason = "") {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.({ code, reason, wasClean: true });
    }
    open() {
      this.readyState = 1;
      this.onopen?.();
    }
    deliver(msg) {
      return this.onmessage?.({ data: JSON.stringify(msg) });
    }
  }
  const fetched = [];
  const fetch = async (url) => {
    fetched.push(String(url));
    if (String(url) === MARKER_URL && markerFile !== null) {
      return new Response(JSON.stringify(markerFile), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
  const runtimeMsgs = [];
  const sw = loadSw({
    noSocket: true,
    WebSocket: TestSocket,
    local: { autodomInstanceId: "inst-place", autodomAutoUpdateEnabled: true },
    globals: { ...fakeClock(), fetch },
    setup(chrome) {
      chrome.runtime.sendMessage = (m) => {
        runtimeMsgs.push(plain(m));
        return Promise.resolve();
      };
      chrome.runtime.onInstalled = event();
      chrome.runtime.sendNativeMessage = (_host, _msg, cb) => realSetTimeout(() => cb({ ok: true }), 0);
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
      for (const fn of sw.chrome.runtime.onMessage.listeners) fn(msg, { id: "test" }, respond);
    });
  const link = async () => {
    const s = await until(() => sockets[0], "the first WebSocket");
    s.open();
    await until(() => s.sent.find((f) => f.type === "KEEPALIVE"), "the first KEEPALIVE");
    return s;
  };
  // SERVER_INFO without a version, so no server sync starts on its own.
  const serverInfo = (s, install) =>
    s.deliver({
      type: "SERVER_INFO",
      serverPath: "/somewhere/server/index.js",
      port: 9876,
      ...(install ? { install } : {}),
    });
  const installAfter = (want) =>
    until(async () => {
      const st = await message({ type: "GET_STATUS" });
      return st.install && st.install.extension === want ? st.install : null;
    }, `install.extension "${want}"`);
  return { sw, sockets, fetched, runtimeMsgs, message, link, serverInfo, installAfter };
}

const OWNED = { kind: "owned", root: "/h/AutoDOM", marker: "abc", launcherUpdate: false };

test("an older bridge leaves the place unknown", async () => {
  const env = placeEnv();
  const s = await env.link();
  await env.serverInfo(s, null);
  await tick(10);
  const st = await env.message({ type: "GET_STATUS" });
  assert.deepEqual(st.install, { bridge: "unknown", extension: "unknown", launcherUpdate: false });
  assert.equal(env.fetched.includes(MARKER_URL), false, "no marker is read for an older bridge");
});

test("a clone bridge leaves the extension unknown", async () => {
  const env = placeEnv({ markerFile: { marker: "abc" } });
  const s = await env.link();
  await env.serverInfo(s, { kind: "clone", root: "/src", marker: null, launcherUpdate: false });
  await until(async () => (await env.message({ type: "GET_STATUS" })).install?.bridge === "clone", "bridge clone");
  const st = await env.message({ type: "GET_STATUS" });
  assert.deepEqual(st.install, { bridge: "clone", extension: "unknown", launcherUpdate: false });
  assert.equal(env.fetched.includes(MARKER_URL), false, "no marker is read for a clone");
});

test("the owned folder is proven by the marker", async () => {
  const env = placeEnv({ markerFile: { marker: "abc" } });
  const s = await env.link();
  await env.serverInfo(s, OWNED);
  const install = await env.installAfter("owned");
  assert.deepEqual(install, { bridge: "owned", extension: "owned", launcherUpdate: false });
  assert.ok(env.fetched.includes(MARKER_URL));
  // STATUS_UPDATE carries the same object.
  env.runtimeMsgs.length = 0;
  env.sw.run('broadcastStatus(true, "x")');
  const update = await until(() => env.runtimeMsgs.find((m) => m.type === "STATUS_UPDATE" && m.install), "a STATUS_UPDATE");
  assert.deepEqual(update.install, install);
});

test("a copy from elsewhere is recognised", async () => {
  for (const markerFile of [null, { marker: "other" }]) {
    const env = placeEnv({ markerFile });
    const s = await env.link();
    await env.serverInfo(s, OWNED);
    const install = await env.installAfter("elsewhere");
    assert.deepEqual(install, { bridge: "owned", extension: "elsewhere", launcherUpdate: false }, JSON.stringify(markerFile));
  }
});

async function autoUpdateFrames(env) {
  const s = await env.link();
  return { s, frames: () => s.sent.filter((f) => f.type === "SELF_UPDATE") };
}

test("a copy from elsewhere is not replaced by the bridge", async () => {
  const env = placeEnv({ markerFile: { marker: "other" } });
  const { s, frames } = await autoUpdateFrames(env);
  await env.serverInfo(s, OWNED);
  await env.installAfter("elsewhere");
  const started = await env.sw.run('_maybeAutoSelfUpdateViaBridge({ version: "99.0.0" }, "test")');
  await tick(20);
  assert.equal(started, false);
  assert.deepEqual(frames(), []);
  // Any self-update the worker still starts (the popup, a server sync) leaves extension/ alone.
  await env.sw.run('_startBridgeSelfUpdate("test")');
  await until(() => frames().length === 1, "a SELF_UPDATE frame");
  assert.equal(frames()[0].scope, "server");
});

test("the owned copy still updates through the bridge", async () => {
  const env = placeEnv({ markerFile: { marker: "abc" } });
  const { s, frames } = await autoUpdateFrames(env);
  await env.serverInfo(s, OWNED);
  await env.installAfter("owned");
  const started = await env.sw.run('_maybeAutoSelfUpdateViaBridge({ version: "99.0.0" }, "test")');
  await until(() => frames().length === 1, "a SELF_UPDATE frame");
  await tick(20);
  assert.equal(started, true);
  assert.equal(frames().length, 1);
  assert.notEqual(frames()[0].scope, "server");
});

test("a launcher that is too old is passed on", async () => {
  const env = placeEnv({ markerFile: { marker: "abc" } });
  const s = await env.link();
  await env.serverInfo(s, { ...OWNED, launcherUpdate: true });
  const install = await env.installAfter("owned");
  assert.equal(install.launcherUpdate, true);
});
