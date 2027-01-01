// What differs between Chromium and Firefox sits behind AutoDOMBrowser
// (background/browser-adapter.js, replaced by firefox/adapter.js in the Firefox
// build). These load both, and the real service worker on top of each.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { loadSw, ready, event, plain, panelSender } from "./helpers/sw-harness.mjs";

const EXT = join(dirname(fileURLToPath(import.meta.url)), "..", "extension");
const NO_HELPER = "Run `autodom setup`.";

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
    setTimeout,
    clearTimeout,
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
  assert.deepEqual(plain(browser.can), { trustedInput: true, axTree: true, cspEval: true, tabSound: true, localFiles: true, showToCapture: true, scaledCapture: false, watchQuietly: false, sizeInCssPx: false, sizeOutlivesDebugger: false });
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
    if (f !== "browser-adapter.js") assert.doesNotMatch(src, /chrome\??\.debugger|\bengine\s*[!=]==?/, f);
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
  assert.deepEqual(plain(browser.can), { trustedInput: false, axTree: false, cspEval: false, tabSound: false, localFiles: false, showToCapture: false, scaledCapture: true, watchQuietly: true, sizeInCssPx: true, sizeOutlivesDebugger: true });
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

test("the prompt shortcut opens the panel once, with the cursor in the prompt", async () => {
  for (const files of [CHROMIUM, GECKO]) {
    const onConnect = event();
    let opened = 0;
    const open = async () => void opened++;
    const { browser } = adapter(files, { runtime: { onConnect }, sidePanel: { open }, sidebarAction: { open } });
    assert.equal(browser.panel.isOpen(), false);
    const done = browser.panel.openPrompt(7);
    assert.equal(opened, 1, "before any await: Firefox opens it only in the key press itself");
    await done;
    const sent = [];
    const port = { name: "autodom-sidepanel", onMessage: event(), onDisconnect: event(), postMessage: (m) => sent.push(plain(m)) };
    onConnect.fire(port);
    port.onMessage.fire({ type: "AUTODOM_SIDEPANEL_HELLO", windowId: 7 });
    assert.deepEqual(sent, [{ type: "AUTODOM_SIDEPANEL_FOCUS" }]);
    assert.equal(browser.panel.isOpen(), true);
    await browser.panel.openPrompt(7);
    assert.equal(sent.length, 2);
    assert.equal(opened, 1, "one that is open only gets the cursor");
    port.onDisconnect.fire();
    assert.equal(browser.panel.isOpen(), false);
  }
});

test("a prompt shortcut that was refused is forgotten: the next open does not grab the cursor", async () => {
  for (const files of [CHROMIUM, GECKO]) {
    const onConnect = event();
    const open = async () => {
      throw new Error("may only be called from a user input handler");
    };
    const { browser } = adapter(files, { runtime: { onConnect }, sidePanel: { open }, sidebarAction: { open } });
    await assert.rejects(browser.panel.openPrompt(7), /user input handler/);
    const sent = [];
    const port = { name: "autodom-sidepanel", onMessage: event(), onDisconnect: event(), postMessage: (m) => sent.push(plain(m)) };
    onConnect.fire(port);
    port.onMessage.fire({ type: "AUTODOM_SIDEPANEL_HELLO", windowId: 7 });
    assert.deepEqual(sent, []);
  }
});

// ─── The worker on Firefox ───────────────────────────────────

// The worker with its toolbar button, shortcuts and notifications in hand.
async function withPanel(page, sidebar = {}) {
  const calls = [];
  const notes = [];
  const events = { clicked: event(), command: event(), note: event() };
  const call = (name) => (...args) => {
    calls.push([name, ...plain(args)]);
    return sidebar[name] ? sidebar[name]() : Promise.resolve();
  };
  const sw = loadSw({
    ...page,
    setup(chrome) {
      chrome.action = { setBadgeText() {}, setBadgeBackgroundColor() {}, onClicked: events.clicked };
      chrome.commands = { onCommand: events.command };
      chrome.notifications = { create: (id, note) => notes.push({ id, ...plain(note) }), clear() {}, onClicked: events.note };
      chrome.windows = { ...chrome.windows, getLastFocused: (cb) => cb({ id: 1 }), update: async (id, to) => void calls.push(["focus", id, plain(to)]), onCreated: event(), onRemoved: event(), onFocusChanged: event() };
      if (page.gecko) chrome.sidebarAction = { toggle: call("toggle"), open: call("open") };
      else chrome.sidePanel = { open: call("open"), setPanelBehavior: async (to) => void calls.push(["behavior", plain(to)]) };
    },
  });
  await tick(20);
  return { sw, calls, notes, ...events };
}

