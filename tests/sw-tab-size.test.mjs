// The tab keeps its real size: pictures through the real service worker, and
// who may touch a tab's size at all. See extension/background/tab-size.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ready, loadSw, plain, jpeg } from "./helpers/sw-harness.mjs";

const EXTENSION = resolve(dirname(fileURLToPath(import.meta.url)), "../extension");
const sources = readdirSync(EXTENSION, { recursive: true })
  .filter((f) => f.endsWith(".js") && !f.endsWith("tab-size.js"))
  .map((f) => [f, readFileSync(join(EXTENSION, f), "utf8")]);
// extension/firefox stands in for the protocol: it answers these commands, so it names them.
const standsIn = ([file]) => /^firefox[\\/]/.test(file);
const others = sources.filter((s) => !standsIn(s));
const naming = (pattern) => others.filter(([, source]) => pattern.test(source)).map(([file]) => file);

test("only tab-size.js captures over CDP", () => {
  assert.deepEqual(naming(/"Page\.captureScreenshot"/), []);
});
test("only tab-size.js sets or clears device metrics", () => {
  assert.deepEqual(naming(/"Emulation\.(set|clear)DeviceMetricsOverride"/), []);
});

test("what stands in for the protocol in Firefox sends no command itself", () => {
  const firefox = sources.filter(standsIn);
  assert.ok(firefox.length);
  assert.deepEqual(firefox.filter(([, source]) => /\.sendCommand\(/.test(source)).map(([file]) => file), []);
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
  ["CLIENT_GONE", (sw) => sw.run('_onWsConn_CLIENT_GONE({ clientId: "codex" }).then(() => AutoDOMTabGroup.sweepIdle(Date.now() + 120000))')],
  ["a lost bridge", (sw) => sw.run('_linkChanged(false), AutoDOMTabGroup.sweepIdle(Date.now() + 120000)')],
  ["disown", (sw) => sw.run('AutoDOMTabGroup.disown("codex", 1)')],
]) {
  test(`${name} gives an adopted tab back at its real size, then lets go of the debugger`, async () => {
    const sw = await sized();
    await end(sw);
    assert.deepEqual(metrics(sw), [S800, "clear"]);
    assert.ok(sw.order.lastIndexOf("detach") > sw.order.indexOf(`cdp:${CLEAR}`), sw.order.join(","));
    assert.equal(sw.run("_debuggerHolds.has(1)"), false);
  });
}

// Tab 1 as one AutoDOM opened and the user is looking at: it stays open.
async function sizedOwned(page = {}) {
  const sw = loadSw(page);
  await new Promise((r) => setTimeout(r, 20));
  sw.run('AutoDOMTabGroup.claim("codex", 1, "owned")');
  await sw.tool("pin_tab", { tabId: 1 });
  sw.chrome.debugger.detach = async () => void sw.order.push("detach");
  const { result } = await sw.tool("set_viewport", { width: 800, height: 600 });
  assert.equal(result.success, true, JSON.stringify(result));
  return sw;
}

test("a visible tab an idle release leaves open gets its real size back and loses the debugger", async () => {
  const sw = await sizedOwned();
  await sw.run("AutoDOMTabGroup.sweepIdle(Date.now() + 1e9)");
  assert.equal(sw.tabs.has(1), true);
  assert.equal(sw.run("AutoDOMTabGroup.clientOwning(1)"), null);
  assert.deepEqual(metrics(sw), [S800, "clear"]);
  assert.ok(sw.order.lastIndexOf("detach") > sw.order.indexOf(`cdp:${CLEAR}`), sw.order.join(","));
  assert.equal(sw.run("_debuggerHolds.has(1)"), false);
});

test("a session that ends while a call of its runs keeps the size and the debugger until the call is done", async () => {
  const sw = await sized();
  sw.run('__call = AutoDOMTabGroup.beginCall("codex")');
  const releasing = sw.run('AutoDOMTabGroup.release("codex", "disconnect")');
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(metrics(sw), [S800]);
  assert.equal(sw.order.includes("detach"), false);
  sw.run('AutoDOMTabGroup.endCall("codex", __call)');
  await releasing;
  assert.deepEqual(metrics(sw), [S800, "clear"]);
  assert.ok(sw.order.includes("detach"));
});

test("a session keeps the size of its other tab when it gives one back", async () => {
  const sw = await sized();
  sw.tabs.set(2, { ...sw.tabs.get(1), id: 2, active: false });
  await sw.tool("pin_tab", { tabId: 2 });
  assert.equal((await sw.tool("set_viewport", { width: 800, height: 600 })).result.success, true);
  await sw.tool("unpin_tab", {});
  assert.deepEqual(metrics(sw), [S800, S800, "clear"]);
  assert.equal(sw.run("JSON.stringify(_tabSize.clients())"), '["codex"]', "tab 1 is still at its size");
});

// A page so slow that the reset outlasts the hand-back: Chrome ends the picture when told to.
async function slowPage(page = {}) {
  const pictures = [];
  const sw = await sized({ ...page, cdp: { "Page.captureScreenshot": () => new Promise((r) => pictures.push(() => r({ data: "x" }))), "Fetch.enable": () => ({}), ...page.cdp } });
  sw.run('_tabSize.capture(1, { format: "jpeg", timeoutMs: 10 }).catch(() => {})');
  return { sw, endPictures: async () => { while (pictures.length) { pictures.shift()(); await new Promise((r) => setTimeout(r, 20)); } } };
}

test("a slow hand-back does not reach into the same session's next turn on the tab", async () => {
  const { sw, endPictures } = await slowPage();
  await sw.tool("unpin_tab", {});
  await sw.tool("pin_tab", { tabId: 1 });
  const from = sw.order.length;
  const setting = sw.tool("set_viewport", { width: 500, height: 400 });
  await endPictures();
  assert.equal((await setting).result.success, true);
  await endPictures();
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(sw.order.slice(from).includes("detach"), false, sw.order.slice(from).join(","));
  assert.equal(sw.order.slice(from).includes(`cdp:${CLEAR}`), false);
  assert.equal(metrics(sw).at(-1).width, 500);
  assert.equal(sw.run('_debuggerHolds.get(1).has("size")'), true);
});

test("a slow hand-back leaves nothing of one session's on the tab for the next", async () => {
  const { sw, endPictures } = await slowPage();
  await sw.tool("emulate", { userAgent: "A/1.0", network: "offline" });
  await sw.tool("network_rules", { action: "add", rules: [{ urlPattern: "https://a-only.test/*", do: "block" }] });
  await sw.tool("get_console_logs", {});
  assert.equal(sw.run("_networkRules.has(1) && AutoDOMDebugCapture.isActive(1)"), true);
  const from = sw.order.length;
  await sw.tool("unpin_tab", {});
  // Chrome drops every override with the debugger, so it has to be off by now.
  assert.equal(sw.order.slice(from).includes("detach"), true);
  assert.equal(sw.run("_debuggerAttached.has(1) || _debuggerHolds.has(1) || AutoDOMDebugCapture.isActive(1)"), false);
  await sw.tool("pin_tab", { tabId: 1 }, "cursor");
  const { result } = await sw.tool("network_rules", { action: "list" }, "cursor");
  assert.deepEqual(plain(result.rules), []);
  const then = sw.order.length;
  await endPictures();
  await new Promise((r) => setTimeout(r, 2500));
  assert.deepEqual(sw.order.slice(then).filter((o) => /detach|Metrics/.test(o)), []);
});

test("a tab that is about to close is neither resized nor photographed", async () => {
  const sw = await sizedOwned({ tab: { active: false }, cdp: { "Runtime.evaluate": () => ({ result: { value: "hidden" } }) } });
  sw.chrome.tabs.remove = async (id) => void (sw.tabs.delete(id), sw.chrome.tabs.onRemoved.fire(id, {}));
  const from = sw.order.length;
  const { result } = await sw.tool("finish_session", {});
  assert.deepEqual(plain(result.closed), [1]);
  assert.deepEqual(sw.order.slice(from).filter((o) => /capture|Metrics/.test(o)), []);
  assert.equal(sw.run("_tabSize.clients().length"), 0);
});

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

test("a HAR recording of the user's on the tab keeps its debugger; one of the session's does not", async () => {
  for (const startedBy of [null, "codex"]) {
    const sw = await ready({});
    sw.chrome.debugger.detach = async () => void sw.order.push("detach");
    await sw.tool("get_console_logs", {});
    assert.equal(sw.run("AutoDOMDebugCapture.isActive(1)"), true);
    sw.run(`_harTabs.set(1, { startedBy: ${JSON.stringify(startedBy)} })`);
    await sw.tool("finish_session", {});
    assert.equal(sw.order.includes("detach"), startedBy !== null, `started by ${startedBy}`);
  }
});

test("the user's HAR recording keeps the debugger, but nothing the session put on the tab", async () => {
  const sw = await sized();
  await sw.run("_debugCapture().start(1)");
  sw.run("_harTabs.set(1, { startedBy: null })");
  await sw.tool("emulate", { userAgent: "A/1.0", network: "offline", cpuThrottle: 4, locale: "de-DE", timezone: "Asia/Tokyo", touch: true, colorScheme: "dark" });
  await sw.tool("set_geolocation", { latitude: 1, longitude: 2 });
  await sw.tool("network_rules", { action: "add", rules: [{ urlPattern: "https://a-only.test/*", do: "block" }] });
  const from = sw.cdp.length;
  await sw.tool("unpin_tab", {});
  assert.equal(sw.order.includes("detach"), false);
  assert.equal(sw.run("AutoDOMDebugCapture.isActive(1)"), true);
  assert.equal(sw.run("_networkRules.has(1) || _debuggerHolds.has(1) && _debuggerHolds.get(1).size > 0"), false);
  const sent = Object.fromEntries(sw.cdp.slice(from).map(({ method, params }) => [method, plain(params ?? {})]));
  assert.deepEqual(sent["Emulation.setUserAgentOverride"], { userAgent: "" });
  assert.equal(sent["Network.emulateNetworkConditions"].offline, false);
  assert.deepEqual(sent["Emulation.setCPUThrottlingRate"], { rate: 1 });
  assert.deepEqual(sent["Emulation.setTouchEmulationEnabled"], { enabled: false });
  assert.deepEqual(sent["Emulation.setTimezoneOverride"], { timezoneId: "" });
  for (const method of ["Emulation.setLocaleOverride", "Emulation.clearGeolocationOverride", "Emulation.setEmulatedMedia", "Fetch.disable", CLEAR]) {
    assert.ok(method in sent, `${method} was not sent`);
  }
});

for (const har of [false, true]) {
  test(`who has the tab next reads nothing that was captured for the one before${har ? ", also when the user's HAR keeps the capture going" : ""}`, async () => {
    const sw = await sized();
    await sw.tool("get_console_logs", {});
    await sw.tool("take_screenshot", { saveBaseline: "mine" });
    if (har) sw.run("_harTabs.set(1, { startedBy: null })");
    const fire = (method, params) => sw.chrome.debugger.onEvent.fire({ tabId: 1 }, method, params);
    fire("Runtime.consoleAPICalled", { type: "log", timestamp: 1, args: [{ type: "string", value: "a-secret" }] });
    fire("Network.requestWillBeSent", { requestId: "r1", type: "XHR", timestamp: 1, wallTime: 1, request: { url: "https://crm.test/a-secret", method: "GET", headers: {} } });
    assert.match(JSON.stringify((await sw.tool("get_console_logs", {})).result), /a-secret/);
    sw.run("_lastShotGeometry.set(1, { originX: 9, originY: 9, scale: 2 }); _shotBaselines.set('1|mine', {})");
    await sw.tool("unpin_tab", {});
    await sw.tool("pin_tab", { tabId: 1 }, "cursor");
    for (const tool of ["get_console_logs", "get_network_requests"]) {
      assert.doesNotMatch(JSON.stringify((await sw.tool(tool, {}, "cursor")).result), /a-secret/, tool);
    }
    assert.equal(sw.run("_lastShotGeometry.has(1) || _shotBaselines.has('1|mine')"), false);
  });
}

test("a macro recorder left on the page is taken off with the hand-back", async () => {
  const sw = await ready({});
  await sw.tool("macro_record_start", {});
  await sw.tool("unpin_tab", {});
  assert.deepEqual(sw.calls.map((c) => c.name).filter((n) => /Macro/.test(n)), ["_pageMacroInstall", "_pageMacroStop"]);
});

test("network rules are forgotten and switched off in one go", async () => {
  const sw = await ready({});
  await sw.tool("network_rules", { action: "add", rules: [{ urlPattern: "https://a-only.test/*", do: "block" }] });
  sw.cdp.length = 0;
  const giving = sw.run("_giveTabBack(1)");
  assert.equal(sw.run("_networkRules.has(1)"), false);
  assert.deepEqual(sw.cdp.map((c) => c.method), ["Fetch.disable"], "not a moment later");
  await giving;
});

const tracing = {
  "Tracing.end": (_p, chrome) => {
    setTimeout(() => chrome.debugger.onEvent.fire({ tabId: 1 }, "Tracing.tracingComplete", { stream: "s1" }), 5);
    return {};
  },
  "IO.read": () => ({ data: "a-secret", eof: true }),
};
test("a session's performance trace ends with the hand-back when the user's HAR keeps the debugger", async () => {
  const sw = await ready({ cdp: tracing });
  await sw.run("_debugCapture().start(1)");
  sw.run("_harTabs.set(1, { startedBy: null })");
  await sw.tool("performance_start_trace", {});
  sw.cdp.length = 0;
  await sw.tool("unpin_tab", {});
  await new Promise((r) => setTimeout(r, 30));
  const sent = sw.cdp.map((c) => c.method);
  assert.ok(sent.includes("Tracing.end"), sent.join());
  assert.deepEqual(plain(sw.cdp.find((c) => c.method === "IO.close")?.params), { handle: "s1" }, "what it holds is thrown away");
  assert.equal(sent.includes("IO.read"), false);
  assert.equal(sw.run("_traces.size"), 0);
});

for (const [how, end] of [
  ["the hand-back", (sw) => sw.tool("unpin_tab", {})],
  ["a detach of our own", (sw) => sw.run("_debuggerHolds.clear(); detachDebuggerSafe(1, { force: true })")], // nothing that still needs it
]) {
  test(`a performance trace that ended with the debugger (${how}) is nobody's any more`, async () => {
    const sw = await ready({ cdp: tracing });
    await sw.tool("performance_start_trace", {});
    await end(sw);
    assert.equal(sw.run("_debuggerAttached.has(1) || _traces.has(1)"), false);
  });
}

test("a performance trace is stopped only by who started it", async () => {
  const sw = await ready({ cdp: tracing });
  await sw.run("toolPerformanceStartTrace({}, _makeCallContext({ origin: 'panel', tabId: 1 }))"); // the user's
  sw.cdp.length = 0;
  const { result } = await sw.tool("performance_stop_trace", {});
  assert.match(result.error, /not started by this session/);
  assert.equal(sw.cdp.some((c) => c.method === "Tracing.end"), false);
  assert.equal(sw.run('_debuggerHolds.get(1).has("trace")'), true, "it goes on");
  assert.equal((await sw.run("toolPerformanceStopTrace({}, _makeCallContext({ origin: 'panel', tabId: 1 }))")).trace, "a-secret");
});

test("a session's HAR recording does not keep the debugger, also on a slow page", async () => {
  const { sw } = await slowPage();
  sw.chrome.debugger.detach = async () => void sw.order.push("detach");
  assert.equal((await sw.tool("har_start", { actions: false }, "codex", { session: { start: true } })).result.ok, true);
  await sw.tool("unpin_tab", {});
  assert.equal(sw.order.includes("detach"), true, "off before anyone can take the tab");
  assert.equal(sw.run("_harTabs.size || AutoDOMHar.recordingTabs().length || AutoDOMDebugCapture.isActive(1)"), false);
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

// Chrome keeps a hidden page at the old size until something draws it.
// The active tab of a minimised or covered window is hidden too, so the page is asked.
test("a reset on a hidden page has it drawn once, before the debugger goes; a visible page needs none", async () => {
  for (const [active, visible] of [[true, true], [true, false], [false, false]]) {
    for (const end of [["emulate", { reset: true }], ["unpin_tab", {}]]) {
      const sw = await sized({ tab: { active }, cdp: { "Runtime.evaluate": () => ({ result: { value: visible ? "visible" : "hidden" } }) } });
      await sw.tool(...end);
      await new Promise((r) => setTimeout(r, 20));
      const after = sw.order.slice(sw.order.indexOf(`cdp:${CLEAR}`)).filter((o) => /Metrics|capture|detach/.test(o));
      assert.deepEqual(after, [`cdp:${CLEAR}`, ...(visible ? [] : ["cdp:Page.captureScreenshot"]), "detach"], `${end[0]}, active ${active}, visible ${visible}`);
    }
  }
});

test("a tab handed back with a dialog open loses the debugger all the same: nobody is left to answer", async () => {
  const sw = await sized();
  sw.chrome.debugger.onEvent.fire({ tabId: 1 }, "Page.javascriptDialogOpening", { type: "alert", message: "x" });
  await sw.run("detachDebuggerSafe(1, { force: true })");
  assert.equal(sw.order.includes("detach"), false, "while the session goes on, it stays");
  await sw.tool("finish_session", {});
  assert.ok(sw.order.includes("detach"));
  assert.equal(sw.run("_pendingDialogs.has(1)"), false);
});

test("a dialog that opens while a tab is handed back does not keep the debugger on it", async () => {
  const sw = await sized();
  await sw.tool("get_console_logs", {});
  sw.run("__stop = AutoDOMDebugCapture.stop; AutoDOMDebugCapture.stop = async (id) => { await __stop(id); __dialog(); }");
  sw.ctx.__dialog = () => sw.chrome.debugger.onEvent.fire({ tabId: 1 }, "Page.javascriptDialogOpening", { type: "alert", message: "x" });
  await sw.tool("unpin_tab", {});
  assert.ok(sw.order.includes("detach"), sw.order.join(","));
  assert.equal(sw.run("_pendingDialogs.has(1) || _debuggerAttached.has(1)"), false);
});

test("finish_session says that it is over and which tab was left to the user", async () => {
  const sw = await sizedOwned();
  sw.run('AutoDOMBrowser.leavePage = async () => ({ error: "close_tab is not possible in Firefox: whatever" })');
  const { result } = await sw.tool("finish_session", {});
  assert.equal(result.error, "The session has ended. Tab 1 is still open and was left to the user: its page asks before it is left, or did not close in time.");
  assert.deepEqual([plain(result.closed), plain(result.left)], [[], [1]]);
});

const OFF = { isolationEnabled: false };
// A clock that can be put forward, for the 2 minutes a lost bridge has to come back.
function clock() {
  let ahead = 0;
  class Later extends Date {
    static now() {
      return Date.now() + ahead;
    }
  }
  // A worker without a bridge tries again for ever: its timers must not keep the test alive.
  const timer = (...args) => setTimeout(...args).unref();
  // The sweep looks every 30 s; a longer gap is a sleep of the machine.
  const pass = async (sw, ms) => {
    for (; ms > 0; ms -= 30000) {
      ahead += Math.min(ms, 30000);
      await sw.run("_isolationSweepTick()");
    }
  };
  return { globals: { Date: Later, setTimeout: timer }, pass };
}

test("with isolation off, a bridge that does not come back gives the size back too", async () => {
  const { globals, pass } = clock();
  const sw = await sized({ local: OFF, globals });
  sw.run("isConnected = false; _linkChanged(false)");
  await pass(sw, 119000);
  assert.deepEqual(metrics(sw), [S800], "it may still come back");
  await pass(sw, 2000);
  assert.deepEqual(metrics(sw), [S800, "clear"]);
  assert.ok(sw.order.includes("detach"));
});

test("a worker that starts with a size on record and no bridge waits, then gives it back", async () => {
  const { globals, pass } = clock();
  const record = [[1, { clientId: "codex", metrics: S800 }]];
  const sw = loadSw({ local: OFF, globals, noSocket: true, session: { "autodom.tabSize": record } });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(sw.run("_isolationSweepAlarmArmed"), true);
  await sw.run("_isolationSweepTick()");
  assert.deepEqual(metrics(sw), []);
  assert.equal(sw.run("_isolationSweepAlarmArmed"), true, "it still has to look");
  await pass(sw, 121000);
  assert.deepEqual(metrics(sw), ["clear"]);
  assert.equal(sw.run("_isolationSweepAlarmArmed"), false);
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
for (const [what, begin] of [
  ["runs a call on it", '_inflightCallContexts.add({ clientId: "cursor", tabId: 1 })'],
  ["took its debugger meanwhile", 'const reset = _tabSize.resetSize; _tabSize.resetSize = async (id) => { await reset(id); _holdDebugger(1, "emulation"); }'],
]) {
  test(`with isolation off, a client's end leaves the debugger to another one that ${what}`, async () => {
    const sw = await sized({ local: OFF });
    sw.run(`{ ${begin} }`);
    const from = sw.order.length;
    await sw.run('_releaseTabSizes("codex")');
    assert.equal(sw.order.slice(from).includes("detach"), false, sw.order.slice(from).join(","));
  });
}

test("a debugger of our own with a dialog open: handle_dialog answers it, and does not wait for it", async () => {
  // Chromium answers Page.enable only after a dialog that is open.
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
