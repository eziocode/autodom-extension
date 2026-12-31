// Step snapshots through the real service worker: one frame per action, what
// it contains (and never contains), that capture can never change or delay an
// action's result, and that every way a session ends drops its state.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ready, plain, jpegSize } from "./helpers/sw-harness.mjs";

const JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9]).toString("base64");
const VIEW = [1000, 700, 2, 0, 120]; // innerWidth, innerHeight, dpr, scrollX, scrollY

function cdpPage(over = {}) {
  return {
    "Runtime.evaluate": () => ({ result: { value: VIEW } }),
    "Page.captureScreenshot": () => ({ data: JPEG_B64 }),
    ...over,
  };
}
const frames = (sw) => sw.ws.sent.filter((m) => m.type === "STEP_FRAME");
const drops = (sw) => sw.ws.sent.filter((m) => m.type === "STEPS_DROP");
async function waitFor(fn, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  return fn();
}
// Capture on every tab the call touches (the harness tab is adopted, not owned).
async function on(sw, flags = {}) {
  sw.run(`_applyFeatureFlags(${JSON.stringify({ stepCapture: "all", ...flags })})`);
}
const CLICK = { selector: "#save", observe: false };

test("an action gets a step number, and a small frame reaches the server", async () => {
  const sw = await ready({ cdp: cdpPage() });
  await on(sw);
  const { result } = await sw.tool("click", CLICK);
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.step, 1);
  const f = await waitFor(() => frames(sw)[0]);
  assert.ok(f, "STEP_FRAME sent");
  assert.equal(f.clientId, "codex");
  assert.equal(f.n, 1);
  assert.equal(f.tool, "click");
  assert.equal(f.target, "#save");
  assert.equal(f.ok, true);
  assert.equal(f.mime, "image/jpeg");
  assert.deepEqual(jpegSize(f.data), { width: 480, height: 336 }, "the image itself is small");
  assert.equal(f.tabId, 1);
  assert.equal(f.max, 200);
  assert.equal(f.w, 480, "long edge is the configured width");
  assert.equal(f.h, 336);
});

test("a step frame never scales the live tab: no clip, shrunk afterwards", async () => {
  const sw = await ready({ cdp: cdpPage() });
  await on(sw);
  await sw.tool("click", CLICK);
  const f = await waitFor(() => frames(sw)[0]);
  const shot = sw.cdp.find((c) => c.method === "Page.captureScreenshot").params;
  assert.equal(shot.clip, undefined);
  assert.equal(shot.captureBeyondViewport, undefined);
  assert.equal(shot.fromSurface, true);
  assert.deepEqual(plain(sw.images), [{ crop: null, width: 480, height: 336, quality: 0.4 }]);
  assert.deepEqual([f.w, f.h], [480, 336]);
  assert.equal(sw.cdp.some((c) => c.method.startsWith("Emulation.")), false);
});

test("no frame when the image cannot be shrunk; the action is unchanged", async () => {
  const sw = await ready({ cdp: cdpPage(), globals: { OffscreenCanvas: undefined } });
  await on(sw);
  const { result } = await sw.tool("click", CLICK);
  assert.equal(result.success, true);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(sw.cdp.some((c) => c.method === "Page.captureScreenshot"));
  assert.equal(frames(sw).length, 0, "a full-size picture is never sent as a frame");
});

test("while Chrome is still busy with an old frame, actions carry no step and do not queue behind it", async () => {
  const sw = await ready({ cdp: cdpPage({ "Page.captureScreenshot": () => new Promise(() => {}) }) });
  await on(sw);
  assert.equal((await sw.tool("click", CLICK)).result.step, 1);
  const second = await sw.tool("click", CLICK); // waits for the barrier
  const third = await sw.tool("click", CLICK);
  assert.equal(second.result.success, true);
  assert.equal(second.result.step, undefined);
  assert.equal(third.result.step, undefined);
  assert.equal(sw.cdp.filter((c) => c.method === "Page.captureScreenshot").length, 1);
});

