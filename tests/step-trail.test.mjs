// The step-trail frame store: what it accepts, where it writes, how it is
// bounded, and that every way a session ends removes the frames.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, statSync, readdirSync, symlinkSync, existsSync, writeFileSync, utimesSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStepTrail, sanitizeUrl, defaultStepsRoot, STEP_LIMITS } from "../server/step-trail.js";

// A valid (tiny) JPEG: magic bytes are what the store checks.
const jpeg = (pad = 0) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]), Buffer.alloc(pad, 1), Buffer.from([0xff, 0xd9])]);
const frame = (over = {}) => ({
  clientId: "mcp_0123456789abcdef",
  n: 1,
  tool: "click",
  target: "#save",
  ok: true,
  ts: 1000,
  tabId: 7,
  url: "https://crm.test/lead/7?token=SECRET#frag",
  title: "Lead",
  w: 480,
  h: 300,
  mime: "image/jpeg",
  data: jpeg(100).toString("base64"),
  ...over,
});

function fixture(opts = {}) {
  const base = mkdtempSync(join(tmpdir(), "step-trail-test-"));
  const root = join(base, "steps");
  // Real time: idle checks compare against file mtimes, so the injected clock
  // must live on the same axis.
  const t0 = Date.now();
  let t = t0;
  const store = createStepTrail({ root, now: () => t, ...opts });
  return { base, root, store, t0, tick: (ms) => (t += ms), cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

test("defaultStepsRoot is per-user and honours AUTODOM_STEPS_DIR", () => {
  assert.match(defaultStepsRoot({}), /autodom-steps-/);
  assert.equal(defaultStepsRoot({ AUTODOM_STEPS_DIR: "/data/x" }).startsWith("/data/x/autodom-steps-"), true);
});

test("sanitizeUrl drops query and fragment", () => {
  assert.equal(sanitizeUrl("https://crm.test/lead/7?token=SECRET#frag"), "https://crm.test/lead/7");
  assert.equal(sanitizeUrl("http://localhost:8765/a/b.html?x=1"), "http://localhost:8765/a/b.html");
  assert.equal(sanitizeUrl("not a url?secret=1"), "not a url");
  assert.equal(sanitizeUrl("chrome://settings/?q=1"), "chrome://settings/");
});

test("write stores the frame and metadata, never the query string", () => {
  const f = fixture();
  try {
    const r = f.store.write(frame());
    assert.equal(r.ok, true, JSON.stringify(r));
    const rows = f.store.list("mcp_0123456789abcdef");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].n, 1);
    assert.equal(rows[0].tool, "click");
    assert.equal(rows[0].target, "#save");
    assert.equal(rows[0].url, "https://crm.test/lead/7", "query and fragment are stripped");
    assert.equal(rows[0].w, 480);
    const got = f.store.read("mcp_0123456789abcdef", 1);
    assert.equal(got.mime, "image/jpeg");
    assert.deepEqual([...got.data.subarray(0, 3)], [0xff, 0xd8, 0xff]);
    assert.equal(JSON.stringify(rows).includes("SECRET"), false);
  } finally {
    f.cleanup();
  }
});

test("the root is 0700 and files are 0600", { skip: process.platform === "win32" }, () => {
  const f = fixture();
  try {
    f.store.write(frame());
    assert.equal(statSync(f.root).mode & 0o777, 0o700);
    const dir = f.store.clientDir("mcp_0123456789abcdef");
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    for (const name of readdirSync(dir)) assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600, name);
  } finally {
    f.cleanup();
  }
});

