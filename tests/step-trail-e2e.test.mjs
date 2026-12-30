// Step snapshots end to end: the real server, a fake extension on its
// WebSocket sending STEP_FRAMEs, and an MCP client reading them with the
// step_trail tool. Checks what is stored, what the tool returns, and every
// way a session's frames are deleted.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startBridge } from "./helpers/fake-bridge.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WebSocket = createRequire(resolve(root, "server/package.json"))("ws");
const CLIENT = "mcp_0123456789abcdef";
const uid = typeof process.getuid === "function" ? process.getuid() : "user";

const jpeg = (pad = 0) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]), Buffer.alloc(pad, 7), Buffer.from([0xff, 0xd9])]);
const frame = (n, over = {}) => ({
  type: "STEP_FRAME",
  clientId: CLIENT,
  n,
  tool: "click",
  target: `#btn${n}`,
  ok: true,
  ts: Date.UTC(2026, 11, 1, 10, 30, n),
  tabId: 3,
  url: "https://crm.test/lead/7",
  title: "Lead",
  w: 480,
  h: 300,
  mime: "image/jpeg",
  data: jpeg(50 + n).toString("base64"),
  max: 200,
  ...over,
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(25);
  }
  return !!(await fn());
}

async function setup(extra = {}) {
  const stepsBase = mkdtempSync(join(tmpdir(), "step-trail-e2e-"));
  const dir = join(stepsBase, `autodom-steps-${uid}`);
  const bridge = await startBridge(
    (msg) => (msg.tool === "__finish_session" ? { finished: true, isolated: true, closed: [], restored: [] } : { success: true }),
    { AUTODOM_STEPS_DIR: stepsBase, AUTODOM_CLIENT_ID: CLIENT, ...extra },
  );
  const stop = async () => {
    await bridge.stop();
    rmSync(stepsBase, { recursive: true, force: true });
  };
  return { bridge, stepsBase, dir, clientDir: join(dir, CLIENT), stop };
}
const text = (r) => r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
const images = (r) => r.content.filter((c) => c.type === "image");