test("width and quality follow the settings", async () => {
  const sw = await ready({ cdp: cdpPage() });
  await on(sw, { stepCaptureWidth: 240, stepCaptureQuality: 25, stepCaptureMax: 50 });
  await sw.tool("click", CLICK);
  const f = await waitFor(() => frames(sw)[0]);
  assert.equal(f.w, 240);
  assert.equal(f.max, 50);
  assert.equal(sw.images[0].quality, 0.25);
});

test("a frame never carries what was typed, and urls lose their query", async () => {
  const sw = await ready({ tab: { url: "https://crm.test/login?token=SECRET#frag" }, cdp: cdpPage() });
  await on(sw);
  await sw.tool("type_text", { selector: "input[name=pw]", text: "hunter2", observe: false });
  const f = await waitFor(() => frames(sw)[0]);
  assert.equal(f.tool, "type_text");
  assert.equal(f.target, "input[name=pw]");
  assert.equal(f.url, "https://crm.test/login");
  const wire = JSON.stringify(sw.ws.sent.filter((m) => m.type === "STEP_FRAME"));
  assert.equal(wire.includes("hunter2"), false);
  assert.equal(wire.includes("SECRET"), false);
});

test("a failed action still gets a frame, marked not ok", async () => {
  const sw = await ready({ cdp: cdpPage(), scripts: { _pageWfRunAction: () => ({ ok: false, miss: true }) } });
  await on(sw);
  const { result } = await sw.tool("click", CLICK);
  assert.ok(result.error);
  assert.equal(result.step, 1, "the page the failure left behind is worth seeing");
  const f = await waitFor(() => frames(sw)[0]);
  assert.equal(f.ok, false);
});

test("reads and screenshots do not get frames", async () => {
  const sw = await ready({ cdp: cdpPage() });
  await on(sw);
  for (const [tool, params] of [["get_page_info", {}], ["take_snapshot", {}], ["take_screenshot", {}]]) {
    const { result } = await sw.tool(tool, params);
    assert.equal(result?.step, undefined, tool);
  }
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(frames(sw).length, 0);
  assert.equal(sw.cdp.some((c) => c.method === "Runtime.evaluate" && /innerWidth/.test(c.params.expression)), false);
});

test("stepCapture off means no step, no capture, no debugger", async () => {
  const sw = await ready({ cdp: cdpPage() });
  sw.run('_applyFeatureFlags({ stepCapture: "off" })');
  const { result } = await sw.tool("click", CLICK);
  assert.equal(result.success, true);
  assert.equal(result.step, undefined);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(frames(sw).length, 0);
  assert.equal(sw.cdp.length, 0);
});

test("owned mode (the default) leaves a tab AutoDOM does not own alone", async () => {
  const sw = await ready({ cdp: cdpPage() });
  // the harness tab is adopted from the user, not opened by AutoDOM, and the
  // harness has no tab groups: nothing is "owned"
  const { result } = await sw.tool("click", CLICK);
  assert.equal(result.step, undefined);
  assert.equal(frames(sw).length, 0);
});

test("steps are numbered per session, in order", async () => {
  const sw = await ready({ cdp: cdpPage() });
  await on(sw);
  const a = await sw.tool("click", CLICK);
  const b = await sw.tool("click", CLICK);
  const c = await sw.tool("click", CLICK);
  assert.deepEqual([a.result.step, b.result.step, c.result.step], [1, 2, 3]);
  await waitFor(() => frames(sw).length === 3);
  assert.deepEqual(frames(sw).map((f) => f.n), [1, 2, 3]);
});

test("capture failing or hanging never changes the action's result", async () => {
  const sw = await ready({ cdp: cdpPage({ "Page.captureScreenshot": () => Promise.reject(new Error("Target closed")) }) });
  await on(sw);
  const { result } = await sw.tool("click", CLICK);
  assert.equal(result.success, true);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(frames(sw).length, 0, "no frame, no crash");
});

test("a page that returns no viewport (restricted page) is skipped quietly", async () => {
  const sw = await ready({ cdp: cdpPage({ "Runtime.evaluate": () => ({}) }) });
  await on(sw);
  const { result } = await sw.tool("click", CLICK);
  assert.equal(result.success, true);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(frames(sw).length, 0);
  assert.equal(sw.cdp.some((c) => c.method === "Page.captureScreenshot"), false);
});