test("on Firefox the toolbar button and both shortcuts open the sidebar before anything is awaited", async () => {
  const { calls, clicked, command } = await withPanel({ gecko: true });
  assert.deepEqual(calls, []);
  clicked.fire({ id: 1, windowId: 1 });
  assert.deepEqual(calls.splice(0), [["toggle"]], "the toolbar button");
  command.fire("toggle-chat-panel", { id: 1, windowId: 1 });
  assert.deepEqual(calls.splice(0), [["toggle"]], "Alt+Shift+K");
  command.fire("toggle-inline-ai", { id: 1, windowId: 1 });
  assert.deepEqual(calls.splice(0), [["open"]], "Alt+Shift+L");
  // A window without a tab of its own to name still has a sidebar.
  command.fire("toggle-chat-panel", undefined);
  assert.deepEqual(calls.splice(0), [["toggle"]]);
});

test("in a window that can have no sidebar the user is told where the shortcut works", async () => {
  const { sw, calls, notes, command } = await withPanel({ gecko: true });
  sw.chrome.windows.get = async (id) => ({ id, type: id === 5 ? "popup" : "normal" });
  sw.chrome.windows.getLastFocused = async () => ({ id: 5, type: "popup" });
  sw.chrome.windows.getAll = async () => [{ id: 5, type: "popup" }, { id: 1, type: "normal" }];
  for (const name of ["toggle-chat-panel", "toggle-inline-ai"]) {
    command.fire(name, { id: 9, windowId: 5 });
    await tick(20);
    const [note] = notes.splice(0);
    assert.match(note?.message ?? "", /This window has no sidebar\. .*press the shortcut again.*browser window/);
    assert.deepEqual(calls.splice(0).filter(([what]) => what === "focus"), [["focus", 1, { focused: true }]]);
  }
  command.fire("toggle-chat-panel", { id: 1, windowId: 1 });
  await tick(20);
  assert.deepEqual([notes, calls], [[], [["toggle"]]]);
});

test("on Chromium the toolbar button stays the browser's, and the shortcuts ask for the window first", async () => {
  const { calls, clicked, command } = await withPanel({});
  assert.deepEqual(calls.splice(0), [["behavior", { openPanelOnActionClick: true }]]);
  assert.equal(clicked.listeners.length, 0);
  command.fire("toggle-chat-panel", { id: 9, windowId: 9 });
  assert.deepEqual(calls, []);
  await tick(5);
  assert.deepEqual(calls, [["open", { windowId: 1 }]], "the window it asked for");
});

test("a sidebar that did not open is said, never swallowed", async () => {
  const refuse = () => Promise.reject(new Error("sidebarAction.toggle may only be called from a user input handler"));
  const { clicked, command, notes } = await withPanel({ gecko: true }, { toggle: refuse, open: refuse });
  for (const press of [() => clicked.fire({ windowId: 1 }), () => command.fire("toggle-chat-panel", { windowId: 1 }), () => command.fire("toggle-inline-ai", { windowId: 1 })]) {
    press();
    await tick(5);
    const [note] = notes.splice(0);
    assert.match(note?.message ?? "", /user input handler/);
    assert.match(note.message, /View menu/);
  }
});

