// The order in which one client's calls leave the server (server/call-order.js): as they came,
// also when an upload has to be checked first. Every client has a queue of its own.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCallOrder } from "../server/call-order.js";

const tick = () => new Promise((r) => setTimeout(r, 5));
function setup() {
  const order = createCallOrder();
  const left = [];
  // As callExtensionTool does: a call nobody is before leaves at once.
  const call = (client, name, ready) => {
    const send = (value) => (left.push(value?.error ? `${name}: ${value.error}` : name), Promise.resolve(`${name} done`));
    return ready || order.isWaiting(client) ? order.take(client, send, ready) : send();
  };
  return { order, left, call };
}

test("calls leave in the order they came, also with a second upload after them", async () => {
  const { order, left, call } = setup();
  let first, second;
  const all = [
    call("a", "upload 1", new Promise((r) => (first = r))),
    call("a", "click 1"),
    call("a", "upload 2", new Promise((r) => (second = r))),
    call("a", "click 2"),
  ];
  second();
  await tick();
  assert.deepEqual(left, []);
  first();
  assert.deepEqual(await Promise.all(all), ["upload 1 done", "click 1 done", "upload 2 done", "click 2 done"]);
  assert.deepEqual(left, ["upload 1", "click 1", "upload 2", "click 2"]);
  assert.equal(order.isWaiting("a"), false, "and nothing waits any more");
  call("a", "click 3");
  assert.equal(left.at(-1), "click 3", "at once");
});

test("a call waits for the ones before to leave, not for their answers", async () => {
  const { order, left } = setup();
  void order.take("a", () => (left.push("upload"), new Promise(() => {})), Promise.resolve());
  void order.take("a", () => (left.push("click"), new Promise(() => {})));
  await tick();
  assert.deepEqual(left, ["upload", "click"]);
});

test("one client's slow upload holds up no other client", async () => {
  const { left, call } = setup();
  void call("a", "upload", new Promise(() => {}));
  void call("a", "click");
  assert.equal(await call("b", "click of b"), "click of b done");
  await tick();
  assert.deepEqual(left, ["click of b"]);
});

test("a call that fails as it leaves does not stop the ones behind it", async () => {
  const { order, call } = setup();
  const bad = order.take("a", () => { throw new Error("no link"); }, Promise.resolve());
  const good = call("a", "click");
  await assert.rejects(bad, /no link/);
  assert.equal(await good, "click done");
});