test("a symlinked root is refused, not followed", { skip: process.platform === "win32" }, () => {
  const base = mkdtempSync(join(tmpdir(), "step-trail-link-"));
  try {
    const target = join(base, "elsewhere");
    mkdirSync(target);
    const root = join(base, "steps");
    symlinkSync(target, root);
    const store = createStepTrail({ root });
    const r = store.write(frame());
    assert.equal(r.ok, false);
    assert.match(r.error, /not a plain directory/);
    assert.deepEqual(readdirSync(target), [], "nothing was written through the link");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a root owned by someone else is refused", { skip: process.platform === "win32" }, () => {
  const f = fixture({ uid: 0xfffff });
  try {
    const r = f.store.write(frame());
    assert.equal(r.ok, false);
    assert.match(r.error, /another user/);
  } finally {
    f.cleanup();
  }
});

test("client ids cannot escape the root", () => {
  const f = fixture();
  try {
    for (const bad of ["../evil", "..", ".", "a/b", "a\\b", "", "x".repeat(65), "has space", null, undefined, 5]) {
      const r = f.store.write(frame({ clientId: bad }));
      assert.equal(r.ok, false, `rejects ${JSON.stringify(bad)}`);
    }
    assert.deepEqual(f.store.list("../evil"), []);
    assert.equal(f.store.read("..", 1), null);
    assert.deepEqual(f.store.dropClient(".."), { freedBytes: 0, frames: 0 });
    assert.equal(existsSync(join(f.base, "evil")), false);
    // a colon (a ":chat" client) is allowed and mapped to a safe name
    assert.equal(f.store.write(frame({ clientId: "mcp_0123456789abcdef:chat" })).ok, true);
    assert.equal(f.store.clientDir("mcp_0123456789abcdef:chat").endsWith("mcp_0123456789abcdef_chat"), true);
  } finally {
    f.cleanup();
  }
});

test("frames must be real, bounded images", () => {
  const f = fixture({ maxFrameBytes: 2000 });
  try {
    assert.match(f.store.write(frame({ data: Buffer.from("<html>hello world, not an image</html>").toString("base64") })).error, /not an image/);
    assert.match(f.store.write(frame({ mime: "image/svg+xml" })).error, /unsupported/);
    assert.match(f.store.write(frame({ data: "not base64 !!!" })).error, /base64/);
    assert.match(f.store.write(frame({ data: jpeg(5000).toString("base64") })).error, /too large/);
    // PNG bytes under a jpeg mime
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]);
    assert.match(f.store.write(frame({ data: png.toString("base64") })).error, /not an image/);
    assert.equal(f.store.write(frame({ mime: "image/png", data: png.toString("base64") })).ok, true);
    for (const n of [-1, 1.5, "3", 1_000_000, NaN]) assert.match(f.store.write(frame({ n })).error, /step number/, String(n));
    assert.equal(f.store.write(null).ok, false);
    assert.equal(f.store.usage().frames, 1, "only the valid PNG landed");
  } finally {
    f.cleanup();
  }
});

test("labels cannot carry control characters or run long", () => {
  const f = fixture();
  try {
    f.store.write(frame({ tool: "click\u0000\n", target: "a\u001b[31m" + "x".repeat(500), title: "t\r\nitle" }));
    const [row] = f.store.list("mcp_0123456789abcdef");
    assert.equal(/[\u0000-\u001f]/.test(row.tool + row.target + row.title), false);
    assert.equal(row.target.length <= 200, true);
  } finally {
    f.cleanup();
  }
});

test("the ring keeps the newest frames by count", () => {
  const f = fixture();
  try {
    for (let n = 1; n <= 25; n++) assert.equal(f.store.write(frame({ n, max: 10 })).ok, true);
    const rows = f.store.list("mcp_0123456789abcdef");
    assert.equal(rows.length, 10);
    assert.equal(rows[0].n, 16);
    assert.equal(rows.at(-1).n, 25);
    assert.equal(f.store.read("mcp_0123456789abcdef", 1), null, "evicted frames are gone, metadata too");
    assert.equal(readdirSync(f.store.clientDir("mcp_0123456789abcdef")).length, 20, "10 frames + 10 sidecars");
  } finally {
    f.cleanup();
  }
});

