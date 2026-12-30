// The indicator a page sees during a chat run. The page shares the document with it,
// so it sits in a closed shadow root and stops the run only on a real click.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const src = readFileSync(new URL("../extension/content/run-indicator.js", import.meta.url), "utf8");

function page(features) {
  const sent = [];
  const listeners = [];
  const storage = [];
  const html = { children: [], append: (n) => (html.children.push(n), (n.isConnected = true)) };
  const el = (tag) => {
    const node = {
      tag, children: [], on: {}, attrs: {}, textContent: "", isConnected: false,
      append: (...c) => node.children.push(...c),
      setAttribute: (k, v) => (node.attrs[k] = v),
      addEventListener: (t, fn) => (node.on[t] = fn),
      remove: () => ((html.children = html.children.filter((c) => c !== node)), (node.isConnected = false)),
      attachShadow: (o) => ((node.shadow = { mode: o.mode, children: [], append: (...c) => node.shadow.children.push(...c) }), node.shadow),
    };
    return node;
  };
  const ctx = {
    document: { documentElement: html, createElement: el },
    chrome: {
      runtime: { id: "x", lastError: null, sendMessage: (m, cb) => (sent.push(JSON.parse(JSON.stringify(m))), cb?.({ ok: true })), onMessage: { addListener: (fn) => listeners.push(fn) } },
      storage: { local: { get: (_k, cb) => cb({ "autodom.features": features }) }, onChanged: { addListener: (fn) => storage.push(fn) } },
    },
  };
  ctx.globalThis = ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  const say = (m) => listeners.forEach((fn) => fn(m));
  const find = (n, tag) => (n.tag === tag ? n : [...(n.shadow?.children || []), ...n.children].map((c) => find(c, tag)).find(Boolean));
  return { ctx, html, sent, say, storage, button: () => find(html.children[0], "button"), again: () => vm.runInContext(src, ctx), listeners };
}
const ON = { type: "AGENT_RUN_STATE_CHANGED", active: true, runId: "run_1" };

test("it follows the run and lives in a closed shadow root", () => {
  const p = page();
  assert.equal(p.html.children.length, 0, "nothing until a run says so");
  p.say(ON);
  p.say(ON);
  assert.equal(p.html.children.length, 1);
  assert.equal(p.html.children[0].shadow.mode, "closed");
  assert.equal(p.html.children[0].children.length, 0, "nothing of it in the page's own tree");
  p.say({ ...ON, active: false });
  assert.equal(p.html.children.length, 0);
});

test("Stop works on a real click only, and only once", () => {
  const p = page();
  p.say(ON);
  const { click } = p.button().on;
  click({ isTrusted: false });
  assert.deepEqual(p.sent, [], "a page's own click() does nothing");
  click({ isTrusted: true });
  click({ isTrusted: true });
  assert.deepEqual(p.sent, [{ type: "STOP_AGENT_RUN", runId: "run_1" }]);
});

test("the setting turns it off, also while it shows", () => {
  const off = page({ overlayAutomationRunning: false });
  off.say(ON);
  assert.equal(off.html.children.length, 0);
  const p = page({});
  p.say(ON);
  p.storage.forEach((fn) => fn({ "autodom.features": { newValue: { overlayAutomationRunning: false } } }, "local"));
  assert.equal(p.html.children.length, 0);
  p.storage.forEach((fn) => fn({ "autodom.features": { newValue: { overlayAutomationRunning: true } } }, "local"));
  assert.equal(p.html.children.length, 1);
});

test("injected twice, it runs once", () => {
  const p = page();
  p.again();
  assert.equal(p.listeners.length, 1);
});
