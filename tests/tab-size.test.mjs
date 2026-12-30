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
function setup() {
  const ctx = { setTimeout, clearTimeout, console };
  ctx.globalThis = ctx;
  vm.runInNewContext(src, ctx);
  const sent = [];
  const pending = [];
  const send = (tabId, method, params) => {
    sent.push([tabId, method, plain(params ?? null)]);
    if (method !== CAPTURE) return Promise.resolve({});
    return new Promise((ok, fail) => pending.push({ ok: () => ok({ data: "IMG" }), fail: (m) => fail(new Error(m)) }));
  };
  const size = ctx.AutoDOMTabSize.make({ send });
  return { size, sent, pending, captures: () => sent.filter((s) => s[1] === CAPTURE), methods: () => sent.map((s) => s[1]) };
}
const code = (c) => (err) => err.code === c;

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