test("the ring is clamped: a caller cannot ask for an unbounded trail", () => {
  const f = fixture();
  try {
    for (let n = 1; n <= 30; n++) f.store.write(frame({ n, max: 1 })); // below the floor
    assert.equal(f.store.list("mcp_0123456789abcdef").length, STEP_LIMITS.minFrames);
  } finally {
    f.cleanup();
  }
});

test("the ring keeps total bytes under the cap", () => {
  const f = fixture({ maxBytes: 3000, maxFrameBytes: 2000 });
  try {
    for (let n = 1; n <= 12; n++) f.store.write(frame({ n, max: 500, data: jpeg(900).toString("base64") }));
    const u = f.store.usage();
    assert.equal(u.bytes <= 3000 + 12 * 200, true, `bytes ${u.bytes}`);
    const rows = f.store.list("mcp_0123456789abcdef");
    assert.equal(rows.at(-1).n, 12, "the newest frame always survives");
    assert.equal(rows.length < 12, true);
  } finally {
    f.cleanup();
  }
});

test("list: ranges and last", () => {
  const f = fixture();
  try {
    for (let n = 1; n <= 8; n++) f.store.write(frame({ n }));
    const id = "mcp_0123456789abcdef";
    assert.deepEqual(f.store.list(id, { from: 3, to: 5 }).map((r) => r.n), [3, 4, 5]);
    assert.deepEqual(f.store.list(id, { last: 2 }).map((r) => r.n), [7, 8]);
    assert.deepEqual(f.store.list(id, { from: 7 }).map((r) => r.n), [7, 8]);
    assert.deepEqual(f.store.list("mcp_ffffffffffffffff"), []);
  } finally {
    f.cleanup();
  }
});

test("read: a missing step is null, a bad number is null", () => {
  const f = fixture();
  try {
    f.store.write(frame());
    assert.equal(f.store.read("mcp_0123456789abcdef", 99), null);
    assert.equal(f.store.read("mcp_0123456789abcdef", -1), null);
    assert.equal(f.store.read("mcp_0123456789abcdef", "1"), null);
  } finally {
    f.cleanup();
  }
});

test("dropClient removes only that client and reports what it freed", () => {
  const f = fixture();
  try {
    f.store.write(frame({ clientId: "mcp_aaaaaaaaaaaaaaaa", n: 1 }));
    f.store.write(frame({ clientId: "mcp_aaaaaaaaaaaaaaaa", n: 2 }));
    f.store.write(frame({ clientId: "mcp_bbbbbbbbbbbbbbbb", n: 1 }));
    const before = f.store.usage();
    assert.equal(before.clients, 2);
    const r = f.store.dropClient("mcp_aaaaaaaaaaaaaaaa");
    assert.equal(r.frames, 2);
    assert.equal(r.freedBytes > 0, true);
    assert.deepEqual(f.store.list("mcp_aaaaaaaaaaaaaaaa"), []);
    assert.equal(f.store.list("mcp_bbbbbbbbbbbbbbbb").length, 1);
    assert.equal(f.store.usage().clients, 1);
    assert.deepEqual(f.store.dropClient("mcp_aaaaaaaaaaaaaaaa"), { freedBytes: 0, frames: 0 }, "idempotent");
  } finally {
    f.cleanup();
  }
});

test("dropAll clears every client but keeps the root", () => {
  const f = fixture();
  try {
    f.store.write(frame({ clientId: "mcp_aaaaaaaaaaaaaaaa" }));
    f.store.write(frame({ clientId: "mcp_bbbbbbbbbbbbbbbb" }));
    const r = f.store.dropAll();
    assert.equal(r.frames, 2);
    assert.equal(r.freedBytes > 0, true);
    assert.equal(f.store.usage().bytes, 0);
    assert.equal(existsSync(f.root), true);
    assert.equal(f.store.write(frame()).ok, true, "the store keeps working after Clear temp");
  } finally {
    f.cleanup();
  }
});

