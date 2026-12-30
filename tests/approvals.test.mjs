// The store of held calls: nothing leaves it without the user's yes.
import test from "node:test";
import assert from "node:assert/strict";
import { createApprovals } from "../server/approvals.js";

const call = (tool = "navigate") => ({ tool, params: { url: "https://a.test/" } });

test("a held call is taken only after approval, and only once", async () => {
  const ended = [];
  const a = createApprovals({ onEnd: (id) => ended.push(id) });
  const id = a.hold(call());
  assert.equal(a.take(id), null, "waiting");
  assert.equal(await a.wait(id, { ms: 5 }), "waiting");
  assert.deepEqual(ended, []);
  assert.equal(a.decide(id, true), true);
  assert.equal(a.decide(id, false), false, "the first answer stands");
  assert.equal(await a.wait(id, { ms: 5 }), "approved");
  assert.deepEqual(a.take(id), call());
  assert.equal(a.take(id), null, "not twice");
  assert.deepEqual(ended, [id]);
});

test("only true approves", () => {
  const a = createApprovals();
  for (const answer of [false, undefined, null, "true", 1, {}]) {
    const id = a.hold(call());
    a.decide(id, answer);
    assert.equal(a.get(id).state, "rejected", String(answer));
    assert.equal(a.take(id), null);
  }
});

test("waiting ends with the answer, the expiry, the drop or the caller's cancel", async () => {
  const a = createApprovals({ ttlMs: 40 });
  const answered = a.hold(call());
  const w1 = a.wait(answered, { ms: 5000 });
  a.decide(answered, false);
  assert.equal(await w1, "rejected");

  const expired = a.hold(call());
  // The store's own timer does not keep a process alive, so the wait does here.
  assert.equal(await a.wait(expired, { ms: 5000 }), "gone");
  assert.equal(a.get(expired), null);

  const b = createApprovals();
  const dropped = b.hold(call());
  const w2 = b.wait(dropped, { ms: 5000 });
  assert.deepEqual(b.drop(dropped), call());
  assert.equal(await w2, "gone");

  const stopped = b.hold(call());
  const abort = new AbortController();
  const w3 = b.wait(stopped, { ms: 5000, signal: abort.signal });
  abort.abort();
  assert.equal(await w3, "waiting", "the hold itself stays");
});

test("ids are not guessable from each other, and a flood is refused", () => {
  const a = createApprovals({ maxWaiting: 3 });
  const ids = [a.hold(call()), a.hold(call()), a.hold(call())];
  assert.equal(new Set(ids).size, 3);
  assert.ok(ids.every((id) => Number.isSafeInteger(id) && id >= 1e8));
  assert.ok(Math.abs(ids[1] - ids[0]) > 1 || Math.abs(ids[2] - ids[1]) > 1);
  assert.equal(a.hold(call()), null, "a fourth waits for the others");
  a.decide(ids[0], true);
  assert.notEqual(a.hold(call()), null, "an answered one makes room");
});
