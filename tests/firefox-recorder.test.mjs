// Tab recording in Firefox (firefox/recorder.js): the same messages and replies as
// offscreen.js, made from pictures of the tab, in the background page itself. Runs with the
// real recorder (common/tab-recorder.js) and the real access check (firefox/site-access.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { event, plain, ready } from "./helpers/sw-harness.mjs";

const EXT = join(dirname(fileURLToPath(import.meta.url)), "..", "extension");
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

function load({ capture = async () => "data:image/jpeg;base64,AAAA", tabs = [7] } = {}) {
  const access = { origins: ["<all_urls>"] };
  const seen = { changes: [], drawn: [], frames: 0, captured: [], recorders: [], revoked: [], awake: new Set() };
  let sleepId = 0;
  class MediaRecorder {
    static isTypeSupported = (type) => /^video\/webm(;codecs=vp8(,opus)?)?$/.test(type);
    constructor(stream, options) {
      Object.assign(this, { stream, options, state: "inactive" });
      seen.recorders.push(this);
    }
    start(slice) {
      this.slice = slice;
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      setTimeout(() => this.onstop?.(), 0);
    }
  }
  const track = { stop: () => (track.stopped = true), requestFrame: () => seen.frames++ };
  const canvas = {
    getContext: () => ({ drawImage: (_picture, ...box) => seen.drawn.push(box), fillRect() {} }),
    captureStream: () => ({ getVideoTracks: () => [track], getTracks: () => [track] }),
  };
  const ctx = {
    chrome: {
      runtime: { getPlatformInfo: async () => ({}) },
      permissions: {
        contains: async ({ origins }) => access.origins.includes(origins[0]),
        getAll: async () => ({ origins: access.origins }),
      },
      tabs: { captureTab: (tabId, options) => (seen.captured.push(plain({ tabId, ...options })), capture(seen.captured.length)), get: async (id) => { if (!tabs.includes(id)) throw new Error(`Invalid tab ID: ${id}`); return { id }; } },
    },
    document: { createElement: () => canvas },
    createImageBitmap: async () => ({ width: 800, height: 601, close() {} }),
    MediaRecorder,
    Blob: class { constructor(parts, { type } = {}) { this.size = parts.reduce((n, p) => n + (p.size ?? p.length), 0); this.type = type; } },
    URL: { parse: URL.parse, createObjectURL: () => "blob:rec", revokeObjectURL: (u) => seen.revoked.push(u) },
    Uint8Array: { from: () => new Uint8Array(3), fromBase64: () => new Uint8Array(3) },
    atob,
    // Only the timer that keeps the page awake is an interval.
    setInterval: () => (seen.awake.add(++sleepId), sleepId),
    clearInterval: (id) => seen.awake.delete(id),
    // Only the long ones may not keep Node running: a test that waits for a short one needs it.
    setTimeout: (fn, ms, ...args) => (ms >= 60000 ? setTimeout(fn, 2 ** 30, ...args).unref() : setTimeout(fn, Math.min(ms, ms >= 1000 ? 40 : 1), ...args)),
    clearTimeout,
    Date,
    performance,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const file of ["firefox/site-access.js", "common/tab-recorder.js", "firefox/recorder.js"]) vm.runInContext(readFileSync(join(EXT, file), "utf8"), ctx, { filename: file });
  ctx.AutoDOMFirefoxRecorder.onChange = (tabId) => seen.changes.push(tabId);
  const send = async (type, more = {}) => plain(await ctx.AutoDOMFirefoxRecorder(({ type: `AUTODOM_REC_${type}`, ...more })));
  return { send, seen, canvas, track, tabs, access };
}

