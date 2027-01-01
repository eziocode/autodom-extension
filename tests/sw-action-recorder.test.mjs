// The session recording holds what the user did. The page can neither add to it nor see it.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { plain, ready } from "./helpers/sw-harness.mjs";

for (const gecko of [false, true]) test(`listens in the extension's own world, to real events only (${gecko ? "Firefox" : "Chromium"})`, async () => {
  const sw = await ready({ gecko });
  const injected = [];
  sw.chrome.scripting.executeScript = async (o) => (injected.push(o), [{ result: null }]);
  await sw.run("injectInteractionTracker(1)");
  assert.deepEqual(injected.map((o) => o.world), ["ISOLATED"], "nothing runs in the page's world");

  const sent = [];
  const on = { document: {}, window: {} };
  const target = (name) => ({ addEventListener: (type, fn) => ((on[name][type] ??= []).push(fn)) });
  const timers = [];
  const ctx = {
    document: target("document"),
    location: { href: "https://a.test/" },
    chrome: { runtime: { sendMessage: (m, cb) => (sent.push(plain(m)), cb?.()) } },
    setTimeout: (fn) => timers.push(fn),
    clearTimeout() {},
  };
  ctx.window = Object.assign(ctx, target("window"));
  ctx.window.postMessage = () => assert.fail("the page would hear this");
  vm.createContext(ctx);
  vm.runInContext(`(${injected[0].func})()`, ctx);
  const fire = (type, event) => {
    for (const fn of on.document[type] || []) fn(event);
    timers.splice(0).forEach((fn) => fn());
  };

  const button = { tagName: "BUTTON", textContent: " Save ", id: "s", className: "b" };
  fire("click", { isTrusted: false, target: button });
  for (const fn of on.window.message || []) fn({ data: { __bmcp: true, type: "user_click", text: "forged" } });
  assert.deepEqual(sent, [], "a click the page made up, and a message it sent");

  fire("click", { isTrusted: true, target: button });
  assert.equal(sent[0].type, "USER_ACTION");
  assert.deepEqual([sent[0].action.type, sent[0].action.tag, sent[0].action.text, sent[0].url], ["user_click", "button", "Save", "https://a.test/"]);
  fire("input", { isTrusted: true, target: { tagName: "INPUT", type: "password", name: "pw", value: "hunter2" } });
  fire("input", { isTrusted: true, target: { tagName: "INPUT", type: "text", name: "city", value: "Pune" } });
  fire("input", { isTrusted: false, target: { tagName: "INPUT", type: "text", name: "city", value: "forged" } });
  assert.deepEqual(sent.slice(1).map((m) => m.action.value), ["[REDACTED]", "Pune"]);
  fire("submit", { isTrusted: true, target: { action: "https://a.test/go", method: "post" } });
  assert.equal(sent.at(-1).action.type, "user_submit");
  const n = sent.length;
  vm.runInContext(`(${injected[0].func})()`, ctx);
  fire("click", { isTrusted: true, target: button });
  assert.equal(sent.length, n + 1, "a second start does not listen twice");
});