test("dropWrittenSync removes only what this process wrote", () => {
  const f = fixture();
  try {
    const other = join(f.root, "mcp_cccccccccccccccc");
    f.store.write(frame({ clientId: "mcp_aaaaaaaaaaaaaaaa" }));
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "000001.jpg"), jpeg());
    f.store.dropWrittenSync();
    assert.equal(existsSync(f.store.clientDir("mcp_aaaaaaaaaaaaaaaa")), false);
    assert.equal(existsSync(other), true, "another process's session is left alone");
  } finally {
    f.cleanup();
  }
});

test("sweepIdle removes a stale session and keeps an active one", () => {
  const f = fixture();
  try {
    f.store.write(frame({ clientId: "mcp_aaaaaaaaaaaaaaaa" }));
    // age the first session's files on disk
    const dir = f.store.clientDir("mcp_aaaaaaaaaaaaaaaa");
    const old = new Date(f.t0 - 3 * 3600 * 1000);
    for (const name of readdirSync(dir)) utimesSync(join(dir, name), old, old);
    utimesSync(dir, old, old);
    const fresh = createStepTrail({ root: f.root, now: () => f.t0 }); // a different process: no in-memory lastWrite
    fresh.write(frame({ clientId: "mcp_bbbbbbbbbbbbbbbb" }));
    const second = f.store.clientDir("mcp_bbbbbbbbbbbbbbbb");
    const now = new Date(f.t0);
    for (const name of readdirSync(second)) utimesSync(join(second, name), now, now);
    utimesSync(second, now, now);
    const removed = fresh.sweepIdle(60 * 60 * 1000);
    assert.deepEqual(removed, ["mcp_aaaaaaaaaaaaaaaa"]);
    assert.equal(fresh.list("mcp_bbbbbbbbbbbbbbbb").length, 1);
  } finally {
    f.cleanup();
  }
});

test("sweepIdle honours this process's own recent writes", () => {
  const f = fixture();
  try {
    f.store.write(frame());
    const dir = f.store.clientDir("mcp_0123456789abcdef");
    const old = new Date(0);
    for (const name of readdirSync(dir)) utimesSync(join(dir, name), old, old);
    // files look ancient but this process wrote a moment ago (clock says so)
    assert.deepEqual(f.store.sweepIdle(15 * 60 * 1000), []);
    f.tick(16 * 60 * 1000);
    assert.deepEqual(f.store.sweepIdle(15 * 60 * 1000), ["mcp_0123456789abcdef"]);
  } finally {
    f.cleanup();
  }
});

test("usage counts frames and bytes across clients", () => {
  const f = fixture();
  try {
    assert.deepEqual(f.store.usage(), { bytes: 0, frames: 0, clients: 0 });
    f.store.write(frame({ clientId: "mcp_aaaaaaaaaaaaaaaa", n: 1 }));
    f.store.write(frame({ clientId: "mcp_bbbbbbbbbbbbbbbb", n: 1 }));
    const u = f.store.usage();
    assert.equal(u.frames, 2);
    assert.equal(u.clients, 2);
    assert.equal(u.bytes > 2 * jpeg(100).length, true, "image bytes plus sidecars");
  } finally {
    f.cleanup();
  }
});

test("the store survives its root being removed underneath it", () => {
  const f = fixture();
  try {
    assert.equal(f.store.write(frame()).ok, true);
    rmSync(f.root, { recursive: true, force: true });
    assert.equal(f.store.write(frame({ n: 2 })).ok, true, "root is recreated");
    assert.equal(f.store.list("mcp_0123456789abcdef").length, 1);
  } finally {
    f.cleanup();
  }
});

test("a stray or partial file in a client dir does not break list/read", () => {
  const f = fixture();
  try {
    f.store.write(frame());
    const dir = f.store.clientDir("mcp_0123456789abcdef");
    writeFileSync(join(dir, "notes.txt"), "x");
    writeFileSync(join(dir, "000002.jpg.tmp"), "partial");
    writeFileSync(join(dir, "000009.json"), "{bad json");
    assert.deepEqual(f.store.list("mcp_0123456789abcdef").map((r) => r.n), [1]);
    assert.equal(readFileSync(join(dir, "notes.txt"), "utf8"), "x");
  } finally {
    f.cleanup();
  }
});