test("start, status and stop reply as the offscreen recorder does, and start says there is no sound", async () => {
  const { send, seen, canvas, track } = load();
  assert.deepEqual(await send("STATUS"), { ok: true, recording: false, sizeBytes: 0, durationMs: 0, mimeType: null, heldBytes: 0, lastObjectUrl: null });
  const started = await send("START", { tabId: 7, mimeType: "video/webm;codecs=vp9,opus", videoBitsPerSecond: 1000 });
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(started.mimeType, "video/webm");
  assert.match(started.note, /no sound/);
  const [recorder] = seen.recorders;
  assert.deepEqual(plain(recorder.options), { mimeType: "video/webm", videoBitsPerSecond: 1000 });
  assert.equal(recorder.slice, 1000);
  assert.deepEqual([canvas.width, canvas.height], [800, 600], "VP8 wants even sides");
  assert.equal(seen.captured[0].tabId, 7);
  assert.equal(seen.awake.size, 1, "the background page may not be suspended meanwhile");
  await tick(30);
  assert.ok(seen.frames > 2, `${seen.frames} pictures`);
  recorder.ondataavailable({ data: { size: 60 } });
  const status = await send("STATUS");
  assert.equal(status.recording, true);
  assert.equal(status.sizeBytes, 60);
  assert.equal((await send("START", { tabId: 7 })).error, "recorder already running");
  const stopped = await send("STOP");
  assert.ok(stopped.durationMs > 0);
  delete stopped.durationMs;
  assert.deepEqual(stopped, { ok: true, mimeType: "video/webm", sizeBytes: 60, objectUrl: "blob:rec" });
  assert.equal(track.stopped, true);
  assert.deepEqual(seen.changes, [7, null], "who shows it to the user is told");
  const { frames } = seen;
  await tick(20);
  assert.equal(seen.frames, frames, "no more pictures");
  assert.equal(seen.awake.size, 1, "awake while it holds the file");
  assert.equal((await send("STATUS")).heldBytes, 60);
  assert.deepEqual(await send("RELEASE"), { ok: true, freedBytes: 60 });
  assert.deepEqual(seen.revoked, ["blob:rec"]);
  assert.equal(seen.awake.size, 0);
  assert.equal((await send("STOP")).error, "no active recording");
});

test("the size cap stops it, and stop then gives that result", async () => {
  const { send, seen } = load();
  await send("START", { tabId: 7, maxBytes: 100 });
  seen.recorders[0].ondataavailable({ data: { size: 60 } });
  seen.recorders[0].ondataavailable({ data: { size: 60 } });
  await tick();
  assert.equal((await send("STATUS")).recording, false);
  const stopped = await send("STOP");
  assert.equal(stopped.stopReason, "size cap");
  assert.equal(stopped.sizeBytes, 120);
});

test("the time cap stops it", async () => {
  const { send } = load();
  await send("START", { tabId: 7, maxDurationSec: 1 }); // 40 ms here
  await tick(80);
  assert.equal((await send("STOP")).stopReason, "duration cap");
});

test("a tab that is closed ends the recording and keeps what there is", async () => {
  const { send, seen, tabs } = load({ capture: async (n) => { if (n > 2) throw new Error("Invalid tab ID: 7"); return "data:image/jpeg;base64,AAAA"; } });
  await send("START", { tabId: 7 });
  seen.recorders[0].ondataavailable({ data: { size: 9 } });
  tabs.length = 0;
  await tick(40);
  const stopped = await send("STOP");
  assert.equal(stopped.ok, true);
  assert.equal(stopped.stopReason, "tab closed");
  assert.equal(stopped.sizeBytes, 9);
});

test("access taken away ends it with the reason; one picture that fails does not", async () => {
  const { send, seen, access } = load({ capture: async (n) => { if (n === 3) throw new Error("the page is loading"); return "data:image/jpeg;base64,AAAA"; } });
  await send("START", { tabId: 7 });
  await tick(30);
  assert.equal((await send("STATUS")).recording, true);
  assert.ok(seen.captured.length > 3);
  access.origins = ["https://crm.test/*"];
  await tick(30);
  const stopped = await send("STOP");
  assert.equal(stopped.stopReason, "error");
  assert.match(stopped.recorderError, /^AutoDOM has access to some websites only, and Firefox lets it take a picture of a tab or record one only with access to all of them\. Open/);
  assert.deepEqual(seen.changes, [7, null]);
  assert.match((await send("START", { tabId: 7 })).error, /^AutoDOM has access to some websites only/);
});

test("a tab that gives no first picture is not recorded, and nothing is left running", async () => {
  for (const capture of [() => new Promise(() => {}), async () => { throw new Error("nothing to see"); }]) {
    const { send, seen } = load({ capture });
    const started = await send("START", { tabId: 7 });
    assert.equal(started.ok, false);
    assert.match(started.error, /could not make a picture of the tab|nothing to see/);
    assert.equal(seen.awake.size, 0);
    assert.equal((await send("STATUS")).recording, false);
  }
  assert.equal((await load().send("START", {})).error, "missing tabId");
});

// ─── Under the worker ────────────────────────────────────────

