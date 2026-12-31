// The tab keeps its real size: pictures through the real service worker, and
// who may touch a tab's size at all. See extension/background/tab-size.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ready, loadSw, plain, jpeg } from "./helpers/sw-harness.mjs";

const EXTENSION = resolve(dirname(fileURLToPath(import.meta.url)), "../extension");
// extension/firefox/ is no caller: it answers these commands in place of chrome.debugger.
const others = readdirSync(EXTENSION, { recursive: true })
  .filter((f) => f.endsWith(".js") && !f.endsWith("tab-size.js") && !/^firefox[\\/]/.test(f))
  .map((f) => [f, readFileSync(join(EXTENSION, f), "utf8")]);
const naming = (pattern) => others.filter(([, source]) => pattern.test(source)).map(([file]) => file);

test("only tab-size.js captures over CDP", () => {
  assert.deepEqual(naming(/"Page\.captureScreenshot"/), []);
});
test("only tab-size.js sets or clears device metrics", () => {
  assert.deepEqual(naming(/"Emulation\.(set|clear)DeviceMetricsOverride"/), []);
});

// A page at 150% zoom on a density-2 screen: 970x504 CSS px, 2912x1514 pixels.
const VIEW = { width: 970, height: 504, dpr: 3, scrollX: 0, scrollY: 0 };
const zoomed = (state, over = {}) =>
  ready({
    tab: { active: false },
    cdp: { "Page.captureScreenshot": () => ({ data: jpeg(2912, 1514) }) },
    // take_screenshot's page function, which hides AutoDOM's own UI and measures.
    scripts: { func: () => ({ changed: 0, doc: null, clip: null, viewport: VIEW, ...state }) },
    ...over,
  });
const captures = (sw) => sw.cdp.filter((c) => c.method === "Page.captureScreenshot").map((c) => plain(c.params));

test("a background tab's screenshot is taken plain and sized to the page's own pixels", async () => {
  const sw = await zoomed({});
  const { result } = await sw.tool("take_screenshot", {});
  assert.deepEqual([result.width, result.height, result.scale], [970, 504, 1], JSON.stringify(result.error));
  assert.deepEqual(captures(sw), [{ format: "jpeg", quality: 80, fromSurface: true }]);
});

test("an element is cut out of the plain picture, and its middle maps back to the element", async () => {
  // element {x:100,y:50,width:200,height:40} with the 8 px of context around it
  const sw = await zoomed({ clip: { x: 92, y: 42, width: 216, height: 56 } });
  const { result } = await sw.tool("take_screenshot", { selector: "#save" });
  assert.equal(result.error, undefined);
  assert.equal(captures(sw)[0].clip, undefined);
  // 92, 42, 216 and 56 CSS px times 2912/970
  assert.deepEqual(plain(sw.images), [{ crop: [276, 126, 648, 168], width: 216, height: 56, quality: 0.8 }]);
  const end = plain(sw.run(`_dragEndpoint({ sourceX: 108, sourceY: 28, from: "screenshot" }, "source", 1)`));
  assert.deepEqual(end.doc, { x: 200, y: 70 });
});

test("only a full-page screenshot is clipped, and the size is restored after it", async () => {
  const sw = await zoomed({ doc: { width: 970, height: 1940 } });
  const { result } = await sw.tool("take_screenshot", { fullPage: true });
  assert.equal(result.error, undefined);
  const [shot] = captures(sw);
  assert.equal(shot.captureBeyondViewport, true);
  assert.deepEqual([shot.clip.x, shot.clip.y, shot.clip.width, shot.clip.height], [0, 0, 970, 1940]);
  assert.ok(Math.abs(shot.clip.scale - 1 / 3) < 0.001, `one image pixel per CSS pixel (${shot.clip.scale})`);
  assert.equal(sw.cdp.at(-1).method, "Emulation.clearDeviceMetricsOverride");
});

const SET = "Emulation.setDeviceMetricsOverride";
const CLEAR = "Emulation.clearDeviceMetricsOverride";
const metrics = (sw) => sw.cdp.filter((c) => c.method === SET || c.method === CLEAR).map((c) => (c.method === SET ? plain(c.params) : "clear"));
// Tab 1 is the user's own, adopted by "codex", at an explicit 800x600.
async function sized(page = {}) {
  const sw = await ready(page);
  sw.windows = [];
  sw.chrome.windows.update = async (id, change) => void sw.windows.push(change);
  sw.chrome.debugger.detach = async () => void sw.order.push("detach");
  const { result } = await sw.tool("set_viewport", { width: 800, height: 600 });
  assert.equal(result.success, true, JSON.stringify(result));
  return sw;
}
const S800 = { width: 800, height: 600, deviceScaleFactor: 0, mobile: false };

