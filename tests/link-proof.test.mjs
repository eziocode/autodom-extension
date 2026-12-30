// The extension's half of a link: nothing the server sends counts before the server
// has proven itself (extension/background/link-proof.js).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const ctx = { crypto: globalThis.crypto, Uint8Array };
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(readFileSync(new URL("../extension/background/link-proof.js", import.meta.url), "utf8"), ctx);
const { openLink, OLD_SERVER_AFTER_MS } = ctx.AutoDOMLinkProof;
const plain = (v) => JSON.parse(JSON.stringify(v));
const settle = () => new Promise((r) => setImmediate(r));
const C = "c".repeat(64);

function start({ helper = async () => ({ ok: true, proof: "P", expect: "E" }) } = {}) {
  const log = { sent: [], asked: [], events: [], timers: [] };
  const link = openLink({
    port: 9876,
    send: (m) => log.sent.push(plain(m)),
    askHelper: (cmd, extra) => (log.asked.push([cmd, plain(extra)]), helper(extra)),
    setTimer: (fn, ms) => (log.timers.push({ fn, ms, on: true }), log.timers.at(-1)),
    clearTimer: (t) => t && (t.on = false),
    onLinked: () => log.events.push("linked"),
    onOldServer: () => log.events.push("old server"),
    onRefused: (why, facts) => log.events.push(["refused", why, plain(facts ?? {})]),
  });
  return { link, log, fire: () => log.timers.filter((t) => t.on).forEach((t) => ((t.on = false), t.fn())) };
}

test("linked only after the server's own proof", async () => {
  const { link, log } = start();
  assert.equal(link.state(), "waiting");
  link.receive({ type: "LINK_CHALLENGE", challenge: C });
  await settle();
  const [cmd, ask] = log.asked[0];
  assert.equal(cmd, "link-token");
  assert.equal(ask.port, 9876);
  assert.equal(ask.challenge, C);
  assert.match(ask.mine, /^[0-9a-f]{64}$/);
  assert.deepEqual(log.sent, [{ type: "LINK_PROOF", proof: "P", challenge: ask.mine }]);
  assert.deepEqual(log.events, []);
  link.receive({ type: "LINK_OK", proof: "E" });
  assert.deepEqual(log.events, ["linked"]);
  assert.equal(link.state(), "linked");
  assert.ok(log.timers.every((t) => !t.on), "no timer is left");
});

test("each link has a challenge of its own", async () => {
  const seen = new Set();
  for (let i = 0; i < 5; i++) {
    const { link, log } = start();
    link.receive({ type: "LINK_CHALLENGE", challenge: C });
    await settle();
    seen.add(log.asked[0][1].mine);
  }
  assert.equal(seen.size, 5);
});

test("a server that proves nothing is refused", async () => {
  for (const [why, frames] of [
    ["a wrong proof", [{ type: "LINK_OK", proof: "X" }]],
    ["no proof", [{ type: "LINK_OK" }]],
    ["our own proof sent back", [{ type: "LINK_OK", proof: "P" }]],
    ["a tool call instead", [{ type: "TOOL_CALL", id: 1, tool: "navigate" }]],
    ["a second challenge", [{ type: "LINK_CHALLENGE", challenge: C }]],
  ]) {
    const { link, log } = start();
    link.receive({ type: "LINK_CHALLENGE", challenge: C });
    await settle();
    for (const f of frames) link.receive(f);
    assert.equal(log.events.length, 1, why);
    assert.equal(log.events[0][0], "refused", why);
    link.receive({ type: "LINK_OK", proof: "E" });
    assert.equal(log.events.length, 1, `${why}: and stays refused`);
    assert.equal(log.sent.length, 1, why);
  }
});

test("LINK_OK before any challenge is no link", () => {
  const { link, log } = start();
  link.receive({ type: "LINK_OK", proof: undefined });
  assert.equal(log.events[0][0], "refused");
});

test("a server that sends no challenge is an older one; it may not call tools", () => {
  const { link, log, fire } = start();
  assert.equal(log.timers[0].ms, OLD_SERVER_AFTER_MS);
  fire();
  assert.deepEqual(log.events, ["old server"]);
  assert.equal(link.state(), "old");
  assert.equal(link.receive({ type: "TOOL_CALL", id: 1, tool: "navigate" }), false);
  for (const type of ["BRIDGE_STATUS_RESPONSE", "SELF_UPDATE_PROGRESS", "SELF_UPDATE_RESULT"]) assert.equal(link.receive({ type }), true, type);
  for (const type of ["SERVER_INFO", "APPROVAL_REQUEST", "CLIENT_GONE", "BROWSER_STATE", "AI_CHAT_DELTA", "LINK_OK"]) assert.equal(link.receive({ type }), false, type);
  // Too late to turn into a proven one.
  link.receive({ type: "LINK_CHALLENGE", challenge: C });
  assert.deepEqual(log.asked, []);
});

test("the server goes silent after our proof: refused", async () => {
  const { link, log, fire } = start();
  link.receive({ type: "LINK_CHALLENGE", challenge: C });
  await settle();
  fire();
  assert.equal(log.events[0][0], "refused");
});

test("no proof from the helper: refused, with what the user can do", async () => {
  for (const [reply, facts] of [
    [{ ok: false, unavailable: true, error: "Specified native messaging host not found." }, { helper: "missing" }],
    [{ ok: false, error: "unknown cmd: link-token" }, { helper: "old" }],
    [{ ok: false, error: "No AutoDOM server of this user on port 9876" }, { helper: "ok" }],
    [{ ok: true }, { helper: "ok" }],
    [null, { helper: "ok" }],
  ]) {
    const { link, log } = start({ helper: async () => reply });
    link.receive({ type: "LINK_CHALLENGE", challenge: C });
    await settle();
    assert.deepEqual(log.sent, []);
    assert.equal(log.events.length, 1, JSON.stringify(reply));
    assert.deepEqual(log.events[0][2], facts, JSON.stringify(reply));
  }
  const { link, log } = start({ helper: () => Promise.reject(new Error("boom")) });
  link.receive({ type: "LINK_CHALLENGE", challenge: C });
  await settle();
  assert.equal(log.events[0][0], "refused");
});

test("a link that ended does nothing any more", async () => {
  const { link, log, fire } = start();
  link.receive({ type: "LINK_CHALLENGE", challenge: C });
  link.end();
  await settle();
  fire();
  link.receive({ type: "LINK_OK", proof: "E" });
  assert.deepEqual([log.sent, log.events], [[], []]);
});

test("after the link every message passes", async () => {
  const { link } = start();
  link.receive({ type: "LINK_CHALLENGE", challenge: C });
  await settle();
  assert.equal(link.receive({ type: "LINK_OK", proof: "E" }), false, "used up here");
  assert.equal(link.receive({ type: "TOOL_CALL", id: 1 }), true);
});
