// The popup's status word comes from one pure function. These pin its rules.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(resolve(here, "../extension/background/link-status.js"), "utf8");

function load() {
  const ctx = {};
  ctx.globalThis = ctx;
  vm.runInNewContext(src, ctx);
  return ctx.AutoDOMLinkStatus;
}

const L = load();
const plain = (v) => JSON.parse(JSON.stringify(v));
const base = {
  linked: true,
  unlinkedForMs: 0,
  everLinked: true,
  helper: "ok",
  browserState: { state: "active", activeLabel: "Chrome" },
  inUse: false,
  problem: null,
};
const s = (over) => L.linkStatus({ ...base, ...over });

test("linked and idle is Ready with the Active button", () =>
  assert.deepEqual(plain(s({})), { word: "Ready", detail: "", button: "active" }));

test("clients working is In use", () => assert.equal(s({ inUse: true }).word, "In use"));

test("standby names the active browser and offers the switch", () =>
  assert.deepEqual(plain(s({ browserState: { state: "standby", activeLabel: "Ulaa" } })), {
    word: "Standby",
    detail: "Ulaa is active",
    button: "use",
  }));

test("a short drop changes nothing", () =>
  assert.equal(s({ linked: false, unlinkedForMs: L.LINK_BLIP_GRACE_MS - 1 }).word, "Ready"));

test("no helper asks for setup", () =>
  assert.deepEqual(
    plain(s({ linked: false, everLinked: false, unlinkedForMs: 60000, helper: "missing", browserState: null })),
    { word: "Set up AutoDOM", detail: L.SETUP_HINT, button: null },
  ));

test("the setup hint is the npm install line", () =>
  assert.equal(L.SETUP_HINT, "Run: npm install -g @aswincodes/autodom && autodom setup"));

test("on Windows the setup hint names two commands, no &&", () => {
  assert.equal(L.SETUP_HINT_WINDOWS, "Run npm install -g @aswincodes/autodom, then autodom setup");
  assert.equal(L.setupHintFor("win"), L.SETUP_HINT_WINDOWS);
  assert.doesNotMatch(L.setupHintFor("win"), /&&/);
  for (const p of ["mac", "linux", "other", undefined]) assert.equal(L.setupHintFor(p), L.SETUP_HINT, String(p));
});

test("a given setupHint replaces the npm line in Set up AutoDOM", () => {
  const unlinked = { linked: false, everLinked: false, unlinkedForMs: 60000, helper: "missing", browserState: null };
  const hint = "Run ./setup.sh in your AutoDOM folder, then reopen this popup.";
  assert.deepEqual(plain(s({ ...unlinked, setupHint: hint })), { word: "Set up AutoDOM", detail: hint, button: null });
  assert.equal(s({ ...unlinked, setupHint: "" }).detail, L.SETUP_HINT);
  assert.equal(s({ ...unlinked, setupHint: null }).detail, L.SETUP_HINT);
  assert.equal(s({ setupHint: hint }).detail, ""); // only the setup state uses it
});

test("first start shows Ready while the bridge starts", () =>
  assert.deepEqual(plain(s({ linked: false, everLinked: false, unlinkedForMs: 2000, browserState: null })), {
    word: "Ready",
    detail: "Starting AutoDOM…",
    button: null,
  }));

test("a bridge that never starts is a problem", () =>
  assert.equal(
    s({ linked: false, everLinked: false, unlinkedForMs: L.START_GRACE_MS, browserState: null }).word,
    "Problem",
  ));

test("an explicit problem wins over everything", () =>
  assert.deepEqual(plain(s({ problem: "x" })), { word: "Problem", detail: "x", button: null }));