test("a click on the approval notification that cannot open the panel says what does", async () => {
  for (const gecko of [true, false]) {
    const refuse = () => Promise.reject(new Error("needs a user gesture"));
    const { sw, note, notes, calls } = await withPanel({ gecko }, { open: refuse });
    sw.ctx.__msg = { type: "APPROVAL_REQUEST", clientId: "c1", confirmId: 1, tool: "navigate", domain: "a.test", expiresAt: Date.now() + 60000 };
    await sw.run("_WS_CONN_MESSAGE_HANDLERS[__msg.type](__msg)");
    await tick(20);
    assert.match(notes.splice(0)[0].message, /Click the AutoDOM icon in the toolbar to answer/);
    note.fire("autodom.approval");
    await tick(20);
    assert.equal(notes.length, 1);
    assert.equal(notes[0].id, "autodom.approval");
    assert.match(notes[0].message, /did not open.*Click the AutoDOM icon in the toolbar/);
    assert.deepEqual(calls.filter(([name]) => name === "focus"), [["focus", 1, { focused: true }]], "the window with that icon comes forward");
    note.fire("something else");
    await tick(5);
    assert.equal(notes.length, 1);
    // The window used last may be a popup, which has no toolbar.
    calls.length = 0;
    sw.chrome.windows.getLastFocused = (_what, cb) => (typeof _what === "function" ? _what({ id: 5, type: "popup" }) : cb ? cb({ id: 5, type: "popup" }) : Promise.resolve({ id: 5, type: "popup" }));
    sw.chrome.windows.getAll = async () => [{ id: 5, type: "popup" }, { id: 1, type: "normal" }];
    note.fire("autodom.approval");
    await tick(20);
    assert.deepEqual(calls.filter(([name]) => name === "focus"), [["focus", 1, { focused: true }]]);
  }
});

