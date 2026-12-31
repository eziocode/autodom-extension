// tab-size.js: one CDP capture per tab at a time, ended by Chrome and not by
// a timer. Chrome repaints the live tab for a clipped capture and puts back
// the state it found; a capture that starts before the last one ended finds
// the changed state, and the tab stays that way.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(resolve(here, "../extension/background/tab-size.js"), "utf8");
const plain = (v) => JSON.parse(JSON.stringify(v));
const tick = () => new Promise((r) => setTimeout(r, 0));
const CAPTURE = "Page.captureScreenshot";
const CLEAR = "Emulation.clearDeviceMetricsOverride";
const SHOT = { format: "jpeg", quality: 40, timeoutMs: 1000 };
const FULL = { ...SHOT, fullPage: { width: 1000, height: 3000, scale: 0.5 } };

// Captures stay pending until the test ends them; everything else answers at once.
function setup(saved = {}, refuse = () => null, more = {}) {
  const ctx = { setTimeout, clearTimeout, console };
  ctx.globalThis = ctx;
  vm.runInNewContext(src, ctx);
  const sent = [];
  const pending = [];
  const send = (tabId, method, params) => {
    sent.push([tabId, method, plain(params ?? null)]);
    if (refuse(method)) return Promise.reject(new Error(refuse(method)));
    if (method !== CAPTURE) return Promise.resolve({});
    return new Promise((ok, fail) => pending.push({ ok: () => ok({ data: "IMG" }), fail: (m) => fail(new Error(m)) }));
  };
  const holds = [];
  const store = {
    get: async (key) => (key in saved ? { [key]: plain(saved[key]) } : {}),
    set: async (o) => void Object.assign(saved, plain(o)),
  };
  const size = ctx.AutoDOMTabSize.make({ send, store, hold: (id) => holds.push(["hold", id]), release: (id) => holds.push(["release", id]), ...more });
  return { size, sent, saved, holds, pending, captures: () => sent.filter((s) => s[1] === CAPTURE), methods: () => sent.map((s) => s[1]) };
}
const code = (c) => (err) => err.code === c;

test("where a picture does not change the tab's size, none is set again after it", async () => {
  for (const repaints of [true, false]) {
    const t = setup({}, () => null, { repaints });
    await t.size.setSize(1, "a", { width: 400, height: 500 });
    t.sent.length = 0;
    const shot = t.size.capture(1, FULL);
    await tick();
    t.pending[0].ok();
    await shot;
    assert.equal(t.sent.length, repaints ? 2 : 1, `${repaints}`);
  }
});

test("a viewport capture sends no clip, so the live tab is never rescaled", async () => {
  const t = setup();
  const shot = t.size.capture(1, SHOT);
  await tick();
  assert.deepEqual(t.sent, [[1, CAPTURE, { format: "jpeg", quality: 40, fromSurface: true }]]);
  t.pending[0].ok();
  assert.equal((await shot).data, "IMG");
  assert.deepEqual(t.methods(), [CAPTURE], "nothing was changed, so nothing is restored");
});

test("a second capture starts only after Chrome ended the first, even past its timeout", async () => {
  const t = setup();
  await assert.rejects(t.size.capture(1, { ...SHOT, timeoutMs: 20 }), code("CAPTURE_TIMEOUT"));
  const second = t.size.capture(1, SHOT);
  await tick();
  assert.equal(t.captures().length, 1);
  t.pending[0].ok();
  await tick();
  assert.equal(t.captures().length, 2);
  t.pending[1].ok();
  await second;
});

test("a capture Chrome failed frees the tab and reports the failure", async () => {
  const t = setup();
  const first = t.size.capture(1, SHOT);
  const second = t.size.capture(1, SHOT);
  await tick();
  t.pending[0].fail("Target closed");
  await assert.rejects(first, /Target closed/);
  await tick();
  t.pending[1].ok();
  assert.equal((await second).data, "IMG");
});

test("skipIfBusy rejects at once while Chrome is still capturing", async () => {
  const t = setup();
  await assert.rejects(t.size.capture(1, { ...SHOT, timeoutMs: 10 }), code("CAPTURE_TIMEOUT"));
  await assert.rejects(t.size.capture(1, { ...SHOT, skipIfBusy: true }), code("CAPTURE_BUSY"));
  assert.equal(t.captures().length, 1);
});