test("on Firefox the tools reach that recorder, with no permission to ask for", async () => {
  const sw = await ready({ gecko: true });
  const asked = [];
  sw.ctx.AutoDOMFirefoxRecorder = async (message) => (asked.push(plain(message)), { ok: true, recording: false });
  const call = (tool, params = {}) => sw.run(`TOOL_HANDLERS.get(${JSON.stringify(tool)})(${JSON.stringify(params)}, { tabId: 1, clientId: "codex", origin: "bridge" })`);
  await call("tab_recording_start", { maxDurationSec: 5, maxBytes: 1000 });
  await call("tab_recording_status");
  await call("tab_recording_stop");
  assert.deepEqual(asked, [
    { type: "AUTODOM_REC_START", tabId: 1, mimeType: "video/webm;codecs=vp9,opus", videoBitsPerSecond: 2500000, maxDurationSec: 5, maxBytes: 1000 },
    { type: "AUTODOM_REC_STATUS" },
    { type: "AUTODOM_REC_STOP" },
  ]);
  await sw.tool("finish_session", {});
  assert.deepEqual(asked.at(-1), { type: "AUTODOM_REC_RELEASE" });
});

// ─── The user sees that a tab is recorded ────────────────────

async function recording(page = {}) {
  const icon = { text: "", title: "AutoDOM", color: null, ...page.icon };
  const told = [];
  const sw = await ready({
    gecko: true,
    ...page,
    setup(chrome) {
      chrome.action = {
        onClicked: event(),
        getTitle: async () => icon.title,
        setTitle: ({ title }) => (icon.title = title),
        setBadgeText: ({ text }) => (icon.text = text),
        setBadgeBackgroundColor: ({ color }) => (icon.color = color),
      };
      chrome.notifications = { create() {}, clear() {}, onClicked: event() };
    },
    tabMessage: (tabId, message) => message.type === "AUTODOM_RECORDING" && told.push([tabId, message.on]),
  });
  const change = async (tabId) => (sw.run(`AutoDOMFirefoxRecorder.onChange(${tabId})`), await tick(10));
  const ask = async (confirmId) => {
    sw.ctx.__msg = { type: "APPROVAL_REQUEST", clientId: "c1", confirmId, tool: "navigate", domain: "a.test", expiresAt: Date.now() + 60000 };
    await sw.run("_WS_CONN_MESSAGE_HANDLERS[__msg.type](__msg)");
    await tick(10);
  };
  const answer = async (confirmId) => (await sw.run(`_approvals.remove({ clientId: "c1", confirmId: ${confirmId} })`), await tick(10));
  return { sw, icon, told, change, ask, answer };
}

test("a waiting approval wins the badge, in whatever order the browser answers", async () => {
  // Two draws overlap, with two reads each at most. Each read is quick or slow: all 16 ways.
  const ways = Array.from({ length: 16 }, (_, n) => [0, 1, 2, 3].map((bit) => ((n >> bit) & 1 ? 40 : 1)));
  await Promise.all(ways.flatMap((delays) => ["recording", "approval"].map(async (first) => {
    const { sw, icon, ask, answer } = await recording();
    let turn = 0;
    const late = (fn) => async (...args) => {
      const value = await fn(...args); // what was true when it was asked
      await tick(delays[turn++] ?? 1);
      return value;
    };
    sw.chrome.storage.local.get = late(sw.chrome.storage.local.get);
    sw.chrome.tabs.get = late(sw.chrome.tabs.get);
    const what = `${first} first, ${delays}`;
    const record = (tabId) => sw.run(`void AutoDOMFirefoxRecorder.onChange(${tabId})`);
    // The second begins while the reads of the first are on their way.
    if (first === "recording") record(1), await tick(3);
    const asked = ask(1);
    if (first === "approval") await tick(3), record(1);
    await asked;
    await tick(200);
    assert.deepEqual([icon.text, icon.title], ["1", 'AutoDOM is recording the tab "Lead". 1 action waits for your approval'], what);
    turn = 0;
    const answered = answer(1);
    await tick(3);
    record(null);
    await answered;
    await tick(200);
    assert.deepEqual([icon.text, icon.title], ["", "AutoDOM"], `${what}, both over`);
  })));
});

test("a page that changes its title all the time does not hold the badge back", async () => {
  const { sw, icon, change, ask } = await recording();
  await change(1);
  const slow = sw.chrome.tabs.get;
  sw.chrome.tabs.get = async (id) => (await tick(20), slow(id));
  const restless = setInterval(() => sw.chrome.tabs.onUpdated.fire(1, { title: "x" }, { ...sw.tabs.get(1) }), 5);
  try {
    await ask(1);
    await tick(100);
    assert.equal(icon.text, "1");
  } finally {
    clearInterval(restless);
  }
});