test("sanitizeUrl on the server keeps only the scheme of non-address URLs, and bounds length", () => {
  assert.equal(sanitizeUrl("data:text/html,<input value=secret>?a=1#f"), "data:…");
  assert.equal(sanitizeUrl("javascript:alert(document.cookie)"), "javascript:…");
  assert.equal(sanitizeUrl("blob:https://crm.test/uuid"), "blob:…");
  assert.equal(sanitizeUrl("mailto:jane@example.com?subject=salary"), "mailto:…");
  assert.equal(sanitizeUrl("about:blank"), "about:blank");
  assert.equal(sanitizeUrl("JAVASCRIPT:alert(1)"), "javascript:…");
  assert.ok(sanitizeUrl("https://crm.test/" + "a".repeat(2000)).length <= 300);
});

test("a data: URL sent as a frame's url is stored as its scheme only (the server does not trust the extension)", () => {
  const f = fixture();
  try {
    f.store.write(frame({ url: "data:text/html,<input value=hunter2>", target: "ok" }));
    const [row] = f.store.list("mcp_0123456789abcdef");
    assert.equal(row.url, "data:…");
    assert.equal(JSON.stringify(row).includes("hunter2"), false);
  } finally {
    f.cleanup();
  }
});

test("a root swapped for a link between writes is refused, not trusted again", { skip: process.platform === "win32" }, () => {
  const f = fixture();
  const elsewhere = join(f.base, "elsewhere");
  try {
    mkdirSync(elsewhere);
    assert.equal(f.store.write(frame()).ok, true);
    rmSync(f.root, { recursive: true, force: true });
    symlinkSync(elsewhere, f.root);
    const r = f.store.write(frame({ n: 2 }));
    assert.equal(r.ok, false);
    assert.match(r.error, /not a plain directory/);
    assert.deepEqual(readdirSync(elsewhere), [], "nothing written through the link");
  } finally {
    f.cleanup();
  }
});

test("total cap: many sessions cannot add up past it; the oldest idle sessions go, the writer stays", () => {
  const f = fixture({ maxTotalBytes: 1_000_000, maxFrameBytes: 600_000, maxBytes: 5_000_000, totalCheckEvery: 1 });
  try {
    const big = (pad) => jpeg(pad).toString("base64");
    f.store.write(frame({ clientId: "mcp_aaaaaaaaaaaaaaaa", n: 1, data: big(400_000) }));
    f.store.write(frame({ clientId: "mcp_bbbbbbbbbbbbbbbb", n: 1, data: big(400_000) }));
    // age them so "least recently active" is unambiguous: a oldest, then b
    for (const [id, hoursAgo] of [["mcp_aaaaaaaaaaaaaaaa", 3], ["mcp_bbbbbbbbbbbbbbbb", 2]]) {
      const dir = f.store.clientDir(id);
      const when = new Date(f.t0 - hoursAgo * 3600 * 1000);
      for (const name of readdirSync(dir)) utimesSync(join(dir, name), when, when);
      utimesSync(dir, when, when);
    }
    // each write now triggers the total check
    f.store.write(frame({ clientId: "mcp_cccccccccccccccc", n: 1, data: big(400_000) }));
    f.store.write(frame({ clientId: "mcp_cccccccccccccccc", n: 2, data: big(400_000) }));
    f.store.write(frame({ clientId: "mcp_cccccccccccccccc", n: 3, data: big(400_000) }));
    const clients = readdirSync(f.root).sort();
    assert.ok(!clients.includes("mcp_aaaaaaaaaaaaaaaa"), `oldest session removed: ${clients}`);
    assert.ok(clients.includes("mcp_cccccccccccccccc"), "the session that is writing is never the one removed");
    assert.ok(f.store.usage().bytes <= 1_000_000 + 1_300_000, `bounded: ${f.store.usage().bytes}`);
  } finally {
    f.cleanup();
  }
});