test("waiting for the tab counts against timeoutMs, and a call that gave up never captures", async () => {
  const t = setup();
  const first = t.size.capture(1, SHOT);
  await assert.rejects(t.size.capture(1, { ...SHOT, timeoutMs: 20 }), code("CAPTURE_TIMEOUT"));
  t.pending[0].ok();
  await first;
  await tick();
  assert.equal(t.captures().length, 1);
});

test("tabs do not wait for each other", async () => {
  const t = setup();
  t.size.capture(1, SHOT).catch(() => {});
  t.size.capture(2, SHOT).catch(() => {});
  await tick();
  assert.deepEqual(t.captures().map((c) => c[0]), [1, 2]);
});

test("a full-page capture is clipped to the page and restores the size, success or failure", async () => {
  for (const end of ["ok", "fail"]) {
    const t = setup();
    const shot = t.size.capture(1, FULL);
    await tick();
    assert.deepEqual(t.sent[0][2], {
      format: "jpeg", quality: 40, fromSurface: true,
      captureBeyondViewport: true, clip: { x: 0, y: 0, width: 1000, height: 3000, scale: 0.5 },
    });
    t.pending[0][end]("no surface");
    await shot.catch(() => {});
    assert.deepEqual(t.methods(), [CAPTURE, CLEAR], end);
  }
});

test("a full-page capture that timed out is restored once Chrome ends it, before the next capture", async () => {
  const t = setup();
  await assert.rejects(t.size.capture(1, { ...FULL, timeoutMs: 20 }), code("CAPTURE_TIMEOUT"));
  t.size.capture(1, SHOT).catch(() => {});
  await tick();
  assert.deepEqual(t.methods(), [CAPTURE]);
  t.pending[0].ok();
  await tick();
  await tick();
  assert.deepEqual(t.methods(), [CAPTURE, CLEAR, CAPTURE]);
});

test("forget() ends the running and waiting captures, and the tab works again afterwards", async () => {
  const t = setup();
  const first = t.size.capture(1, SHOT);
  const waiting = t.size.capture(1, SHOT);
  await tick();
  t.size.forget(1);
  await assert.rejects(first, code("CAPTURE_DETACHED"));
  await assert.rejects(waiting, code("CAPTURE_DETACHED"));
  const next = t.size.capture(1, SHOT);
  await tick();
  assert.equal(t.captures().length, 2);
  t.pending[1].ok();
  assert.equal((await next).data, "IMG");
});

test("settled() is true when the tab is idle, false when Chrome is still busy after maxMs", async () => {
  const t = setup();
  assert.equal(await t.size.settled(1, 10), true);
  t.size.capture(1, SHOT).catch(() => {});
  await tick();
  assert.equal(await t.size.settled(1, 20), false);
  const later = t.size.settled(1, 1000);
  t.pending[0].ok();
  assert.equal(await later, true);
});

const SET = "Emulation.setDeviceMetricsOverride";
const S800 = { width: 800, height: 600 };
const SENT_800 = { width: 800, height: 600, deviceScaleFactor: 0, mobile: false };

test("an explicit size keeps the screen's own density and holds the debugger until it is reset", async () => {
  const t = setup();
  await t.size.setSize(1, "a", S800);
  assert.deepEqual(t.sent, [[1, SET, SENT_800]]);
  assert.deepEqual(t.holds, [["hold", 1]]);
  await t.size.resetSize(1);
  assert.equal(t.sent.at(-1)[1], CLEAR);
  assert.deepEqual(t.holds, [["hold", 1], ["release", 1]]);
});

test("resetting a tab that was never sized sends nothing", async () => {
  const t = setup();
  await t.size.resetSize(1);
  assert.deepEqual(t.sent, []);
});

test("a size Chrome refused is not remembered", async () => {
  const t = setup({}, (method) => method === SET && "Width and height values must be positive");
  await assert.rejects(t.size.setSize(1, "a", { width: -1, height: 600 }), /must be positive/);
  assert.deepEqual(plain(await t.size.releaseClient("a")), []);
  assert.deepEqual(t.holds, [["hold", 1], ["release", 1]]);
});

test("a full-page capture puts an explicit 800x600 back, not the real size", async () => {
  const t = setup();
  await t.size.setSize(1, "a", S800);
  const shot = t.size.capture(1, FULL);
  await tick();
  t.pending[0].ok();
  await shot;
  assert.deepEqual(t.sent.at(-1), [1, SET, SENT_800]);
});