test("STEP_FRAMEs are stored and step_trail lists them", async () => {
  const t = await setup();
  try {
    for (const n of [1, 2, 3]) t.bridge.send(frame(n, n === 3 ? { ok: false, tool: "type_text" } : {}));
    assert.ok(await until(() => existsSync(t.clientDir) && readdirSync(t.clientDir).filter((f) => f.endsWith(".jpg")).length === 3));
    const listing = await t.bridge.call("step_trail", {});
    assert.match(listing, /3 step frames \(#1\.\.#3\)/);
    assert.match(listing, /#1 10:30:01 click #btn1 ok https:\/\/crm\.test\/lead\/7 \(480x300, \d+ KB\)/);
    assert.match(listing, /#3 10:30:03 type_text #btn3 FAILED/);
    assert.match(await t.bridge.call("step_trail", { last: 2 }), /2 step frames \(#2\.\.#3\)/);
    assert.match(await t.bridge.call("step_trail", { from: 2, to: 3 }), /2 step frames/);
  } finally {
    await t.stop();
  }
});

test("step_trail get returns real images, newest by default", async () => {
  const t = await setup();
  try {
    t.bridge.send(frame(1));
    t.bridge.send(frame(2));
    assert.ok(await until(() => existsSync(t.clientDir) && readdirSync(t.clientDir).filter((f) => f.endsWith(".jpg")).length === 2));
    const latest = await t.bridge.callRaw("step_trail", { action: "get" });
    assert.equal(images(latest).length, 1);
    assert.equal(images(latest)[0].mimeType, "image/jpeg");
    assert.deepEqual(Buffer.from(images(latest)[0].data, "base64"), jpeg(52));
    assert.match(text(latest), /#2 .* click #btn2/);
    assert.match(text(latest), /1 frame, about \d+ image tokens/);
    const one = await t.bridge.callRaw("step_trail", { action: "get", n: 1 });
    assert.deepEqual(Buffer.from(images(one)[0].data, "base64"), jpeg(51));
    const both = await t.bridge.callRaw("step_trail", { action: "get", from: 1, to: 2 });
    assert.equal(images(both).length, 2);
    assert.match(await t.bridge.call("step_trail", { action: "get", n: 99 }), /No frame for step #99/);
  } finally {
    await t.stop();
  }
});

test("a range is capped at six images, the newest", async () => {
  const t = await setup();
  try {
    for (let n = 1; n <= 9; n++) t.bridge.send(frame(n));
    assert.ok(await until(() => existsSync(t.clientDir) && readdirSync(t.clientDir).filter((f) => f.endsWith(".jpg")).length === 9));
    const r = await t.bridge.callRaw("step_trail", { action: "get", from: 1, to: 9 });
    assert.equal(images(r).length, 6);
    assert.match(text(r), /showing the newest 6 of the range/);
    assert.match(text(r), /#9 /);
    assert.doesNotMatch(text(r), /#3 /);
    const last = await t.bridge.callRaw("step_trail", { action: "get", last: 99 });
    assert.equal(images(last).length, 6, "last is capped for get");
  } finally {
    await t.stop();
  }
});

test("nothing recorded says why, instead of an empty reply", async () => {
  const t = await setup();
  try {
    assert.match(await t.bridge.call("step_trail", {}), /No step frames for this session.*off/s);
    assert.match(await t.bridge.call("step_trail", { action: "get" }), /No step frames/);
  } finally {
    await t.stop();
  }
});

test("step_trail clear deletes this session's frames", async () => {
  const t = await setup();
  try {
    t.bridge.send(frame(1));
    t.bridge.send(frame(2));
    assert.ok(await until(() => existsSync(t.clientDir)));
    await until(async () => /2 step frames/.test(await t.bridge.call("step_trail", {})));
    assert.match(await t.bridge.call("step_trail", { action: "clear" }), /Deleted 2 step frames/);
    assert.equal(existsSync(t.clientDir), false);
    assert.match(await t.bridge.call("step_trail", {}), /No step frames/);
  } finally {
    await t.stop();
  }
});

test("a frame that is not an image, or from a client id that escapes the folder, is dropped", async () => {
  const t = await setup();
  try {
    t.bridge.send(frame(1, { data: Buffer.from("<html>not an image at all</html>").toString("base64") }));
    t.bridge.send(frame(2, { clientId: "../escape" }));
    t.bridge.send(frame(3, { mime: "image/svg+xml" }));
    t.bridge.send(frame(4)); // the one good frame, sent last so the others were processed first
    assert.ok(await until(() => existsSync(t.clientDir)));
    assert.deepEqual(readdirSync(t.clientDir).filter((f) => f.endsWith(".jpg")), ["000004.jpg"]);
    assert.equal(existsSync(join(t.stepsBase, "escape")), false);
    assert.equal(existsSync(join(t.dir, "..", "escape")), false);
  } finally {
    await t.stop();
  }
});

test("only the extension's socket can write or drop frames", async () => {
  const t = await setup();
  try {
    t.bridge.send(frame(1));
    assert.ok(await until(() => existsSync(t.clientDir)));
    // A second authenticated socket that never identified itself as the extension.
    const other = await new Promise((res, rej) => {
      const s = new WebSocket(`ws://127.0.0.1:${t.bridge.port}`, { origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop" });
      s.once("open", () => res(s));
      s.once("error", rej);
    });
    other.send(JSON.stringify(frame(2)));
    other.send(JSON.stringify({ type: "STEPS_DROP", clientId: CLIENT, reason: "evil" }));
    await sleep(300);
    other.close();
    assert.deepEqual(readdirSync(t.clientDir).filter((f) => f.endsWith(".jpg")), ["000001.jpg"], "no frame written, none dropped");
  } finally {
    await t.stop();
  }
});

test("STEPS_DROP from the extension deletes the session's frames", async () => {
  const t = await setup();
  try {
    t.bridge.send(frame(1));
    assert.ok(await until(() => existsSync(t.clientDir)));
    t.bridge.send({ type: "STEPS_DROP", clientId: CLIENT, reason: "client_gone" });
    assert.ok(await until(() => !existsSync(t.clientDir)));
  } finally {
    await t.stop();
  }
});

test("finish_session deletes the frames even though the extension answered", async () => {
  const t = await setup();
  try {
    t.bridge.send(frame(1));
    assert.ok(await until(() => existsSync(t.clientDir)));
    const r = await t.bridge.call("finish_session", {});
    assert.equal(r.finished, true);
    assert.ok(await until(() => !existsSync(t.clientDir)), "frames removed by finish_session");
  } finally {
    await t.stop();
  }
});

test("Clear temp: SERVER_FLUSH steps removes every session; SERVER_USAGE counts them first", async () => {
  const t = await setup();
  try {
    t.bridge.send(frame(1));
    t.bridge.send(frame(1, { clientId: "mcp_ffffffffffffffff" }));
    assert.ok(await until(() => existsSync(t.clientDir) && existsSync(join(t.dir, "mcp_ffffffffffffffff"))));
    const reply = (type, id) =>
      new Promise((res) => {
        const on = (data) => {
          const m = JSON.parse(String(data));
          if (m.type === type && m.id === id) {
            t.bridge.ws.off("message", on);
            res(m);
          }
        };
        t.bridge.ws.on("message", on);
      });
    let p = reply("SERVER_USAGE_RESULT", "u1");
    t.bridge.send({ type: "SERVER_USAGE", id: "u1" });
    const usage = await p;
    assert.equal(usage.ok, true);
    assert.ok(usage.breakdown.steps > 2 * jpeg(51).length, `steps counted: ${usage.breakdown.steps}`);
    p = reply("SERVER_FLUSH_RESULT", "f1");
    t.bridge.send({ type: "SERVER_FLUSH", id: "f1", scopes: ["steps"] });
    const flush = await p;
    assert.equal(flush.ok, true, JSON.stringify(flush));
    assert.ok(flush.details.steps.freedBytes > 0);
    assert.equal(flush.details.steps.files, 2);
    assert.equal(existsSync(t.clientDir), false);
    assert.equal(existsSync(join(t.dir, "mcp_ffffffffffffffff")), false);
    p = reply("SERVER_USAGE_RESULT", "u2");
    t.bridge.send({ type: "SERVER_USAGE", id: "u2" });
    assert.equal((await p).breakdown.steps, 0);
    // and the store keeps working afterwards
    t.bridge.send(frame(5));
    assert.ok(await until(() => existsSync(t.clientDir)));
  } finally {
    await t.stop();
  }
});

test("losing the extension does not delete frames (a restart keeps the session)", async () => {
  const t = await setup();
  try {
    t.bridge.send(frame(1));
    assert.ok(await until(() => existsSync(t.clientDir)));
    t.bridge.ws.close();
    await sleep(500);
    assert.equal(existsSync(t.clientDir), true);
    assert.match(await t.bridge.call("step_trail", {}), /1 step frame/);
  } finally {
    await t.stop();
  }
});

test("the server removes its own session's frames when it exits", async () => {
  const t = await setup();
  let exited = false;
  try {
    t.bridge.send(frame(1));
    assert.ok(await until(() => existsSync(t.clientDir)));
    await t.bridge.stop();
    exited = true;
    assert.equal(existsSync(t.clientDir), false, "frames are gone after the process exits");
  } finally {
    if (!exited) await t.bridge.stop();
    rmSync(t.stepsBase, { recursive: true, force: true });
  }
});

test("a session left behind by a crashed process is swept at startup, a fresh one is not", async () => {
  const stepsBase = mkdtempSync(join(tmpdir(), "step-trail-e2e-"));
  const dir = join(stepsBase, `autodom-steps-${uid}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const make = (id, ageMs) => {
    const d = join(dir, id);
    mkdirSync(d, { mode: 0o700 });
    writeFileSync(join(d, "000001.jpg"), jpeg());
    writeFileSync(join(d, "000001.json"), "{}");
    const when = new Date(Date.now() - ageMs);
    for (const f of readdirSync(d)) utimesSync(join(d, f), when, when);
    utimesSync(d, when, when);
  };
  make("mcp_stale000000000000", 3 * 3600 * 1000);
  make("mcp_fresh000000000000", 60 * 1000);
  let bridge;
  try {
    bridge = await startBridge(() => ({ success: true }), { AUTODOM_STEPS_DIR: stepsBase, AUTODOM_CLIENT_ID: CLIENT });
    await sleep(300);
    assert.equal(existsSync(join(dir, "mcp_stale000000000000")), false, "stale session removed");
    assert.equal(existsSync(join(dir, "mcp_fresh000000000000")), true, "recent session kept");
  } finally {
    await bridge?.stop();
    rmSync(stepsBase, { recursive: true, force: true });
  }
});
