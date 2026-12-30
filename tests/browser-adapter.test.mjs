// What differs between Chromium and Firefox sits behind AutoDOMBrowser
// (background/browser-adapter.js, replaced by firefox/adapter.js in the Firefox
// build). These load both, and the real service worker on top of each.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { loadSw, ready, event, plain } from "./helpers/sw-harness.mjs";

const EXT = join(dirname(fileURLToPath(import.meta.url)), "..", "extension");
const NO_HELPER = "Run `autodom setup`, then restart Firefox.";

const tick = (ms = 2) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await tick();
  }
  throw new Error(`timed out waiting for ${what}`);
}

// Only the adapter files, with the timers they start.
function adapter(files, chrome = {}, navigator = {}) {
  const timers = new Map();
  let seq = 0;
  const ctx = {
    chrome,
    navigator,
    setInterval: (fn, ms) => (timers.set(++seq, { fn, ms }), seq),
    clearInterval: (id) => timers.delete(id),
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const f of files) vm.runInContext(readFileSync(join(EXT, f), "utf8"), ctx, { filename: f });
  return { browser: ctx.AutoDOMBrowser, timers, ctx };
}
const CHROMIUM = ["background/browser-adapter.js"];
const GECKO = [...CHROMIUM, "firefox/adapter.js"];

test("chromium adapter is a pass-through", () => {
  const chrome = { debugger: { attach() {} } };
  const { browser, timers } = adapter(CHROMIUM, chrome);
  assert.equal(browser.cdp, chrome.debugger);
  assert.equal(browser.engine, "chromium");
  assert.deepEqual(plain(browser.can), { trustedInput: true, axTree: true, cspEval: true, tabSound: true });
  browser.keepAwake(true);
  assert.equal(timers.size, 0);
});

test("chromium names itself by its own brand", () => {
  const named = (brands) => adapter(CHROMIUM, {}, { userAgentData: { brands: brands.map((brand) => ({ brand })) } }).browser.name();
  assert.equal(named(["Not/A)Brand", "Chromium", "Brave"]), "Brave");
  assert.equal(named(["Not/A)Brand", "Chromium"]), "Chromium");
  assert.equal(adapter(CHROMIUM).browser.name(), "Chromium");
});

