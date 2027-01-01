// The requests a tab has open (request-watch.js), and wait_for_network_idle on top of it.
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { event, ready } from "./helpers/sw-harness.mjs";

const NAMES = ["onBeforeRequest", "onBeforeRedirect", "onResponseStarted", "onCompleted", "onErrorOccurred"];

// quiet: what the page says about finished requests.
async function load({ quiet = () => true } = {}) {
  const webRequest = Object.fromEntries(NAMES.map((name) => [name, event()]));
  // tab-guard.js asks for pages only, and the browser tells it of nothing else.
  const { addListener } = webRequest.onBeforeRequest;
  webRequest.onBeforeRequest.addListener = (fn, filter) => {
    if (filter?.types?.join() !== "main_frame") addListener.call(webRequest.onBeforeRequest, fn, filter);
  };
  const sw = await ready({ setup: (chrome) => (chrome.webRequest = webRequest) });
  const run = sw.chrome.scripting.executeScript;
  sw.chrome.scripting.executeScript = async (call) => (call.func.name === "_pageNetworkQuiet" ? [{ result: quiet() }] : run(call));
  let ids = 0;
  const begin = (path, { type = "xmlhttprequest", tabId = 1, method = "GET" } = {}) => {
    const d = { requestId: String(++ids), url: `https://crm.test${path}`, type, tabId, method };
    // The stub ignores the filter; the browser would not.
    if (tabId === 1) webRequest.onBeforeRequest.fire(d);
    return {
      responds: (contentType) => webRequest.onResponseStarted.fire({ ...d, responseHeaders: [{ name: "Content-Type", value: contentType }] }),
      redirects: () => webRequest.onBeforeRedirect.fire({ ...d, statusCode: 302 }),
      again: () => webRequest.onBeforeRequest.fire(d),
      ends: () => webRequest.onCompleted.fire(d),
      fails: () => webRequest.onErrorOccurred.fire(d),
    };
  };
  const idle = (params = {}) => sw.tool("wait_for_network_idle", { idleTime: 100, timeout: 1500, ...params });
  return { sw, webRequest, begin, idle };
}
const after = (ms, fn) => setTimeout(fn, ms);

test("waits for a request that began before the call, then for the quiet time", async () => {
  for (const how of ["ends", "fails"]) {
    const { begin, idle } = await load();
    const request = begin("/slow");
    after(300, request[how]);
    const { result, ms } = await idle();
    assert.equal(result.success, true, JSON.stringify(result));
    assert.ok(ms >= 390, `${how}: it returned after ${ms} ms`);
    assert.equal(result.note, undefined);
  }
});

test("a request that starts while another runs is waited for too", async () => {
  const { begin, idle } = await load();
  const first = begin("/one");
  after(150, () => {
    const second = begin("/two");
    first.ends();
    after(200, second.ends);
  });
  const { result, ms } = await idle();
  assert.equal(result.success, true);
  assert.ok(ms >= 440, `it returned after ${ms} ms`);
});

test("a redirect: the request goes on under the same ID, or a service worker has answered it", async () => {
  const { sw, begin } = await load();
  const running = () => sw.run("AutoDOMRequests.look(1, { endlessAfterMs: 5000 }).running.length");
  const request = begin("/old");
  request.redirects();
  request.again();
  assert.equal(running(), 1);
  request.ends();
  assert.equal(running(), 0);
  begin("/from-worker").redirects();
  assert.equal(running(), 0);
});

test("time is up: the error names what still runs, without its query", async () => {
  const { begin, idle } = await load();
  begin("/save?token=secret", { method: "POST" });
  const { result } = await idle({ timeout: 400 });
  assert.equal(result.success, false);
  assert.match(result.error, /^Network did not become idle within 400ms: 1 request still running: POST https:\/\/crm\.test\/save \(0\.\d s\)$/);
});

test("connections that never end do not hold it up, and the reply gives the rule", async () => {
  const { begin, idle } = await load();
  const stream = begin("/events");
  stream.responds("text/event-stream; charset=utf-8");
  begin("/clip.webm", { type: "media" });
  begin("/socket", { type: "websocket" });
  begin("/hit", { type: "ping" });
  const { result, ms } = await idle();
  assert.equal(result.success, true, JSON.stringify(result));
  assert.ok(ms < 800, `it took ${ms} ms`);
  assert.match(result.note, /2 requests .*GET https:\/\/crm\.test\/events.*\/clip\.webm.*[Ee]vent streams.*longer than 5 s/s);
});

test("a request open for longer than the limit counts as one that never ends", async () => {
  const { sw, begin } = await load();
  begin("/save", { method: "POST" });
  const look = (ms) => sw.run(`(({ running, endless }) => [running.length, endless.length])(AutoDOMRequests.look(1, { endlessAfterMs: ${ms} }))`);
  assert.deepEqual([...look(5000)], [1, 0]);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual([...look(20)], [0, 1]);
});