test("the next action waits for the previous frame, so a frame shows its own action's result", async () => {
  let sw;
  sw = await ready({
    cdp: cdpPage({
      "Page.captureScreenshot": async () => {
        await new Promise((r) => setTimeout(r, 150));
        sw.order.push("capture-finished");
        return { data: JPEG_B64 };
      },
    }),
  });
  await on(sw);
  await sw.tool("click", CLICK);
  sw.order.length = 0;
  await sw.tool("click", CLICK);
  const finished = sw.order.indexOf("capture-finished");
  const secondAction = sw.order.indexOf("script:_pageWfRunAction");
  assert.ok(finished >= 0 && secondAction >= 0, sw.order.join(","));
  assert.ok(finished < secondAction, `the previous capture finished before the next action ran: ${sw.order.join(",")}`);
});

test("a capture that hangs delays the next action by the barrier at most", async () => {
  const sw = await ready({ cdp: cdpPage({ "Page.captureScreenshot": () => new Promise(() => {}) }) });
  await on(sw);
  await sw.tool("click", CLICK);
  const t0 = Date.now();
  const { result } = await sw.tool("click", CLICK);
  const waited = Date.now() - t0;
  assert.equal(result.success, true);
  assert.ok(waited >= 450, `waited for the barrier (${waited}ms)`);
  assert.ok(waited < 1400, `but not for the whole CDP timeout (${waited}ms)`);
});

// ── the action cursor's glide ───────────────────────────────────────────
// The arrow glides to its target for a few hundred ms after an action. A frame
// taken at once shows it partway along, so the capture waits for it to land.

// A fresh object each time: the cursor code takes `_autodomPointer` off the result it draws from.
const pointer = () => ({ ok: true, _autodomPointer: { x: 10, y: 20, width: 0, height: 0, action: "click" } });

test("the frame waits for the cursor to land, so the arrow is on the target in it", async () => {
  const at = {};
  const sw = await ready({
    cdp: cdpPage({ "Page.captureScreenshot": () => ((at.shot = Date.now()), { data: JPEG_B64 }) }),
    scripts: { _pageWfRunAction: pointer, _pageDrawActionCursor: () => ((at.drawn = Date.now()), 300) },
  });
  await on(sw);
  const { result } = await sw.tool("click", CLICK);
  assert.equal(result.step, 1);
  assert.ok(await waitFor(() => frames(sw)[0]), "the frame still arrives");
  assert.ok(at.drawn, "the cursor was drawn");
  assert.ok(at.shot - at.drawn >= 280, `the shot came after the glide (${at.shot - at.drawn}ms after the draw)`);
  assert.ok(at.shot - at.drawn < 900, `and not much later (${at.shot - at.drawn}ms)`);
});

test("no glide, no wait: a cursor that did not move leaves the frame as quick as before", async () => {
  const at = {};
  const sw = await ready({
    cdp: cdpPage({ "Page.captureScreenshot": () => ((at.shot = Date.now()), { data: JPEG_B64 }) }),
    scripts: { _pageWfRunAction: pointer, _pageDrawActionCursor: () => ((at.drawn = Date.now()), 0) },
  });
  await on(sw);
  await sw.tool("click", CLICK);
  assert.ok(await waitFor(() => frames(sw)[0]));
  assert.ok(at.shot - at.drawn < 200, `${at.shot - at.drawn}ms`);
});

test("quick clicks on one spot each keep their frame: the wait ends when the page says the cursor did not move", async () => {
  const sw = await ready({
    cdp: cdpPage({ "Page.captureScreenshot": () => new Promise((r) => setTimeout(() => r({ data: JPEG_B64 }), 50)) }),
    // The draw answers a little after the action, as in a real page: no glide.
    scripts: { _pageWfRunAction: pointer, _pageDrawActionCursor: () => new Promise((r) => setTimeout(() => r(0), 20)) },
  });
  await on(sw);
  const clicks = [];
  for (let i = 0; i < 4; i++) clicks.push(await sw.tool("click", CLICK));
  assert.deepEqual(clicks.map((c) => c.result.step), [1, 2, 3, 4]);
  assert.ok(clicks.slice(1).every((c) => c.ms < 400), `no click waits out the longest glide (${clicks.map((c) => c.ms).join(", ")} ms)`);
  await waitFor(() => frames(sw).length === 4);
  assert.equal(frames(sw).length, 4);
});