test("no browser checks outside the adapter", () => {
  for (const f of readdirSync(join(EXT, "background")).filter((n) => n.endsWith(".js"))) {
    const src = readFileSync(join(EXT, "background", f), "utf8");
    assert.doesNotMatch(src, /IS_FIREFOX|isFirefox\(/, f);
    if (f !== "browser-adapter.js") assert.doesNotMatch(src, /chrome\??\.debugger/, f);
  }
});

test("keepAwake on gecko calls getPlatformInfo every 20 s and stops when off", () => {
  let calls = 0;
  const { browser, timers } = adapter(GECKO, { runtime: { getPlatformInfo: async () => void calls++ } });
  browser.keepAwake(true);
  browser.keepAwake(true); // already on: still one timer
  assert.equal(timers.size, 1);
  const [{ fn, ms }] = timers.values();
  assert.equal(ms, 20000);
  fn();
  fn();
  assert.equal(calls, 2);
  browser.keepAwake(false);
  assert.equal(timers.size, 0);
});

test("gecko name is Firefox, and it cannot do what only DevTools can", () => {
  const { browser, ctx } = adapter(GECKO);
  assert.equal(browser.name(), "Firefox");
  assert.equal(browser.engine, "gecko");
  assert.deepEqual(plain(browser.can), { trustedInput: false, axTree: false, cspEval: false, tabSound: false });
  assert.deepEqual(plain(browser.notPossible("print_to_pdf", "no API")), { error: "print_to_pdf is not possible in Firefox: no API" });
  // The debugger's stand-in loads after the adapter, so it is looked up each time.
  assert.equal(browser.cdp, undefined);
  ctx.AutoDOMFirefoxCdp = {};
  assert.equal(browser.cdp, ctx.AutoDOMFirefoxCdp);
});

test("the gecko panel toggle calls sidebarAction inside the user's click", async () => {
  let toggled = 0;
  const { browser } = adapter(GECKO, { sidebarAction: { toggle: async () => void toggled++ } });
  const done = browser.panel.toggle(1);
  assert.equal(toggled, 1, "before any await");
  assert.equal(await done, true);
});

test("the panel page's port is answered in both browsers", () => {
  for (const files of [CHROMIUM, GECKO]) {
    const onConnect = event();
    adapter(files, { runtime: { onConnect } });
    assert.equal(onConnect.listeners.length, 1, files.at(-1));
  }
});

test("the chromium panel toggle opens the panel, then asks the open one to close", async () => {
  const onConnect = event();
  const opened = [];
  const chrome = { runtime: { onConnect }, sidePanel: { open: async (at) => void opened.push(plain(at)) } };
  const { browser } = adapter(CHROMIUM, chrome);
  assert.equal(await browser.panel.toggle(7), true);
  assert.deepEqual(opened, [{ windowId: 7 }]);
  const sent = [];
  const port = { name: "autodom-sidepanel", onMessage: event(), onDisconnect: event(), postMessage: (m) => sent.push(plain(m)) };
  onConnect.fire(port);
  port.onMessage.fire({ type: "AUTODOM_SIDEPANEL_HELLO", windowId: 7 });
  await browser.panel.toggle(7);
  assert.deepEqual(sent, [{ type: "AUTODOM_SIDEPANEL_CLOSE" }]);
  assert.equal(opened.length, 1);
  port.onDisconnect.fire();
  await browser.panel.toggle(7);
  assert.equal(opened.length, 2);
  assert.equal(await adapter(CHROMIUM).browser.panel.toggle(7), false, "a Chromium without side panels");
});

// ─── The worker on Firefox ───────────────────────────────────

test("tools that need the DevTools protocol say so on Firefox, at once", async () => {
  const sw = await ready({ gecko: true });
  const calls = {
    handle_dialog: { action: "accept" },
    set_viewport: { width: 300, height: 300 },
    emulate: { colorScheme: "dark" },
    emulate_media: { media: "print" },
    set_geolocation: { latitude: 1, longitude: 2 },
    upload_file: { selector: "#f", files: ["/x"] },
    print_to_pdf: {},
    performance_start_trace: {},
    performance_stop_trace: {},
    network_rules: { action: "add", rules: [{ urlPattern: "*", do: "block" }] },
    har_start: {},
    take_snapshot: { mode: "ax" },
    hover: { selector: "#go", trusted: true },
    click_at_coordinates: { x: 1, y: 1, trusted: true },
    drag_and_drop: { sourceSelector: "#a", targetSelector: "#b", mode: "mouse" },
  };
  for (const [tool, params] of Object.entries(calls)) {
    const { result, ms } = await sw.tool(tool, params);
    assert.match(String(result.error), new RegExp(`^${tool}\\b.* is not possible in Firefox: \\S`), tool);
    assert.ok(ms < 2000, `${tool} took ${ms} ms`);
  }
});

// A Firefox (or, with gecko: false, a Chromium) worker with scripted sockets and helper.
function linkEnv({ gecko = true, helper, helperMs = 0 } = {}) {
  const sockets = [];
  const native = [];
  class Socket {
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
    close() {
      this.readyState = 3;
    }
    open() {
      this.readyState = 1;
      this.onopen?.();
    }
    refuse() {
      this.onerror?.({ type: "error" });
      this.readyState = 3;
      this.onclose?.({ code: 1006, reason: "", wasClean: false });
    }
  }
  const messages = [];
  const logged = [];
  const log = (...args) => logged.push(args.map(String).join(" "));
  const sw = loadSw({
    gecko,
    noSocket: true,
    WebSocket: Socket,
    local: { autodomInstanceId: "inst", mcpPort: 23456 },
    // The worker retries for ever; that must not keep the test process alive.
    globals: { setTimeout: (...args) => setTimeout(...args).unref(), console: { log, warn: log, error: log, info: log, debug: log } },
    setup(chrome) {
      chrome.runtime.onInstalled = event();
      chrome.permissions = { contains: async () => true };
      chrome.runtime.sendMessage = async (m) => void messages.push(plain(m));
      chrome.runtime.sendNativeMessage = (_host, msg, cb) => {
        native.push(plain(msg));
        setTimeout(() => {
          const reply = helper?.(msg);
          if (!reply) chrome.runtime.lastError = { message: "No such native application com.autodom.bridge" };
          cb(reply);
          chrome.runtime.lastError = undefined;
        }, helperMs);
      };
    },
  });
  const status = () => new Promise((resolve) => sw.chrome.runtime.onMessage.fire({ type: "GET_STATUS" }, {}, resolve));
  return { sw, sockets, native, messages, logged, status };
}

test("on Firefox the link asks the helper for the token and adds it to the address", async () => {
  const env = linkEnv({ helper: (m) => (m.cmd === "link-token" ? { ok: true, token: "secret-token" } : { ok: true }) });
  const socket = await until(() => env.sockets[0], "a socket");
  assert.equal(socket.url, "ws://127.0.0.1:23456/?token=secret-token");
  assert.deepEqual(env.native[0], { cmd: "link-token", port: 23456 });
  socket.open();
  const hello = await until(() => socket.sent.find((m) => m.type === "KEEPALIVE"), "a KEEPALIVE");
  assert.equal(hello.browser.name, "Firefox");
  assert.equal(env.native.some((m) => m.cmd === "browser"), false, "the helper is not asked for the name");
  const shown = JSON.stringify([await env.status(), env.messages, env.logged]);
  assert.equal(shown.includes("secret-token"), false, "the token is not shown or logged");
});

test("on Firefox several connect requests at once open one socket", async () => {
  const env = linkEnv({ helperMs: 50, helper: () => ({ ok: true, token: "t" }) });
  await until(() => env.native.length, "the token request");
  env.sw.run("connectWebSocket(23456); connectWebSocket(23456)");
  await until(() => env.sockets[0], "a socket");
  await tick(80);
  assert.equal(env.sockets.length, 1);
});

test("a port changed while the token is on its way gets that port's token", async () => {
  const env = linkEnv({ helperMs: 50, helper: (m) => ({ ok: true, token: `t${m.port}` }) });
  await until(() => env.native.length, "the token request");
  env.sw.run("connectWebSocket(23457)");
  const socket = await until(() => env.sockets[0], "a socket");
  assert.equal(socket.url, "ws://127.0.0.1:23457/?token=t23457");
});

test("with no bridge yet Firefox still tries, and asks the helper to start one", async () => {
  const env = linkEnv({ helper: (m) => (m.cmd === "link-token" ? { ok: false, error: "no bridge" } : { ok: true }) });
  const socket = await until(() => env.sockets[0], "a socket");
  assert.equal(socket.url, "ws://127.0.0.1:23456");
  socket.refuse();
  await until(() => env.native.some((m) => m.cmd === "ensure"), "the helper to be asked to start a bridge");
});

test("with no helper the status on Firefox names the command to run", async () => {
  const env = linkEnv({});
  const socket = await until(() => env.sockets[0], "a socket"); // an origin allowed by hand needs no token
  assert.equal(socket.url, "ws://127.0.0.1:23456");
  socket.refuse();
  const { link } = await env.status();
  assert.deepEqual(plain(link), { word: "Set up AutoDOM", detail: NO_HELPER, button: null });
  const lines = env.messages.filter((m) => m.type === "STATUS_UPDATE" && m.log).map((m) => m.log);
  assert.deepEqual([...new Set(lines)], [NO_HELPER], "no generic connection error either");
});

test("Chromium links as before: no token request, and at once", async () => {
  const env = linkEnv({ gecko: false, helper: () => ({ ok: true }) });
  const socket = await until(() => env.sockets[0], "a socket");
  assert.equal(socket.url, "ws://127.0.0.1:23456");
  assert.equal(env.native.some((m) => m.cmd === "link-token"), false);
  socket.close();
  env.sockets.length = 0;
  env.sw.run("ws = null; connectWebSocket(23456)");
  assert.equal(env.sockets.length, 1, "in the same turn");
});

test("Firefox stays awake while the bridge is in use, and may sleep after a long idle", async () => {
  const env = linkEnv({ helper: () => ({ ok: true, token: "t" }) });
  const asked = [];
  env.sw.ctx.AutoDOMBrowser.keepAwake = (on) => asked.push(on);
  await env.sw.run(`_syncOffscreenKeepalive("test")`);
  env.sw.run("_lastBridgeActivityAt = Date.now() - OFFSCREEN_IDLE_CLOSE_MS - 1");
  await env.sw.run(`_syncOffscreenKeepalive("test")`);
  assert.deepEqual(asked, [true, false]);
});

// ─── navigate and a new tab's own blank load ─────────────────

// The events of tabs.update on a tab Firefox has just made, as traced in Firefox
// 162: its own about:blank load is reported after the call, then the page's.
for (const gecko of [true, false]) {
  test(`navigate waits for the page, not the new tab's blank load (${gecko ? "Firefox" : "Chromium"})`, async () => {
    const blank = { url: "about:blank", title: "" };
    const sw = await ready({ gecko, tab: blank, setup: (chrome) => (chrome.webNavigation = { onBeforeNavigate: event() }) });
    const { onUpdated } = sw.chrome.tabs;
    const { onBeforeNavigate } = sw.chrome.webNavigation;
    const url = "https://crm.test/next";
    const fire = (status, at) => onUpdated.fire(1, { status }, { id: 1, status, url: at, title: at });
    sw.chrome.tabs.update = async () => {
      setTimeout(async () => {
        onBeforeNavigate.fire({ tabId: 1, frameId: 0, url: "about:blank" });
        fire("loading", "about:blank");
        fire("complete", "about:blank");
        await tick(20);
        onBeforeNavigate.fire({ tabId: 1, frameId: 0, url });
        fire("loading", "about:blank");
        fire("loading", url);
        fire("complete", url);
      }, 0);
      return { id: 1, ...blank };
    };
    const { result } = await sw.tool("navigate", { url });
    assert.equal(result.url, url);
    assert.equal(result.loaded, true);
    assert.equal(onBeforeNavigate.listeners.length, 0, "no listener is left behind");
  });

  test(`navigate to something that opens no page still returns (${gecko ? "Firefox" : "Chromium"})`, async () => {
    const sw = await ready({ gecko, tab: { url: "about:blank" }, setup: (chrome) => (chrome.webNavigation = { onBeforeNavigate: event() }) });
    const url = "https://crm.test/file.zip";
    sw.chrome.tabs.update = async () => {
      setTimeout(() => {
        sw.chrome.webNavigation.onBeforeNavigate.fire({ tabId: 1, frameId: 0, url });
        for (const status of ["loading", "complete"]) sw.chrome.tabs.onUpdated.fire(1, { status }, { id: 1, status, url: "about:blank" });
      }, 0);
      return { id: 1, url: "about:blank" };
    };
    const { result, ms } = await sw.tool("navigate", { url });
    assert.equal(result.loaded, true);
    assert.ok(ms < 2000, `${ms} ms`);
  });
}