test("the title is made from what is true now: an update found while recording is not lost", async () => {
  const local = {};
  const { sw, icon, change } = await recording({ local });
  await change(1);
  local.pendingUpdate = { version: "9.9.9" };
  await sw.run("_drawBadge()");
  assert.match(icon.title, /recording/);
  await change(null);
  assert.deepEqual([icon.text, icon.title], ["•", "AutoDOM — update to v9.9.9 ready (click)"]);
  delete local.pendingUpdate;
  local.availableUpdate = { version: "?" };
  await sw.run("_drawBadge()");
  assert.equal(icon.title, "AutoDOM — update found (open settings to update)");
  delete local.availableUpdate;
  await sw.run("_drawBadge()");
  assert.deepEqual([icon.text, icon.title], ["", "AutoDOM"]);
});

test("a background page that starts again takes the signs of the recording it lost away", async () => {
  const lost = await recording({ icon: { text: "REC", title: 'AutoDOM is recording the tab "Lead"' } });
  await tick(20);
  assert.deepEqual([lost.icon.text, lost.icon.title], ["", "AutoDOM"]);
  assert.deepEqual(lost.told, [[1, false]]);
  // Nothing was recorded: no page hears from it.
  const quiet = await recording();
  await tick(20);
  assert.deepEqual(quiet.told, []);
});

test("while a tab is recorded the toolbar icon and the page say so, and a waiting approval keeps its number", async () => {
  const { sw, icon, told, change, ask } = await recording();
  await change(1);
  assert.deepEqual([icon.text, icon.title], ["REC", 'AutoDOM is recording the tab "Lead"']);
  assert.deepEqual(told.splice(0), [[1, true]]);
  await ask(1);
  assert.deepEqual([icon.text, icon.title], ["1", 'AutoDOM is recording the tab "Lead". 1 action waits for your approval']);
  await ask(2);
  assert.deepEqual([icon.text, icon.title], ["2", 'AutoDOM is recording the tab "Lead". 2 actions wait for your approval']);
  // The page it goes to next gets the sign too, and the title follows.
  sw.tabs.get(1).title = "Next";
  sw.chrome.tabs.onUpdated.fire(1, { status: "complete" }, { ...sw.tabs.get(1) });
  await tick(10);
  assert.match(icon.title, /recording the tab "Next"/);
  assert.deepEqual(told.splice(0), [[1, true]]);
  await change(null);
  assert.deepEqual([icon.text, icon.title], ["2", "AutoDOM"]);
  // One that ends at once leaves nothing behind.
  sw.run("AutoDOMFirefoxRecorder.onChange(1); AutoDOMFirefoxRecorder.onChange(null)");
  await tick(10);
  assert.equal(icon.text, "2");
  assert.doesNotMatch(icon.title, /recording/);
  told.length = 0;
  await change(1);
  told.length = 0;
  await change(null);
  assert.equal(icon.text, "2");
  assert.doesNotMatch(icon.title, /recording/);
  assert.deepEqual(told, [[1, false]]);
});

test("a session that ends while a recording runs leaves it running and names it", async () => {
  const { sw, change } = await recording();
  await change(1);
  const { result } = await sw.tool("finish_session", {});
  assert.equal(result.finished, true);
  assert.deepEqual(plain(result.stillRecording), { tabId: 1, title: "Lead", url: "https://crm.test/lead/7" });
  assert.match(result.note, /recording .*goes on.*AutoDOM's panel/i);
  // The session held that tab. Of one it did not hold it learns no more than that; of its own no secret.
  sw.tabs.get(1).url = "https://crm.test/lead/7?access_token=s3cret-value-1234567890";
  const again = (await sw.tool("finish_session", {})).result;
  assert.deepEqual(plain(again.stillRecording), { tabId: 1 });
  const held = await sw.run(`_nameRecording({}, "codex", true)`);
  assert.equal(held.stillRecording.title, "Lead");
  assert.match(held.stillRecording.url, /^https:\/\/crm\.test\/lead\/7/);
  assert.doesNotMatch(held.stillRecording.url, /s3cret/);
  // What the session's end has to say itself stays.
  const both = await sw.run(`_nameRecording({ finished: true, leftOpen: [9], note: "Left open: tab 9." })`);
  assert.match(both.note, /^Left open: tab 9\. The recording of this tab goes on/);
  await change(null);
  assert.equal("stillRecording" in (await sw.tool("finish_session", {})).result, false);
});