test("a short timeout: a long poll that has just begun does not hold it up to the end", async () => {
  const { begin, idle } = await load();
  begin("/poll");
  const { result, ms } = await idle({ timeout: 3000 });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.ok(ms >= 2240 && ms < 3000, `it took ${ms} ms`);
  assert.match(result.note, /GET https:\/\/crm\.test\/poll .*no answer for longer than 2\.3 s/s);
});

test("a very short timeout: a GET counts as a long poll only after 2 s", async () => {
  const { begin, idle } = await load();
  begin("/list");
  const early = (await idle({ timeout: 1000 })).result;
  assert.equal(early.success, false, JSON.stringify(early));
  assert.match(early.error, /within 1000ms: 1 request still running: GET https:\/\/crm\.test\/list/);
  // Now it is that old.
  const { result, ms } = await idle({ timeout: 1500 });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.ok(ms >= 900 && ms < 1500, `it took ${ms} ms`);
  assert.match(result.note, /no answer for longer than 2 s/);
});

test("a short timeout: what does not look like a long poll is still waited for", async () => {
  for (const [what, start] of [
    ["a save", (begin) => begin("/save", { method: "POST" })],
    ["a script", (begin) => begin("/app.js", { type: "script" })],
    ["a download that has begun", (begin) => begin("/report").responds("application/json")],
  ]) {
    const { begin, idle } = await load();
    start(begin);
    const { result } = await idle({ timeout: 400 });
    assert.equal(result.success, false, what);
    assert.match(result.error, /1 request still running/, what);
  }
});

test("what the page says about finished requests still counts", async () => {
  let asked = 0;
  const { idle } = await load({ quiet: () => ++asked > 2 });
  assert.equal((await idle()).result.success, true);
  assert.equal(asked, 3);
  const never = await load({ quiet: () => new Promise((r) => setTimeout(r, 100, false)) });
  assert.equal((await never.idle({ timeout: 300 })).result.success, false);
});

test("a tab is watched from its first use until it is closed or given back, 20 at most", async () => {
  const { sw, webRequest } = await load();
  const listeners = () => NAMES.map((name) => webRequest[name].listeners.length);
  const before = listeners();
  assert.ok(before.every((n) => n >= 1), "tab 1 is not watched");
  sw.run("AutoDOMRequests.track(1)");
  assert.deepEqual(listeners(), before, "watched twice");
  sw.run("for (let id = 100; id < 130; id++) AutoDOMRequests.track(id)");
  assert.deepEqual(listeners(), before.map((n) => n + 19));
  sw.chrome.tabs.onRemoved.fire(129, {});
  assert.deepEqual(listeners(), before.map((n) => n + 18));
});

test("a tab that is being waited for stays watched, however many others come", async () => {
  const { sw, webRequest, begin, idle } = await load();
  const before = webRequest.onCompleted.listeners.length;
  const request = begin("/slow");
  after(100, () => sw.run("for (let id = 100; id < 130; id++) AutoDOMRequests.track(id)"));
  after(400, request.ends);
  const { result, ms } = await idle();
  assert.equal(result.success, true, JSON.stringify(result));
  assert.ok(ms >= 490, `it returned after ${ms} ms`);
  // Afterwards it goes like the others.
  sw.run("for (let id = 200; id < 220; id++) AutoDOMRequests.track(id)");
  assert.equal(sw.run("AutoDOMRequests.look(1, { endlessAfterMs: 5000 }).watched"), false);
  assert.equal(webRequest.onCompleted.listeners.length, before + 19);
});

test("a tab that is given back or closed meanwhile is not called idle", async () => {
  const { sw, begin, idle } = await load();
  begin("/slow");
  after(100, () => sw.run("AutoDOMRequests.untrack(1)"));
  const { result, ms } = await idle();
  assert.equal(result.success, false);
  assert.match(result.error, /no longer watch/);
  assert.ok(ms < 1000, `it took ${ms} ms`);
});

test("in the page: its own request counts, so a page that has just come is not idle yet", async () => {
  const sw = await load();
  let now = 1520;
  const performance = { now: () => now, getEntriesByType: (type) => (type === "navigation" ? [{ responseEnd: 1500 }] : []) };
  const quiet = (idle) => vm.runInNewContext(`(${sw.sw.run("_pageNetworkQuiet.toString()")})(${idle}, 40)`, { performance, setTimeout: (fn) => void setTimeout(() => ((now += 20), fn())), clearTimeout() {} });
  assert.equal(await quiet(300), false);
  now = 1801;
  assert.equal(await quiet(300), true);
});
