// Where this extension was loaded from, as the popup will show it: the kind of
// install the bridge runs from (SERVER_INFO.install), and whether this copy is
// the one in the bridge's owned folder, proven by reading back the marker file
// the bridge writes there. A copy from elsewhere is never replaced by the
// bridge. Loads the real service worker (tests/helpers/sw-harness.mjs) with a
// scripted socket, a fake clock and a scripted fetch.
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

const MARKER_URL = "chrome-extension://kpjdffgogiajnkajnjneiboaincnaokf/install-marker.json";

// markerFile: the body served at install-marker.json, or null for a 404.
// helperMissing: the browser reports the native helper as not registered.
// navigator: fields merged into the worker's navigator (platform, userAgentData).
// store: a plain object standing in for chrome.storage.local that outlives the worker (the
// harness's own area forgets every set), so a second placeEnv with it is a worker restart.
// helperBrowser: what the helper answers to { cmd: "browser" } (undefined: an older helper that
// does not know the request). nativeCalls collects every command sent to the helper.
function placeEnv({ markerFile = null, helperMissing = false, store = null, navigator = null, helperBrowser } = {}) {
  const sockets = [];
  const nativeCalls = [];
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
    navigator,
    local: { autodomInstanceId: "inst-place", autodomAutoUpdateEnabled: true },
    globals: { ...fakeClock(), fetch },
    setup(chrome) {
      if (store) {
        const seed = { autodomInstanceId: "inst-place", autodomAutoUpdateEnabled: true };
        chrome.storage.local.get = (k, cb) => {
          const out = {};
          for (const key of Array.isArray(k) ? k : [k]) {
            const v = store[key] !== undefined ? store[key] : seed[key];
            if (v !== undefined) out[key] = structuredClone(v);
          }
          if (typeof cb === "function") realSetTimeout(() => cb(out), 0);
          return Promise.resolve(out);
        };
        chrome.storage.local.set = (o, cb) => {
          Object.assign(store, structuredClone(plain(o)));
          if (typeof cb === "function") realSetTimeout(cb, 0);
          return Promise.resolve();
        };
      }
      chrome.runtime.sendMessage = (m) => {
        runtimeMsgs.push(plain(m));
        return Promise.resolve();
      };
      chrome.runtime.onInstalled = event();
      chrome.runtime.id = "kpjdffgogiajnkajnjneiboaincnaokf";
      chrome.permissions = { contains: async () => true };
      chrome.runtime.sendNativeMessage = (_host, msg, cb) => {
        nativeCalls.push(msg?.cmd);
        const reply =
          msg?.cmd === "browser"
            ? helperBrowser === undefined
              ? { ok: false, error: "unknown cmd: browser" }
              : { ok: true, browser: helperBrowser }
            : { ok: true };
        realSetTimeout(() => cb(provenServer.helper(msg) ?? reply), 0);
      };
      if (helperMissing) {
        chrome.permissions = { contains: async () => true };
        chrome.runtime.sendNativeMessage = (_host, msg, cb) => {
          // It was there for the link and is gone afterwards: without it there is no link.
          const proof = provenServer.helper(msg);
          if (proof) return void realSetTimeout(() => cb(proof), 0);
          chrome.runtime.lastError = { message: "Specified native messaging host not found." };
          realSetTimeout(() => {
            cb(undefined);
            chrome.runtime.lastError = undefined;
          }, 0);
        };
      }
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
  return { sw, sockets, fetched, runtimeMsgs, nativeCalls, message, link, serverInfo, installAfter };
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

// ─── Which setup command the hints name ──────────────────────
// An npm install has no setup.sh: its hints say `autodom setup`. A clone or a
// share bundle keeps the ./setup.sh text. No bridge yet counts as npm.

const SETUP_CASES = [
  { name: "an npm install", install: OWNED, expected: "autodom setup" },
  { name: "a clone", install: { kind: "clone", root: "/src", marker: null, launcherUpdate: false }, expected: "./setup.sh" },
  { name: "a share bundle", install: { kind: "bundle", root: "/b", marker: null, launcherUpdate: false }, expected: "./setup.sh" },
  { name: "an older bridge", install: null, expected: "autodom setup" },
];

// Runs the worker's Bridge check, answering the BRIDGE_STATUS requests it sends over a linked
// socket (the worker's own timeout is on the fake clock and would never fire).
async function runCheck(env, socket) {
  let answered = 0;
  const timer = setInterval(() => {
    const asked = socket ? socket.sent.filter((f) => f.type === "BRIDGE_STATUS").length : 0;
    while (answered < asked) {
      answered += 1;
      socket.deliver({ type: "BRIDGE_STATUS_RESPONSE", status: { version: "1.0.0", pid: 1 } });
    }
  }, 2);
  try {
    return plain(await env.sw.run("_runBridgeCheck()"));
  } finally {
    clearInterval(timer);
  }
}

test("GET_STATUS carries the setup command for the install kind", async () => {
  for (const { name, install, expected } of SETUP_CASES) {
    const env = placeEnv({ markerFile: { marker: "abc" } });
    const s = await env.link();
    await env.serverInfo(s, install);
    await tick(10);
    const st = await env.message({ type: "GET_STATUS" });
    assert.equal(st.setupCommand, expected, name);
  }
});

test("no bridge means the npm hint", async () => {
  const env = placeEnv();
  const st = await env.message({ type: "GET_STATUS" });
  assert.equal(st.setupCommand, "autodom setup");
});

test("the helper hint names autodom setup for an npm install", async () => {
  const env = placeEnv({ markerFile: { marker: "abc" }, helperMissing: true });
  const s = await env.link();
  await env.serverInfo(s, OWNED);
  await env.installAfter("owned");
  const check = await runCheck(env, s);
  const helper = check.rows.find((r) => r.id === "helper");
  assert.match(helper.detail, /Not installed/);
  assert.match(helper.detail, /autodom setup/);
  assert.doesNotMatch(helper.detail, /setup\.sh/);
  assert.equal(check.helperCommand, "autodom setup");
});

test("a clone keeps the setup.sh hint", async () => {
  const env = placeEnv({ helperMissing: true });
  const s = await env.link();
  await env.serverInfo(s, { kind: "clone", root: "/src", marker: null, launcherUpdate: false });
  await until(async () => (await env.message({ type: "GET_STATUS" })).install?.bridge === "clone", "bridge clone");
  const check = await runCheck(env, s);
  const helper = check.rows.find((r) => r.id === "helper");
  assert.match(helper.detail, /Run \.\/setup\.sh once, then restart the browser\./);
  assert.equal(check.helperCommand, `./setup.sh --extension-id ${check.extensionId}`);
});

test("no bridge means the helper hint names autodom setup", async () => {
  const env = placeEnv({ helperMissing: true });
  const check = await runCheck(env, null);
  const helper = check.rows.find((r) => r.id === "helper");
  assert.match(helper.detail, /autodom setup/);
  assert.doesNotMatch(helper.detail, /setup\.sh/);
});

test("a legacy server with no helper names the setup command, interpolated", async () => {
  // runCheck answers BRIDGE_STATUS with version 1.0.0 and no autoRestart: older than the
  // extension and predating self-updating.
  const cases = [
    { name: "an npm install", install: OWNED, expected: /run autodom setup once/ },
    { name: "an older bridge", install: null, expected: /run autodom setup once/ },
    {
      name: "a clone",
      install: { kind: "clone", root: "/src", marker: null, launcherUpdate: false },
      expected: /run \.\/setup\.sh once/,
    },
  ];
  for (const { name, install, expected } of cases) {
    const env = placeEnv({ markerFile: { marker: "abc" }, helperMissing: true });
    const s = await env.link();
    await env.serverInfo(s, install);
    if (install) await until(async () => (await env.message({ type: "GET_STATUS" })).install?.bridge === install.kind, `bridge ${install.kind}`);
    const check = await runCheck(env, s);
    const row = check.rows.find((r) => r.id === "version");
    assert.ok(row, `${name}: a Versions row`);
    assert.match(row.detail, /predates self-updating/, name);
    assert.match(row.detail, expected, name);
    assert.doesNotMatch(row.detail, /\$\{/, name);
  }
});

// ─── The kind outlives the worker ────────────────────────────
// A clone user's worker restarts (MV3 does that all the time) before any bridge answers: the
// hints must still name ./setup.sh, from the kind the last SERVER_INFO gave.

const NPM_LINE = "Run: npm install -g @aswincodes/autodom && autodom setup";
const SCRIPT_LINE = "Run ./setup.sh in your AutoDOM folder, then reopen this popup.";

// The Set up AutoDOM status, once a helper request has found the helper missing.
async function setupStatus(env) {
  await env.sw.run('_nativeHostRequest("version")');
  return until(async () => {
    const st = await env.message({ type: "GET_STATUS" });
    return st.link && st.link.word === "Set up AutoDOM" ? st : null;
  }, "the Set up AutoDOM status");
}

test("a clone kind survives a worker restart", async () => {
  const store = {};
  const first = placeEnv({ store, helperMissing: true });
  const s = await first.link();
  await first.serverInfo(s, { kind: "clone", root: "/src", marker: null, launcherUpdate: false });
  await until(() => store.lastInstallKind === "clone", "lastInstallKind saved");

  const second = placeEnv({ store, helperMissing: true }); // no SERVER_INFO this time
  const st = await until(async () => {
    const r = await second.message({ type: "GET_STATUS" });
    return r.setupCommand === "./setup.sh" ? r : null;
  }, "setupCommand ./setup.sh after the restart");
  assert.equal(st.setupIsScript, true);
  assert.equal(st.install.bridge, "clone", "no SERVER_INFO yet: the stored kind");
  const status = await setupStatus(second);
  assert.equal(status.link.detail, SCRIPT_LINE);
});

// ─── Before SERVER_INFO on a link ────────────────────────────
// A restarted worker links before the bridge's SERVER_INFO arrives. Until it does, install.bridge
// is the stored kind, or absent when none was stored, so the popup's migrate banner (which an
// "unknown" bridge turns on) does not flash for an npm user. An older bridge that sends
// SERVER_INFO without install still ends up "unknown".

const { readFile: readSrc } = await import("node:fs/promises");
const vm = await import("node:vm");
async function popupNotices(status) {
  const src = await readSrc(new URL("../extension/popup/notices.js", import.meta.url), "utf8");
  const ctx = { Array, Object, String, JSON, Date, isNaN, parseInt };
  ctx.globalThis = ctx;
  vm.runInNewContext(src, ctx);
  return plain(ctx.AutoDOMNotices.notices({ status, dismissed: {}, now: Date.now() })).map((n) => n.id);
}

test("linked before SERVER_INFO: the stored kind, then the live one", async () => {
  const store = { lastInstallKind: "owned" };
  const env = placeEnv({ store, markerFile: { marker: "abc" } });
  const s = await env.link();
  const before = await until(async () => {
    const st = await env.message({ type: "GET_STATUS" });
    return st.linked && st.install?.bridge === "owned" ? st : null;
  }, "the stored kind while linked");
  assert.deepEqual(await popupNotices(before), [], "no migrate banner for an npm user");

  // An older bridge answers SERVER_INFO without install: unknown, which shows the banner.
  await env.serverInfo(s, null);
  const after = await until(async () => {
    const st = await env.message({ type: "GET_STATUS" });
    return st.install?.bridge === "unknown" ? st : null;
  }, "bridge unknown after an older SERVER_INFO");
  assert.deepEqual(await popupNotices(after), ["migrate"]);
  assert.equal(store.lastInstallKind, "owned", "unknown is never stored");

  // A relink starts over: the stored kind until this link's SERVER_INFO.
  s.close(1006);
  env.sw.run("connectWebSocket()");
  const s2 = await until(() => env.sockets[1], "the second WebSocket");
  s2.open();
  await until(async () => {
    const st = await env.message({ type: "GET_STATUS" });
    return st.linked && st.install?.bridge === "owned";
  }, "the stored kind after a relink");
});

test("linked before SERVER_INFO with nothing stored: no bridge kind, so no banner", async () => {
  const env = placeEnv({ store: {} });
  const s = await env.link();
  const st = await until(async () => {
    const r = await env.message({ type: "GET_STATUS" });
    return r.linked ? r : null;
  }, "linked");
  assert.equal(Object.hasOwn(st.install, "bridge"), false, JSON.stringify(st.install));
  assert.deepEqual(await popupNotices(st), []);
  await env.serverInfo(s, null);
  await until(async () => (await env.message({ type: "GET_STATUS" })).install?.bridge === "unknown", "bridge unknown");
});

test("with no kind ever seen the hint is the npm line", async () => {
  const env = placeEnv({ store: {}, helperMissing: true });
  const status = await setupStatus(env);
  assert.equal(status.link.detail, NPM_LINE);
  assert.equal(status.setupCommand, "autodom setup");
  assert.equal(status.setupIsScript, false);
});

test("on Windows the npm hint names two commands (PowerShell 5.1 rejects &&)", async () => {
  for (const nav of [{ platform: "Win32" }, { userAgentData: { platform: "Windows" } }]) {
    const env = placeEnv({ store: {}, helperMissing: true, navigator: nav });
    const status = await setupStatus(env);
    assert.equal(status.link.detail, "Run npm install -g @aswincodes/autodom, then autodom setup", JSON.stringify(nav));
  }
  for (const nav of [{ platform: "MacIntel" }, { platform: "darwin" }, { platform: "Linux x86_64" }]) {
    const env = placeEnv({ store: {}, helperMissing: true, navigator: nav });
    const status = await setupStatus(env);
    assert.equal(status.link.detail, NPM_LINE, JSON.stringify(nav));
  }
});

test("a live kind wins over the stored one", async () => {
  const store = { lastInstallKind: "clone" };
  const env = placeEnv({ store, markerFile: { marker: "abc" }, helperMissing: true });
  const s = await env.link();
  await env.serverInfo(s, OWNED);
  await env.installAfter("owned");
  const st = await env.message({ type: "GET_STATUS" });
  assert.equal(st.setupCommand, "autodom setup");
  assert.equal(store.lastInstallKind, "owned");
});

test("the worker names ./setup.sh in one place only", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../extension/background/service-worker.js", import.meta.url), "utf8");
  const code = src.split("\n").filter((l) => !/^\s*\/\//.test(l));
  const hits = code.filter((l) => l.includes("./setup.sh"));
  assert.equal(hits.length, 1, hits.join("\n"));
});

// ── The browser's name: brands first, then the helper that the browser launched ──

const ENGINE_ONLY = { userAgentData: { brands: [{ brand: "Chromium", version: "159" }, { brand: "Not/A)Brand", version: "8" }] } };
const keepaliveNames = (s) => s.sent.filter((f) => f.type === "KEEPALIVE").map((f) => f.browser && f.browser.name);

test("a browser whose brands say only Chromium is named by the helper", async () => {
  const store = {};
  const env = placeEnv({ store, navigator: ENGINE_ONLY, helperBrowser: "Ulaa" });
  const s = await env.link();
  await until(() => keepaliveNames(s).includes("Ulaa"), "a KEEPALIVE that names Ulaa");
  assert.equal(store.helperBrowserName, "Ulaa", "a real answer is remembered");
  assert.equal(keepaliveNames(s).at(-1), "Ulaa");
  assert.equal(env.nativeCalls.filter((c) => c === "browser").length, 1, "the helper is asked once");
});

test("a brand that names the browser never asks the helper", async () => {
  const nav = { userAgentData: { brands: [{ brand: "Chromium", version: "159" }, { brand: "Brave", version: "159" }] } };
  const env = placeEnv({ store: {}, navigator: nav, helperBrowser: "Ulaa" });
  const s = await env.link();
  await tick(30);
  assert.deepEqual([...new Set(keepaliveNames(s))], ["Brave"]);
  assert.equal(env.nativeCalls.includes("browser"), false);
});

test("a remembered name is used without asking the helper again", async () => {
  const env = placeEnv({ store: { helperBrowserName: "Ulaa" }, navigator: ENGINE_ONLY, helperBrowser: "Other" });
  const s = await env.link();
  await until(() => keepaliveNames(s).includes("Ulaa"), "a KEEPALIVE that names Ulaa");
  assert.equal(env.nativeCalls.includes("browser"), false);
});

test("a helper that cannot name the browser leaves it as Chromium", async () => {
  for (const helperBrowser of [null, "", undefined]) {
    const store = {};
    const env = placeEnv({ store, navigator: ENGINE_ONLY, helperBrowser });
    const s = await env.link();
    await tick(30);
    assert.deepEqual([...new Set(keepaliveNames(s))], ["Chromium"], JSON.stringify(helperBrowser));
    assert.equal(store.helperBrowserName, undefined);
  }
});