test("releaseClient resets that client's tabs only", async () => {
  const t = setup();
  await t.size.setSize(1, "a", S800);
  await t.size.setSize(2, "b", S800);
  assert.deepEqual(plain(await t.size.releaseClient("a")), [1]);
  assert.deepEqual(t.sent.filter((s) => s[1] === CLEAR).map((s) => s[0]), [1]);
  assert.deepEqual(plain(await t.size.releaseClient("b")), [2]);
});

test("after a worker restart, releaseClient still resets the recorded tab", async () => {
  const before = setup();
  await before.size.setSize(1, "a", S800);
  const after = setup(before.saved);
  assert.deepEqual(plain(await after.size.releaseClient("a")), [1]);
  assert.deepEqual(after.methods(), [CLEAR]);
  assert.deepEqual(plain(await setup(before.saved).size.releaseClient("a")), [], "and the record is gone");
});

test("a size asked for during a full-page capture is the one that stays", async () => {
  const t = setup();
  const shot = t.size.capture(1, FULL);
  await tick();
  const sized = t.size.setSize(1, "a", S800);
  t.pending[0].ok();
  await Promise.all([shot, sized]);
  assert.deepEqual(t.sent.at(-1), [1, SET, SENT_800]);
});

test("a tab that lost its debugger has lost its size: nothing is left to reset", async () => {
  const t = setup();
  await t.size.setSize(1, "a", S800);
  t.size.forget(1);
  assert.deepEqual(plain(await t.size.releaseClient("a")), []);
});

test("beforeDetach waits for a running capture, and restores one that does not end", async () => {
  const t = setup();
  t.size.capture(1, FULL).catch(() => {});
  await tick();
  const ready = t.size.beforeDetach(1, 1000);
  t.pending[0].ok();
  await ready;
  assert.deepEqual(t.methods(), [CAPTURE, CLEAR]);

  const stuck = setup();
  stuck.size.capture(1, FULL).catch(() => {});
  await tick();
  await stuck.size.beforeDetach(1, 20);
  assert.deepEqual(stuck.methods(), [CAPTURE, CLEAR]);

  const idle = setup();
  await idle.size.beforeDetach(1, 20);
  assert.deepEqual(idle.methods(), []);
});

test("after a worker restart the debugger is held again for a recorded size, and its session is known", async () => {
  const before = setup();
  await before.size.setSize(1, "a", S800);
  const after = setup(before.saved);
  await after.size.ready;
  assert.deepEqual(after.holds, [["hold", 1]]);
  assert.deepEqual(plain(after.size.clients()), ["a"]);
  await after.size.resetSize(1);
  assert.deepEqual(plain(after.size.clients()), []);
});

test("a size set again while the old one is being reset keeps its hold on the debugger", async () => {
  const t = setup();
  await t.size.setSize(1, "a", { width: 800, height: 600 });
  t.size.capture(1, SHOT).catch(() => {});
  await tick();
  const resetting = t.size.resetSize(1);
  const setting = t.size.setSize(1, "b", { width: 500, height: 400 });
  await tick();
  t.pending[0].ok();
  await Promise.all([resetting, setting]);
  assert.deepEqual(plain(t.size.clients()), ["b"]);
  assert.equal(t.holds.at(-1)[0], "hold", JSON.stringify(t.holds));
});

test("a clip is refused where it would repaint the live tab, and used where it does not", async () => {
  const clip = { x: 0, y: 40, width: 1000, height: 500, scale: 0.5 };
  const t = setup();
  await assert.rejects(t.size.capture(1, { ...SHOT, clip }), /would repaint the live tab/);
  assert.deepEqual(t.sent, []);
  const firefox = setup({}, () => null, { repaints: false });
  const shots = [firefox.size.capture(1, { ...SHOT, clip }), firefox.size.capture(1, FULL)];
  await tick();
  assert.deepEqual(firefox.captures()[0][2], { format: "jpeg", quality: 40, fromSurface: true, clip });
  firefox.pending[0].ok();
  await tick();
  firefox.pending[1].ok();
  await Promise.all(shots);
  assert.deepEqual(firefox.methods(), [CAPTURE, CAPTURE], "nothing was changed, so nothing is restored");
});