test("tools that need the DevTools protocol say so on Firefox, at once", async () => {
  const sw = await ready({ gecko: true });
  const calls = {
    emulate: { colorScheme: "dark" },
    emulate_media: { media: "print" },
    print_to_pdf: {},
    performance_start_trace: {},
    performance_stop_trace: {},
    network_rules: { action: "add", rules: [{ urlPattern: "*", resourceType: "Fetch", do: "block" }] },
    wait_for_request: { resourceType: "Fetch" },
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
  // Not "use trusted:true", which the next call would refuse.
  assert.equal(
    (await sw.tool("hover", { x: 1, y: 1 })).result.error,
    "hover x/y is not possible in Firefox: add-ons cannot create trusted input. Pass a selector or ref.",
  );
});

// A Firefox (or, with gecko: false, a Chromium) worker with scripted sockets and helper.
// delay(ms) may shorten the worker's own timers.
function linkEnv({ chromeSetup, gecko = true, helper, helperMs = 0, delay = (ms) => ms } = {}) {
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
    close(code = 1005) {
      this.readyState = 2;
      setTimeout(() => this.end(code), 0);
    }
    open() {
      this.readyState = 1;
      this.onopen?.();
    }
    receive(message) {
      return this.onmessage?.({ data: JSON.stringify(message) });
    }
    end(code) {
      this.readyState = 3;
      this.onclose?.({ code, reason: "", wasClean: true });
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
    globals: { setTimeout: (fn, ms, ...args) => setTimeout(fn, delay(ms), ...args).unref(), console: { log, warn: log, error: log, info: log, debug: log } },
    setup(chrome) {
      chrome.runtime.onInstalled = event();
      chrome.permissions = { contains: async () => true };
      chromeSetup?.(chrome);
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
  const status = () => new Promise((resolve) => sw.chrome.runtime.onMessage.fire({ type: "GET_STATUS" }, panelSender(sw.chrome), resolve));
  return { sw, sockets, native, messages, logged, status };
}

const CHALLENGE = "c".repeat(64);
const PROOF = "d".repeat(64);
const EXPECT = "f".repeat(64);
const FX_ORIGIN = "moz-extension://22222222-2222-4222-8222-222222222222";
const proves = (m) => (m.cmd === "link-token" ? { ok: true, proof: PROOF, expect: EXPECT } : { ok: true });
const asked = (env, cmd) => env.native.filter((m) => m.cmd === cmd);
const firstSocket = (env) => until(() => env.sockets[0], "a socket");
const logLines = (env) => env.messages.filter((m) => m.type === "STATUS_UPDATE" && m.log).map((m) => m.log);

test("on Firefox the link answers the bridge's challenge, and counts only once the bridge has answered ours", async () => {
  const env = linkEnv({ helper: proves });
  const socket = await firstSocket(env);
  assert.equal(socket.url, "ws://127.0.0.1:23456", "nothing secret in the address");
  assert.equal(asked(env, "link-token").length, 0, "the helper is not started before the challenge");
  socket.open();
  await tick(30);
  assert.equal(await env.sw.run("_requestBridgeStatus(50)"), null);
  assert.deepEqual(socket.sent, [], "the bridge closes on anything but the proof");
  assert.equal((await env.status()).connected, false);

  socket.receive({ type: "LINK_CHALLENGE", challenge: CHALLENGE });
  await until(() => socket.sent.length, "the proof");
  const [{ mine, ...question }] = asked(env, "link-token");
  assert.deepEqual(question, { cmd: "link-token", port: 23456, origin: FX_ORIGIN, challenge: CHALLENGE });
  assert.match(mine, /^[0-9a-f]{64}$/);
  assert.deepEqual(plain(socket.sent), [{ type: "LINK_PROOF", proof: PROOF, challenge: mine }]);
  await tick(30);
  assert.equal(socket.sent.length, 1);
  assert.equal((await env.status()).connected, false);

  socket.receive({ type: "LINK_OK", proof: EXPECT });
  const hello = await until(() => socket.sent.find((m) => m.type === "KEEPALIVE"), "a KEEPALIVE");
  assert.equal(hello.browser.name, "Firefox");
  assert.equal((await env.status()).connected, true);
  assert.equal(asked(env, "browser").length, 0, "the helper is not asked for the name");
  socket.receive({ type: "PING" });
  await until(() => socket.sent.some((m) => m.type === "PONG"), "an answer to a normal message");
  const shown = JSON.stringify([await env.status(), env.messages, env.logged]);
  for (const secret of [CHALLENGE, PROOF, EXPECT, mine]) assert.equal(shown.includes(secret), false, "not shown or logged");
});

test("Firefox says with the link how it got the add-on and whether it may use websites, and again when that changes", async () => {
  const changed = { onAdded: event(), onRemoved: event() };
  let access = true;
  for (const [installType, install] of [["development", "temporary"], ["normal", "installed"], ["admin", "installed"], [null, undefined]]) {
    access = true;
    const env = linkEnv({
      helper: proves,
      chromeSetup: (chrome) => {
        chrome.permissions = { contains: async () => access, ...changed };
        chrome.management = { getSelf: async () => (installType ? { installType } : {}) };
      },
    });
    const socket = await firstSocket(env);
    socket.open();
    socket.receive({ type: "LINK_CHALLENGE", challenge: CHALLENGE });
    await until(() => socket.sent.length, "the proof");
    socket.receive({ type: "LINK_OK", proof: EXPECT });
    const hello = await until(() => socket.sent.find((m) => m.type === "KEEPALIVE"), "a KEEPALIVE");
    assert.equal(hello.browser.install, install);
    assert.equal(hello.browser.siteAccess, true);
    assert.equal(hello.browser.version, "8.0.1");
    access = false;
    changed.onRemoved.fire({ origins: ["<all_urls>"] });
    await until(() => socket.sent.some((m) => m.type === "KEEPALIVE" && m.browser.siteAccess === false), "the change");
  }
});

test("Chromium reports neither: its first frame is what it was", async () => {
  const { browser } = adapter(CHROMIUM);
  assert.equal(browser.aboutAddon, undefined);
});

test("on Firefox several connect requests during the sign-in open one socket", async () => {
  const env = linkEnv({ helperMs: 50, helper: proves });
  const socket = await firstSocket(env);
  env.sw.run("connectWebSocket(23456)");
  socket.open();
  env.sw.run("connectWebSocket(23456); _bridgeWatchdogTick()");
  socket.receive({ type: "LINK_CHALLENGE", challenge: CHALLENGE });
  env.sw.run("connectWebSocket(23456)");
  await until(() => socket.sent.length, "the proof");
  assert.equal(env.sockets.length, 1);
});

test("a port changed during the sign-in drops the old socket, and no proof goes to it", async () => {
  const env = linkEnv({ helperMs: 50, helper: proves });
  const socket = await firstSocket(env);
  socket.open();
  socket.receive({ type: "LINK_CHALLENGE", challenge: CHALLENGE });
  env.sw.chrome.runtime.onMessage.fire({ type: "START_MCP", port: 23457 }, panelSender(env.sw.chrome), () => {});
  const second = await until(() => env.sockets[1], "a socket on the new port");
  assert.equal(second.url, "ws://127.0.0.1:23457");
  await tick(80);
  assert.ok(socket.readyState > 1);
  assert.deepEqual(socket.sent, []);
  assert.equal(env.sockets.length, 2);
});

// The user asked for one port, the add-on fell back to the last one that worked.
for (const [name, disturb] of [["the watchdog", "_bridgeWatchdogTick()"], ["another connect request", "connectWebSocket(23456)"]]) {
  test(`a sign-in on the fallback port links as that port, whatever ${name} asks for`, async () => {
    const env = linkEnv({ helperMs: 30, helper: proves, delay: (ms) => Math.min(ms, 1000) });
    const socket = await firstSocket(env);
    socket.onclose = null;
    env.sw.run("stopAutoConnect(); _dropSocket(); _requestedPort = 23456; wsPort = 23999");
    env.sw.run("connectWebSocket(23999)");
    const fallback = env.sockets[1];
    assert.equal(fallback.url, "ws://127.0.0.1:23999");
    fallback.open();
    fallback.receive({ type: "LINK_CHALLENGE", challenge: CHALLENGE });
    env.sw.run(disturb);
    assert.equal(env.sw.run("wsPort"), 23999, "also while the sign-in runs");
    await until(() => fallback.sent.length, "the proof");
    fallback.receive({ type: "LINK_OK", proof: EXPECT });
    assert.equal(env.sw.run("getCurrentPort()"), 23999);
    assert.equal(env.sw.run("lastConnectedPort"), 23999, "remembered as the port that works");
    assert.equal(env.sockets.length, 2);
  });
}

test("while the bridge is down Firefox asks the helper to start one, not for a proof on each retry", async () => {
  const env = linkEnv({ helper: proves, delay: (ms) => Math.min(ms, 20) });
  for (let i = 0; i < 4; i++) (await until(() => env.sockets[i], `try ${i}`)).refuse();
  await tick(30);
  assert.deepEqual(env.native, [{ cmd: "ensure", port: 23456 }]);
});

test("with no helper the status on Firefox names the command to run", async () => {
  for (const bridgeUp of [false, true]) {
    const env = linkEnv({});
    const socket = await firstSocket(env);
    if (bridgeUp) {
      socket.open();
      socket.receive({ type: "LINK_CHALLENGE", challenge: CHALLENGE });
    } else socket.refuse();
    await until(() => env.native.length, "the helper request");
    await tick(20);
    const { link } = await env.status();
    assert.deepEqual(plain(link), { word: "Set up AutoDOM", detail: NO_HELPER, button: null });
    assert.deepEqual([...new Set(logLines(env))], [NO_HELPER], "no generic connection error either");
    const pushed = env.messages.filter((m) => m.type === "STATUS_UPDATE").at(-1);
    assert.equal(pushed.link.detail, NO_HELPER, "an open popup is told");
  }
});

test("a server the helper does not know: named after a few tries, until the link is up", async () => {
  let found = false;
  const env = linkEnv({ delay: (ms) => Math.min(ms, 50), helper: (m) => (found || m.cmd !== "link-token" ? proves(m) : { ok: false, error: "No AutoDOM server of this user on port 23456" }) });
  for (let i = 0; i < 3; i++) {
    const socket = await until(() => env.sockets[i], `try ${i}`);
    socket.open();
    socket.receive({ type: "LINK_CHALLENGE", challenge: CHALLENGE });
    await until(() => socket.readyState > 2, "the socket to be closed");
    assert.deepEqual(socket.sent, []);
  }
  const { link } = await env.status();
  assert.equal(link.word, "Problem");
  assert.match(link.detail, /port 23456 is not your AutoDOM server, or it runs in another system \(WSL, a container\)/);
  found = true;
  const last = await until(() => env.sockets[3], "a retry");
  last.open();
  last.receive({ type: "LINK_CHALLENGE", challenge: CHALLENGE });
  await until(() => last.sent.length, "the proof");
  last.receive({ type: "LINK_OK", proof: EXPECT });
  assert.equal((await env.status()).link.word, "Ready");
});

test("a helper that does not answer in time: no link, and a late proof is not sent", async () => {
  const env = linkEnv({ helper: proves, helperMs: 200, delay: (ms) => (ms === 10000 ? 40 : ms) });
  const socket = await firstSocket(env);
  socket.open();
  socket.receive({ type: "LINK_CHALLENGE", challenge: CHALLENGE });
  await until(() => socket.readyState > 1, "the socket to be closed");
  await tick(220);
  assert.deepEqual(socket.sent, []);
  assert.equal((await env.status()).connected, false);
});

test("a refused proof counts as one, and no longer once nothing listens there", async () => {
  const env = linkEnv({ helper: proves, delay: (ms) => Math.min(ms, 50) });
  for (let i = 0; i < 3; i++) {
    const socket = await until(() => env.sockets[i], `try ${i}`);
    socket.open();
    socket.receive({ type: "LINK_CHALLENGE", challenge: String(i).repeat(64) });
    await until(() => socket.sent.length, "the proof");
    assert.equal(asked(env, "link-token")[i].challenge, String(i).repeat(64), "each try answers its own challenge");
    socket.end(1008);
  }
  // It may well be the user's own: one with a newer token, or in another system.
  const { detail } = (await env.status()).link;
  assert.match(detail, /port 23456 did not accept this browser's proof.*newer token.*another system \(WSL, a container\)/);
  assert.doesNotMatch(detail, /not your AutoDOM server/);
  (await until(() => env.sockets[3], "another retry")).refuse();
  assert.doesNotMatch((await env.status()).link.detail, /did not accept/);
});

test("Chromium proves itself the same way", async () => {
  const env = linkEnv({ gecko: false, helper: proves });
  const socket = await firstSocket(env);
  socket.open();
  await tick(30);
  assert.deepEqual(socket.sent, []);
  socket.receive({ type: "LINK_CHALLENGE", challenge: CHALLENGE });
  await until(() => socket.sent.length, "the proof");
  assert.equal((await env.status()).connected, false);
  socket.receive({ type: "LINK_OK", proof: EXPECT });
  assert.equal((await env.status()).connected, true);
});

test("the Bridge check asks for a restart of the browser only where one is needed", async () => {
  for (const [gecko, next] of [[true, "."], [false, ", then restart the browser."]]) {
    const env = linkEnv({ gecko });
    (await firstSocket(env)).refuse();
    const check = await new Promise((resolve) => env.sw.chrome.runtime.onMessage.fire({ type: "AUTODOM_BRIDGE_CHECK" }, panelSender(env.sw.chrome), resolve));
    const { detail } = check.rows.find((r) => r.id === "helper");
    assert.ok(detail.endsWith(`Run autodom setup once${next}`), detail);
    assert.equal(check.helperHint, gecko ? "Run once:" : "Run once, then restart the browser:");
  }
});

// A server from before Firefox support answers this add-on's origin with 401: nothing can
// be asked of it, and the socket tells no more than "no connection".
test("on Firefox a server older than the add-on is named, until it is gone or links", async () => {
  let server = { version: "8.6.2", linksFirefox: false };
  const env = linkEnv({ helper: (m) => (m.cmd === "ensure" ? { ok: true, started: null, ...(server && { server }) } : proves(m)), delay: (ms) => Math.min(ms, 20) });
  const detail = async () => (await env.status()).link.detail;
  const askAgain = async (i) => {
    env.sw.run("_lastEnsureByPort.clear()");
    (await until(() => env.sockets[i], `try ${i}`)).refuse();
    await tick(10);
  };
  await askAgain(0);
  assert.equal(await detail(), "The AutoDOM server on port 23456 (8.6.2) is older than this add-on. Run `autodom setup`.");
  assert.equal((await env.status()).link.word, "Problem");
  (await until(() => env.sockets[1], "a retry")).refuse();
  assert.match(await detail(), /older than this add-on/, "still there on the next try");
  server = null; // gone, or another program
  await askAgain(2);
  assert.doesNotMatch(await detail(), /older/);
  server = { version: "8.7.0", linksFirefox: true }; // refused for another reason
  await askAgain(3);
  assert.doesNotMatch(await detail(), /older/);
  server = { version: "8.6.2", linksFirefox: false };
  await askAgain(4);
  assert.match(await detail(), /older/);
  const socket = await until(() => env.sockets[5], "a retry");
  socket.open();
  socket.receive({ type: "LINK_CHALLENGE", challenge: CHALLENGE });
  await until(() => socket.sent.length, "the proof");
  socket.receive({ type: "LINK_OK", proof: EXPECT });
  assert.equal((await env.status()).link.word, "Ready");
});

test("Firefox stays awake while the bridge is in use, and may sleep after a long idle", async () => {
  const env = linkEnv({ helper: proves });
  const awake = [];
  env.sw.ctx.AutoDOMBrowser.keepAwake = (on) => awake.push(on);
  await env.sw.run(`_syncOffscreenKeepalive("test")`);
  env.sw.run("_lastBridgeActivityAt = Date.now() - OFFSCREEN_IDLE_CLOSE_MS - 1");
  await env.sw.run(`_syncOffscreenKeepalive("test")`);
  assert.deepEqual(awake, [true, false]);
});

// ─── navigate and a new tab's own blank load ─────────────────

// The events of tabs.update on a tab Firefox has just made, as traced in Firefox
// 162: its own about:blank load is reported after the call, then the page's.
for (const gecko of [true, false]) {
  test(`navigate waits for the page, not the new tab's blank load (${gecko ? "Firefox" : "Chromium"})`, async () => {
    const blank = { url: "about:blank", title: "" };
    const sw = await ready({ gecko, tab: blank, setup: (chrome) => (chrome.webNavigation = { onBeforeNavigate: event(), onCommitted: event(), onDOMContentLoaded: event(), onCompleted: event() }) });
    const { onUpdated } = sw.chrome.tabs;
    const { onBeforeNavigate } = sw.chrome.webNavigation;
    const before = onBeforeNavigate.listeners.length;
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
    assert.equal(onBeforeNavigate.listeners.length, before, "no listener is left behind");
  });
}

// Firefox reports such a load on the tab. Chrome does not, so there navigate waits for its timeout.
test("on Firefox navigate to something that opens no page still returns", async () => {
  const sw = await ready({ gecko: true, tab: { url: "about:blank" }, setup: (chrome) => (chrome.webNavigation = { onBeforeNavigate: event(), onCommitted: event(), onDOMContentLoaded: event(), onCompleted: event() }) });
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

test("on Chromium a page that asks before it is left ends the wait for its close, at once or after a time limit", async () => {
  const onEvent = event();
  const { browser, ctx } = adapter(CHROMIUM, { debugger: { onEvent } });
  const asks = (tabId, type = "beforeunload") => onEvent.fire({ tabId }, "Page.javascriptDialogOpening", { type, message: "" });
  const never = () => new Promise(() => {});
  const close = browser.leavePage("close_tab", 5, never);
  asks(6);
  asks(5, "alert");
  asks(5);
  assert.match((await close).error, /asks before it is left.*handle_dialog/);
  assert.equal(await browser.leavePage("close_tab", 5, async () => {}), undefined);
  await assert.rejects(browser.leavePage("close_tab", 5, async () => Promise.reject(new Error("no tab"))), /no tab/);
  // A question on the way to another page is the agent's to answer, as any dialog.
  for (const what of ["navigate", "run_undo"]) assert.equal(await browser.leavePage(what, 5, async () => (asks(5), "went")), "went", what);
  let limit;
  ctx.setTimeout = (fn, ms) => (limit = { fn, ms });
  const silent = browser.leavePage("finish_session", 5, never);
  assert.ok(limit.ms <= 3000);
  limit.fn();
  assert.match((await silent).error, /did not close/);
  assert.equal(onEvent.listeners?.length ?? 0, 0, "no listener left behind");
});