for (const [name, end] of [
  ["finish_session", (sw) => sw.tool("finish_session", {})],
  ["unpin_tab", (sw) => sw.tool("unpin_tab", {})],
  ["close_tab", (sw) => sw.tool("close_tab", { tabId: 1 })],
  ["the idle sweep", (sw) => sw.run("AutoDOMTabGroup.sweepIdle(Date.now() + 1e9)")],
  ["CLIENT_GONE", (sw) => sw.run('_onWsConn_CLIENT_GONE({ clientId: "codex" })')],
  ["a lost bridge", (sw) => sw.run('AutoDOMTabGroup.releaseAll("bridge_disconnected")')],
]) {
  test(`${name} gives an adopted tab back at its real size, then lets go of the debugger`, async () => {
    const sw = await sized();
    await end(sw);
    assert.deepEqual(metrics(sw), [S800, "clear"]);
    assert.ok(sw.order.lastIndexOf("detach") > sw.order.indexOf(`cdp:${CLEAR}`), sw.order.join(","));
    assert.equal(sw.run("_debuggerHolds.has(1)"), false);
  });
}

test("with isolation off, set_viewport sizes the page, not the window, and ends with the session", async () => {
  const sw = await sized({ local: { isolationEnabled: false } });
  assert.deepEqual(sw.windows, []);
  await sw.tool("finish_session", {});
  assert.deepEqual(metrics(sw), [S800, "clear"]);
});

test("another session's end leaves this session's size alone", async () => {
  const sw = await sized();
  await sw.run('_onWsConn_CLIENT_GONE({ clientId: "cursor" })');
  assert.deepEqual(metrics(sw), [S800]);
});

test("a one-shot debugger tool on a sized tab does not drop the size", async () => {
  const sw = await sized();
  await sw.tool("print_to_pdf", {});
  await sw.run("detachDebuggerSafe(1, { force: true })");
  assert.equal(sw.order.includes("detach"), false);
  assert.deepEqual(metrics(sw), [S800]);
});

test("a detach during a full-page capture that hangs restores the tab first", async () => {
  const sw = await ready({ cdp: { "Page.captureScreenshot": () => new Promise(() => {}) } });
  sw.chrome.debugger.detach = async () => void sw.order.push("detach");
  sw.run('ensureDebugger(1).then(() => { _tabSize.capture(1, { format: "jpeg", timeoutMs: 10, fullPage: { width: 970, height: 1940, scale: 1 } }).catch(() => {}); })');
  await new Promise((r) => setTimeout(r, 30));
  await sw.run("detachDebuggerSafe(1)");
  assert.deepEqual(sw.order.filter((o) => /detach|Metrics/.test(o)), [`cdp:${CLEAR}`, "detach"]);
});

test("emulate keeps the screen's density unless told otherwise, and reset brings the real size back", async () => {
  const sw = await ready({});
  await sw.tool("emulate", { viewport: { width: 390, height: 844, isMobile: true } });
  await sw.tool("emulate", { viewport: { width: 390, height: 844, deviceScaleFactor: 3 } });
  await sw.tool("emulate", { reset: true });
  assert.deepEqual(metrics(sw), [
    { width: 390, height: 844, deviceScaleFactor: 0, mobile: true },
    { width: 390, height: 844, deviceScaleFactor: 3, mobile: false },
    "clear",
  ]);
});

test("console capture and dialog watching end with the session too, so Chrome's bar leaves the user's tab", async () => {
  const sw = await ready({});
  sw.chrome.debugger.detach = async () => void sw.order.push("detach");
  await sw.tool("get_console_logs", {});
  assert.equal(sw.run("AutoDOMDebugCapture.isActive(1)"), true);
  await sw.run("_armDialogWatch(1)");
  assert.equal(sw.run("_dialogWatchTabs.has(1)"), true);
  await sw.tool("finish_session", {});
  assert.ok(sw.order.includes("detach"), sw.order.join(","));
  assert.equal(sw.run("AutoDOMDebugCapture.isActive(1)"), false);
  assert.equal(sw.run("_dialogWatchTabs.has(1)"), false, "the next session on this tab watches for dialogs again");
});

test("a HAR recording still running on the tab keeps its debugger", async () => {
  const sw = await ready({});
  sw.chrome.debugger.detach = async () => void sw.order.push("detach");
  await sw.tool("get_console_logs", {});
  assert.equal(sw.run("AutoDOMDebugCapture.isActive(1)"), true);
  sw.run("_harTabs.set(1, {})");
  await sw.tool("finish_session", {});
  assert.equal(sw.order.includes("detach"), false);
});

// CDP counts in screen units; at 150% zoom one CSS px is 1.5 of them.
test("at 150% zoom a full-page picture covers the whole page", async () => {
  const sw = await zoomed({ doc: { width: 970, height: 1940 } });
  sw.chrome.tabs.getZoom = async () => 1.5;
  const { result } = await sw.tool("take_screenshot", { fullPage: true });
  const { clip } = captures(sw)[0];
  assert.deepEqual([clip.width, clip.height], [1455, 2910]);
  assert.ok(Math.abs(clip.scale - 1 / 3) < 0.001, "still one image pixel per CSS pixel");
  assert.equal(result.origin.x, 0);
});