test("a hidden tab or an old page that returns nothing from the draw does not delay the frame", async () => {
  const at = {};
  const sw = await ready({
    cdp: cdpPage({ "Page.captureScreenshot": () => ((at.shot = Date.now()), { data: JPEG_B64 }) }),
    scripts: { _pageWfRunAction: pointer, _pageDrawActionCursor: () => ((at.drawn = Date.now()), undefined) },
  });
  await on(sw);
  await sw.tool("click", CLICK);
  assert.ok(await waitFor(() => frames(sw)[0]));
  assert.ok(at.shot - at.drawn < 200, `${at.shot - at.drawn}ms`);
});

test("the next action still waits for a frame that was held back for the glide", async () => {
  let sw;
  sw = await ready({
    cdp: cdpPage({
      "Page.captureScreenshot": async () => {
        await new Promise((r) => setTimeout(r, 150));
        sw.order.push("capture-finished");
        return { data: JPEG_B64 };
      },
    }),
    // glide 420 ms + capture 150 ms is longer than the 500 ms barrier on its own
    scripts: { _pageWfRunAction: pointer, _pageDrawActionCursor: () => 420 },
  });
  await on(sw);
  await sw.tool("click", CLICK);
  sw.order.length = 0;
  await sw.tool("click", CLICK);
  const finished = sw.order.indexOf("capture-finished");
  const secondAction = sw.order.indexOf("script:_pageWfRunAction");
  assert.ok(finished >= 0 && secondAction >= 0, sw.order.join(","));
  assert.ok(finished < secondAction, `the frame was taken before the next action ran: ${sw.order.join(",")}`);
});

test("capture does not touch the screenshot geometry or the diff baseline take_screenshot owns", async () => {
  const sw = await ready({ cdp: cdpPage() });
  await on(sw);
  sw.run("_lastShotGeometry.set(1, { originX: 7, originY: 8, scale: 0.5 })");
  await sw.tool("click", CLICK);
  await waitFor(() => frames(sw)[0]);
  assert.deepEqual(plain(sw.run("_lastShotGeometry.get(1)")), { originX: 7, originY: 8, scale: 0.5 });
  assert.equal(sw.calls.some((c) => c.name === "_pageWfClearMarks"), false);
  assert.equal(sw.css.length, 0, "no cursor-hiding CSS, no injected style");
});

test("the debugger stays attached between frames, then goes with the session", async () => {
  const sw = await ready({ cdp: cdpPage() });
  await on(sw);
  await sw.tool("click", CLICK);
  await waitFor(() => frames(sw)[0]);
  assert.equal(sw.run("_debuggerHolds.get(1)?.has('steps:codex') === true"), true, "held for the session");
  const before = sw.detached.length;
  await sw.tool("click", CLICK);
  await waitFor(() => frames(sw).length === 2);
  assert.equal(sw.detached.length, before, "not detached after each frame");
  await sw.tool("finish_session", {});
  assert.equal(sw.run("_debuggerHolds.get(1)?.has('steps:codex') === true"), false, "released with the session");
  assert.ok(sw.detached.length > before, "and detached");
});

test("finish_session drops the session's frames", async () => {
  const sw = await ready({ cdp: cdpPage() });
  await on(sw);
  await sw.tool("click", CLICK);
  await waitFor(() => frames(sw)[0]);
  const { result } = await sw.tool("finish_session", {});
  assert.equal(result.finished, true);
  assert.equal(result.isolated, true);
  const mine = drops(sw).filter((d) => d.clientId === "codex");
  assert.ok(mine.length >= 1, "STEPS_DROP sent");
  assert.equal(mine[0].reason, "finish_session");
});

