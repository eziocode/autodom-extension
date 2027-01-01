// What the server may write down (server/incognito.js).
import test from "node:test";
import assert from "node:assert/strict";
import { asksIncognito, createIncognito } from "../server/incognito.js";
import { createSessionRegistry, incognitoIn } from "../server/sessions.js";

const LIST = { tabs: [{ id: 1, url: "https://user.test/", title: "Open", incognito: false }, { id: 2, url: "https://secret.test/a?b=c d#x", title: 'Say "hi"', incognito: true }], __private: "seen" };

test("the mark is taken off, and kept for the session", () => {
  let first = 0;
  const inc = createIncognito({ onFirst: () => first++ });
  assert.deepEqual(inc.take({ ok: true }, { clientId: "a" }), { ok: true });
  assert.equal(first, 0);
  assert.deepEqual(inc.take({ ok: true, __private: true }, { clientId: "a", runId: "r" }), { ok: true });
  inc.take({ ok: true, __private: false }, { clientId: "a" }); // a later call, once it is one it stays one
  assert.deepEqual([inc.mayWrite({ clientId: "a" }), inc.mayWrite({ runId: "r" }), first], [false, false, 1]);
});

test("nothing is known until the browser has said it", () => {
  const inc = createIncognito();
  assert.deepEqual([inc.whyNot({}), inc.whyNot({ clientId: "b" })], ["unknown", "unknown"]);
  inc.take({ error: "no answer" }, { clientId: "b" });
  assert.equal(inc.whyNot({ clientId: "b" }), "unknown");
  inc.take({ ok: true, __private: false }, { clientId: "b" });
  inc.take({ ok: true }, { clientId: "old", answered: true, from: "old browser" }); // an extension that does not know the mark
  assert.deepEqual([inc.whyNot({ clientId: "b" }), inc.whyNot({ clientId: "old" })], [null, null]);
  inc.forget("b");
  assert.equal(inc.whyNot({ clientId: "b" }), "unknown");
});

test("a wish for incognito counts before anybody has answered", () => {
  assert.equal(asksIncognito({ incognito: true }), true);
  assert.equal(asksIncognito({ actions: [{ tool: "click" }, { tool: "navigate", args: { incognito: true } }] }), true);
  assert.equal(asksIncognito({ code: "autodom.navigate({ incognito: true })" }), true);
  assert.equal(asksIncognito({ name: "navigate", args: { incognito: true } }), true);
  assert.equal(asksIncognito({ incognito: false }), false);
  assert.equal(createIncognito().mayWrite({ clientId: "a", params: { incognito: true, url: "https://a.test/" } }), false);
});

test("a normal session that was shown incognito tabs: what names one is not kept, the rest is", () => {
  const inc = createIncognito();
  inc.take(LIST, { clientId: "a" });
  inc.take({ __private: false }, { clientId: "b" });
  const may = (data) => inc.mayWrite({ clientId: "a", data });
  for (const data of ["https://secret.test/a?b=c d#x", { url: "https://secret.test/a?b=c d" }, ['x Say "hi" y'], encodeURIComponent("https://secret.test/a?b=c d#x")]) assert.equal(may(data), false, JSON.stringify(data));
  assert.equal(inc.mayWrite({ clientId: "a", params: { text: 'Say "hi"' } }), false);
  for (const data of ["https://user.test/", "Open", "other"]) assert.equal(may(data), true, data);
  assert.equal(inc.mayWrite({ clientId: "b", data: "https://secret.test/a?b=c d#x" }), true, "another session found it by itself");
  assert.equal(inc.isIncognito("a"), false);
});

test("of a script that read them nothing is kept, whatever it made of them", () => {
  const inc = createIncognito();
  inc.take(LIST, { clientId: "a", runId: "code_1" });
  assert.equal(inc.mayWrite({ clientId: "a", runId: "code_1", data: "tset.terces" }), false);
  assert.equal(inc.mayWrite({ clientId: "a", runId: "code_2", data: "tset.terces" }), true);
});

test("a process that takes over knows the incognito sessions, but not their work", () => {
  const registry = createSessionRegistry({ mode: "multi", isIncognito: () => true });
  const { id } = registry.resolve({ task: "secret work" });
  const text = registry.handOver();
  assert.doesNotMatch(text, /secret/);
  assert.deepEqual(incognitoIn(text), [id]);
});

test("a call that names a private tab nobody showed the session: its number is not kept, the session stays normal", () => {
  const inc = createIncognito();
  const rest = inc.take({ error: "TAB_IN_USE: tab 77 is the user's", __private: [77] }, { clientId: "a" });
  assert.deepEqual(rest, { error: "TAB_IN_USE: tab 77 is the user's" });
  const why = (params, data) => inc.whyNot({ clientId: "a", params, data });
  assert.deepEqual([why({ tabId: 77 }), why({}, "tab 77 is the user's"), why({ tabId: 78 })], ["incognito", "incognito", null]);
});
