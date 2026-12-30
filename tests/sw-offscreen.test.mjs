// The one offscreen document of the extension, made by the worker for the keepalive and for
// the tab recorder: who asks first makes it, and the first message waits until it listens.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadSw } from "./helpers/sw-harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Chrome's document: it takes loadMs to come, there is only one, and it hears nothing before that.
function browser({ loadMs = 30, begun = false } = {}) {
  const seen = { created: 0, closed: 0, heard: [] };
  let state = null; // "loading" | "ready"
  const load = async () => {
    state = "loading";
    await sleep(loadMs);
    if (state === "loading") state = "ready";
  };
  const sw = loadSw({
    setup(chrome) {
      chrome.offscreen = {
        Reason: { USER_MEDIA: "USER_MEDIA", WORKERS: "WORKERS" },
        async createDocument() {
          if (state) throw new Error("Only a single offscreen document may be created.");
          seen.created++;
          await load();
        },
        async closeDocument() {
          if (state !== "ready") throw new Error("No current offscreen document.");
          seen.closed++;
          state = null;
        },
      };
      chrome.runtime.sendMessage = (message, reply) => {
        if (!message.__autodom_recorder) return Promise.resolve();
        const there = state === "ready";
        if (there) seen.heard.push(message.type);
        setTimeout(() => {
          chrome.runtime.lastError = there ? undefined : { message: "The message port closed before a response was received." };
          reply?.(there ? { ok: true, recording: false } : undefined);
          chrome.runtime.lastError = undefined;
        }, 1);
      };
    },
  });
  sw.ctx.clients = { matchAll: async () => (state ? [{ url: sw.run('chrome.runtime.getURL("offscreen.html")') }] : []) };
  if (begun) void load();
  return { sw, seen };
}
const START = '_sendToOffscreenRecorder({ type: "AUTODOM_REC_START" })';

test("the first start works while the keepalive page is still being made, and makes no second one", async () => {
  const { sw, seen } = browser();
  void sw.run('_ensureOffscreenKeepalive("t")');
  await sleep(5);
  assert.equal((await sw.run(START)).ok, true);
  assert.deepEqual([seen.created, seen.closed, seen.heard.at(-1)], [1, 0, "AUTODOM_REC_START"]);
});

test("two that ask at once share the page", async () => {
  const { sw, seen } = browser();
  const [a, kept, b] = await Promise.all([sw.run(START), sw.run('_ensureOffscreenKeepalive("t")'), sw.run(START)]);
  assert.deepEqual([a.ok, kept, b.ok, seen.created, seen.closed], [true, true, true, 1, 0]);
});

test("a page that a stopped worker had begun is waited for, not closed", async () => {
  const { sw, seen } = browser({ begun: true, loadMs: 150 });
  assert.equal((await sw.run(START)).ok, true);
  assert.equal(seen.closed, 0);
  assert.equal(seen.heard.filter((type) => type === "AUTODOM_REC_START").length, 1);
});

test("after the idle page was closed a start makes a new one", async () => {
  const { sw, seen } = browser();
  assert.equal((await sw.run(START)).ok, true);
  await sw.run('_closeOffscreenKeepalive("idle")');
  assert.equal((await sw.run(START)).ok, true);
  assert.equal(seen.closed, 1);
});

test("the idle page is not closed under a start", async () => {
  const { sw, seen } = browser();
  await sw.run("_bridgeActivityLoaded");
  await sw.run('_ensureOffscreenKeepalive("t")');
  sw.run("isConnected = false; _lastBridgeActivityAt = Date.now() - OFFSCREEN_IDLE_CLOSE_MS - 1");
  const start = sw.run(START);
  await sw.run('_syncOffscreenKeepalive("t")');
  assert.equal((await start).ok, true);
  assert.equal(seen.closed, 0);
});