test("finish_session drops the frames and hands the tab back where tab groups are unsupported", async () => {
  const sw = await ready({ noTabGroups: true, cdp: cdpPage() });
  await on(sw);
  await sw.tool("click", CLICK);
  await waitFor(() => frames(sw)[0]);
  const { result } = await sw.tool("finish_session", {});
  assert.equal(result.finished, true);
  assert.equal(result.isolated, true, "isolation does not depend on tab groups");
  assert.deepEqual(plain(result.restored), [1]);
  assert.deepEqual(plain(drops(sw)[0]), { type: "STEPS_DROP", clientId: "codex", reason: "finish_session" });
});

test("a new session after finish_session numbers from 1 again", async () => {
  const sw = await ready({ cdp: cdpPage() });
  await on(sw);
  await sw.tool("click", CLICK);
  await sw.tool("click", CLICK);
  await sw.tool("finish_session", {});
  await sw.tool("pin_tab", { tabId: 1 });
  const { result } = await sw.tool("click", CLICK);
  assert.equal(result.step, 1);
});

test("CLIENT_GONE drops the frames of a client with no tab at once, of one with tabs when they are released", async () => {
  const sw = await ready({ cdp: cdpPage() });
  await on(sw);
  await sw.tool("click", CLICK);
  await waitFor(() => frames(sw)[0]);
  await sw.run("_onWsConn_CLIENT_GONE({ type: 'CLIENT_GONE', clientId: 'cursor', sessions: ['codex'] })");
  assert.deepEqual(drops(sw).map((d) => [d.clientId, d.reason]), [["cursor", "client_gone"]]);
  await sw.run("AutoDOMTabGroup.sweepIdle(Date.now() + 120000)");
  assert.deepEqual(drops(sw).slice(1).map((d) => [d.clientId, d.reason]), [["codex", "disconnect"]]);
});

test("the sweep reaches the same hook", async () => {
  const sw = await ready({ cdp: cdpPage() });
  await on(sw);
  await sw.tool("click", CLICK);
  sw.run("globalThis.AutoDOMTabGroup.release('codex', 'idle')");
  await waitFor(() => drops(sw)[0]);
  assert.equal(drops(sw)[0].reason, "idle");
});

test("a step number survives a service-worker restart", async () => {
  const sw = await ready({ cdp: cdpPage(), session: { "autodom.steps.seq": { codex: 41 } } });
  await on(sw);
  const { result } = await sw.tool("click", CLICK);
  assert.equal(result.step, 42, "continues from what the previous worker handed out");
});

test("cancelling Chrome's debugging bar stops capture on that tab", async () => {
  const sw = await ready({ cdp: cdpPage() });
  await on(sw);
  await sw.tool("click", CLICK);
  sw.chrome.debugger.onDetach.fire({ tabId: 1 }, "canceled_by_user");
  const { result } = await sw.tool("click", CLICK);
  assert.equal(result.success, true);
  assert.equal(result.step, undefined, "respects the user's choice instead of re-attaching");
});

test("an action that leaves a native dialog open is not photographed", async () => {
  const sw = await ready({ cdp: cdpPage() });
  await on(sw);
  sw.run("_pendingDialogs.set(1, { type: 'alert', message: 'x' })");
  sw.run("globalThis.__r = { success: true }");
  sw.run("_stepAfter('click', {}, { origin: 'bridge', clientId: 'codex', tabId: 1 }, globalThis.__r)");
  assert.equal(sw.run("globalThis.__r.step"), undefined, "no number handed out while a dialog blocks the page");
  assert.equal(sw.run("_stepSeq.peek('codex')"), 0, "and none consumed");
  sw.run("_pendingDialogs.delete(1)");
  sw.run("_stepAfter('click', {}, { origin: 'bridge', clientId: 'codex', tabId: 1 }, globalThis.__r)");
  assert.equal(sw.run("globalThis.__r.step"), 1, "the same call is numbered once the dialog is gone");
});