test("at 150% zoom the page still gets the width it was asked for", async () => {
  const sw = await ready({});
  sw.chrome.tabs.getZoom = async () => 1.5;
  const { result } = await sw.tool("set_viewport", { width: 800, height: 600 });
  assert.deepEqual([result.width, result.height], [800, 600]);
  await sw.tool("emulate", { viewport: { width: 390, height: 844 } });
  assert.deepEqual(metrics(sw).map((m) => [m.width, m.height]), [[1200, 900], [585, 1266]]);
});

const OFF = { isolationEnabled: false };
// The 30 s the extension gives a lost bridge to come back, run by hand.
function graceTimer() {
  const held = [];
  return { held, globals: { setTimeout: (fn, ms, ...rest) => (ms === 30000 ? held.push(fn) : setTimeout(fn, ms, ...rest)) } };
}

test("with isolation off, a bridge that does not come back gives the size back too", async () => {
  const { held, globals } = graceTimer();
  const sw = await sized({ local: OFF, globals });
  held.length = 0; // tool calls have 30 s timers too
  sw.run("isConnected = false; _scheduleIsolationDisconnectRelease()");
  assert.equal(held.length, 1, "the grace timer is armed");
  held[0]();
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(metrics(sw), [S800, "clear"]);
  assert.ok(sw.order.includes("detach"));
});

test("a worker that starts with a size on record and no bridge waits, then gives it back", async () => {
  const { held, globals } = graceTimer();
  const record = [[1, { clientId: "codex", metrics: S800 }]];
  const sw = loadSw({ local: OFF, globals, noSocket: true, session: { "autodom.tabSize": record } });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(held.length, 1);
  held[0]();
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(metrics(sw), ["clear"]);
});

test("with isolation off, Chrome's bar goes with the session although an action started dialog watching", async () => {
  const sw = await sized({ local: OFF });
  await sw.tool("click", { selector: "#save" });
  assert.equal(sw.run("_dialogWatchTabs.has(1)"), true, "the case this is about");
  await sw.tool("finish_session", {});
  assert.ok(sw.order.includes("detach"), sw.order.join(","));
  assert.equal(sw.run("_debuggerHolds.has(1)"), false);
});

test("a tab another session is pinned to keeps its debugger only while that one needs it", async () => {
  for (const needs of [true, false]) {
    const sw = await sized({ local: OFF });
    await sw.tool("pin_tab", { tabId: 1 }, "cursor");
    await sw.tool("click", { selector: "#save" }, "cursor");
    if (needs) await sw.tool("emulate", { timezone: "Asia/Tokyo" }, "cursor");
    await sw.tool("finish_session", {});
    assert.deepEqual(metrics(sw), [S800, "clear"]);
    assert.equal(sw.order.includes("detach"), !needs, "watching for dialogs alone keeps no bar on the user's tab");
  }
});

// Chrome's own words. The attachment of a stopped worker is still ours.
const INHERITED = "Another debugger is already attached to the tab with id: 1.";

// Chromium 159 answers Page.enable only after a dialog that is open. The worker has restarted
// meanwhile, so all it can tell is that nobody said "not attached".
test("a debugger of our own with a dialog open: handle_dialog answers it, and does not wait for it", async () => {
  const sw = await ready({ attachError: INHERITED, inherited: true, cdp: { "Page.enable": () => new Promise(() => {}) } });
  const { result, ms } = await sw.tool("handle_dialog", { action: "accept" });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.ok(ms < 3000, `${ms} ms`);
  assert.ok(sw.cdp.some((c) => c.method === "Page.handleJavaScriptDialog"));
});
test("after a worker restart, emulate reset still brings the real size back", async () => {
  const sw = await ready({ attachError: INHERITED, inherited: true, session: { "autodom.tabSize": [[1, { clientId: "codex", metrics: S800 }]] } });
  const { result } = await sw.tool("emulate", { reset: true });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual(metrics(sw), ["clear"]);
});

test("a debugger that belongs to someone else is still an error", async () => {
  const sw = await ready({ attachError: INHERITED });
  const { result } = await sw.tool("set_viewport", { width: 800, height: 600 });
  assert.match(result.error, /already attached.*another program.*not AutoDOM/);
  assert.equal(sw.cdp.length, 0, "it is not used");
  assert.equal(sw.detached.length, 0, "nor ended");
});

test("console capture that starts while a detach is waiting keeps the debugger", async () => {
  let end;
  const sw = await ready({ cdp: { "Page.captureScreenshot": () => new Promise((r) => (end = () => r({ data: "x" }))) } });
  sw.chrome.debugger.detach = async () => void sw.order.push("detach");
  await sw.run("ensureDebugger(1)");
  sw.run('_tabSize.capture(1, { format: "jpeg", timeoutMs: 5000 }).catch(() => {})');
  const detaching = sw.run("detachDebuggerSafe(1)");
  await sw.tool("get_console_logs", {});
  end();
  await detaching;
  assert.equal(sw.order.includes("detach"), false);
  assert.equal(sw.run("AutoDOMDebugCapture.isActive(1)"), true);
});