test("a slow socket does not pile frames up; they go out when it drains", async () => {
  const sw = await ready({ cdp: cdpPage() });
  await on(sw);
  sw.ws.bufferedAmount = 5 * 1024 * 1024;
  await sw.tool("click", CLICK);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(frames(sw).length, 0, "held back while the socket is backed up");
  sw.ws.bufferedAmount = 0;
  await waitFor(() => frames(sw).length === 1, 1500);
  assert.equal(frames(sw).length, 1);
});

test("calls that are not from an MCP client are not captured", async () => {
  const sw = await ready({ cdp: cdpPage() });
  await on(sw);
  sw.run("globalThis.__r = { success: true }");
  assert.equal(sw.run("_stepWanted('click', { origin: 'panel', clientId: 'codex' })"), false);
  assert.equal(sw.run("_stepWanted('click', { origin: 'bridge' })"), false);
  assert.equal(sw.run("_stepWanted('click', { origin: 'bridge', clientId: 'codex' })"), true);
});

test("a tab where capture keeps failing is left alone for a while, then tried again", async () => {
  let fail = true;
  const sw = await ready({
    cdp: cdpPage({ "Page.captureScreenshot": () => (fail ? Promise.reject(new Error("no surface for a hidden tab")) : { data: JPEG_B64 }) }),
  });
  await on(sw);
  const a = await sw.tool("click", CLICK);
  const b = await sw.tool("click", CLICK);
  assert.deepEqual([a.result.step, b.result.step], [1, 2], "two attempts before giving up");
  await new Promise((r) => setTimeout(r, 30));
  const c = await sw.tool("click", CLICK);
  assert.equal(c.result.success, true);
  assert.equal(c.result.step, undefined, "backed off: no step promised for a frame that cannot be taken");
  assert.ok(c.ms < 400, `and no barrier wait either (${c.ms}ms)`);
  // after the back-off the tab is tried again
  sw.run("_stepBad.get(1).until = 0");
  fail = false;
  const d = await sw.tool("click", CLICK);
  assert.equal(d.result.step, 3);
  await waitFor(() => frames(sw).length === 1);
  assert.equal(sw.run("_stepBad.has(1)"), false, "a success clears the failure count");
});

test("one failure followed by a success does not trigger the back-off", async () => {
  let n = 0;
  const sw = await ready({ cdp: cdpPage({ "Page.captureScreenshot": () => (++n === 1 ? Promise.reject(new Error("blip")) : { data: JPEG_B64 }) }) });
  await on(sw);
  for (let i = 0; i < 4; i++) await sw.tool("click", CLICK);
  const last = await sw.tool("click", CLICK);
  assert.equal(last.result.step, 5, "every action kept its step");
});

test("a capture that finishes after the session ended sends nothing and leaves no debugger hold", async () => {
  const sw = await ready({
    cdp: cdpPage({
      "Page.captureScreenshot": async () => {
        await new Promise((r) => setTimeout(r, 200));
        return { data: JPEG_B64 };
      },
    }),
  });
  await on(sw);
  const { result } = await sw.tool("click", CLICK);
  assert.equal(result.step, 1);
  await sw.tool("finish_session", {}); // while the frame is still being rendered
  await new Promise((r) => setTimeout(r, 450));
  assert.equal(frames(sw).length, 0, "the server already dropped this session: no late frame");
  assert.equal(sw.run("_debuggerHolds.get(1)?.has('steps:codex') === true"), false);
  assert.equal(sw.run("_stepTabs.has('codex')"), false);
  assert.ok(drops(sw).some((d) => d.clientId === "codex"));
});

test("the chat panel's and scheduled scripts' client ids are not captured", async () => {
  const sw = await ready({ cdp: cdpPage() });
  await on(sw);
  assert.equal(sw.run("_stepWanted('click', { origin: 'bridge', clientId: 'mcp_0123456789abcdef:chat' })"), false);
  assert.equal(sw.run("_stepWanted('click', { origin: 'bridge', clientId: 'mcp_0123456789abcdef:script:2' })"), false);
  assert.equal(sw.run("_stepWanted('click', { origin: 'bridge', clientId: 'mcp_0123456789abcdef' })"), true);
});
