// The on-page action cursor's label: what each action is called, that a label
// never carries typed text, the setting that turns it off, and the chip that
// tools with no point to aim at (scroll, tab actions) show instead.
// The renderer itself is checked in a real DOM by
// tests/fixtures/cursor/cursor-harness.html.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { ready, plain } from "./helpers/sw-harness.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const swSrc = readFileSync(resolve(here, "../extension/background/service-worker.js"), "utf8");
const info = (sw, pointer, flags) => plain(sw.run(`_cursorInfo(${JSON.stringify(pointer)}${flags === undefined ? "" : ", " + JSON.stringify(flags)})`));
const draws = (sw) => sw.calls.filter((c) => c.name === "_pageDrawActionCursor");

test("each action has a plain verb, and a kind that decides the ring", async () => {
  const sw = await ready();
  const cases = [
    [{ action: "click" }, "Click", "click"],
    [{ action: "dblclick" }, "Double-click", "click"],
    [{ action: "rightclick" }, "Right-click", "click"],
    [{ action: "middle" }, "Middle-click", "click"],
    [{ action: "hover" }, "Hover", "hover"],
    [{ action: "drag" }, "Drag", "drag"],
    [{ action: "fill" }, "Type", "key"],
    [{ action: "select" }, "Select", "click"],
    [{ action: "check" }, "Check", "click"],
    [{ action: "scroll" }, "Scroll", "click"],
    [{}, "Click", "click"],
    [{ action: "frobnicate" }, "Frobnicate", "click"],
  ];
  for (const [pointer, label, kind] of cases) {
    const i = info(sw, pointer);
    assert.equal(i.labels, true);
    assert.equal(i.label, label, JSON.stringify(pointer));
    assert.equal(i.kind, kind, JSON.stringify(pointer));
  }
});

test("a key press shows the key's name, but a lone character is hidden (it may be part of a password)", async () => {
  const sw = await ready();
  assert.equal(info(sw, { action: "press", key: "Enter" }).label, "Press Enter");
  assert.equal(info(sw, { action: "press", key: "Control+Shift+A" }).label, "Press Control+Shift+A");
  assert.equal(info(sw, { action: "press", key: "key" }).label, "Press key");
  assert.equal(info(sw, { action: "press" }).label, "Press key");
  assert.equal(info(sw, { action: "press", key: "Enter" }).kind, "key");
  assert.ok(info(sw, { action: "press", key: "x".repeat(200) }).label.length <= 30, "bounded");
});

test("the target name follows the verb, tidied and cut", async () => {
  const sw = await ready();
  assert.equal(info(sw, { action: "click", label: "Save" }).label, "Click · Save");
  assert.equal(info(sw, { action: "fill", label: "  Email \n address  " }).label, "Type · Email address");
  assert.equal(info(sw, { action: "click", label: "" }).label, "Click");
  assert.equal(info(sw, { action: "click", label: 42 }).label, "Click", "only a string is a name");
  assert.ok(info(sw, { action: "click", label: "x".repeat(300) }).label.length <= "Click · ".length + 60);
});

test("a drag can name both ends", async () => {
  const sw = await ready();
  assert.equal(info(sw, { action: "drag", label: "Alpha → Charlie" }).label, "Drag · Alpha → Charlie");
  assert.equal(info(sw, { action: "drag", label: "Popup handle" }).label, "Drag · Popup handle");
});

test("how long it stays: longer for a drag, whatever the producer asks for, a default otherwise", async () => {
  const sw = await ready();
  assert.equal(info(sw, { action: "click" }).ttl, 1200);
  assert.equal(info(sw, { action: "drag" }).ttl, 1500);
  assert.equal(info(sw, { action: "hover", ttl: 1650 }).ttl, 1650);
  assert.equal(info(sw, { action: "click", ttl: -5 }).ttl, 1200);
});

test("with the setting off it is the original circle: no label at all", async () => {
  const sw = await ready();
  assert.deepEqual(info(sw, { action: "click", label: "Save" }, { overlayActionLabels: false }), { labels: false });
  assert.deepEqual(info(sw, { action: "click" }, {}), { labels: false });
  sw.run("_applyFeatureFlags({ overlayActionLabels: false })");
  assert.deepEqual(info(sw, { action: "click", label: "Save" }), { labels: false }, "reads the live setting");
  sw.run("_applyFeatureFlags({ overlayActionLabels: true })");
  assert.equal(info(sw, { action: "click" }).labels, true);
});

test("the setting defaults on", async () => {
  const sw = await ready();
  assert.equal(sw.run("_featureFlags.overlayActionLabels"), true);
});

test("the cursor is drawn with the label, and stays as long as the label says", async () => {
  const sw = await ready();
  const seen = [];
  sw.chrome.scripting.executeScript = async (spec) => {
    seen.push(plain({ args: spec.args, name: spec.func.name }));
    return [{}];
  };
  await sw.run(`_consumeActionPointer(1, { frameId: 0, result: { success: true, _autodomPointer: { x: 40, y: 60, action: "fill", label: "Email" } } })`);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].name, "_pageDrawActionCursor");
  assert.deepEqual(seen[0].args, [{ x: 40, y: 60 }, null, { labels: true, label: "Type · Email", kind: "key", ttl: 1200 }]);
  // the producer's label is consumed, not returned to the caller
  const res = await sw.run(`_consumeActionPointer(1, { frameId: 0, result: { success: true, _autodomPointer: { x: 1, y: 2, action: "click" } } })`);
  assert.deepEqual(plain(res), { success: true });
});

test("a drag's cursor travels from the source: the source point is passed as `from`", async () => {
  const sw = await ready();
  const seen = [];
  sw.chrome.scripting.executeScript = async (spec) => (seen.push(plain(spec.args)), [{}]);
  await sw.run(`_consumeActionPointer(1, { frameId: 0, result: { _autodomPointer: { x: 500, y: 100, width: 0, height: 0, action: "drag", from: { x: 500, y: 300, width: 0, height: 0 } } } })`);
  assert.deepEqual(seen[0][0], { x: 500, y: 100 });
  assert.deepEqual(seen[0][1], { x: 500, y: 300 });
  assert.equal(seen[0][2].label, "Drag");
  assert.equal(seen[0][2].ttl, 1500);
});

// ── the glide, as step snapshots see it ─────────────────────────────────

test("the page says how long the cursor glides, and the worker remembers when it lands", async () => {
  const sw = await ready();
  const glides = [300, 0, undefined];
  sw.chrome.scripting.executeScript = async () => [{ result: glides.shift() }];
  // The cursor is drawn in the background; give the draw a moment to report.
  const draw = async () => {
    await sw.run(`_consumeActionPointer(1, { frameId: 0, result: { _autodomPointer: { x: 5, y: 6, action: "click" } } })`);
    await new Promise((r) => setTimeout(r, 10));
  };
  const before = Date.now();
  await draw();
  const lands = sw.run("_cursorSettleAt.get(1)");
  assert.ok(lands >= before + 300 && lands <= Date.now() + 300 + 100, `lands about a glide from now (${lands - before}ms)`);
  assert.ok(sw.run("_cursorGlideLeft(1)") > 200, "time left to wait for");
  await draw();
  assert.equal(sw.run("_cursorSettleAt.has(1)"), false, "a cursor that did not move leaves nothing to wait for");
  assert.equal(sw.run("_cursorGlideLeft(1)"), 0);
  sw.run("_cursorSettleAt.set(1, Date.now() + 250)");
  await draw(); // the page returned nothing (old page, hidden tab)
  assert.equal(sw.run("_cursorSettleAt.has(1)"), false);
});

test("a wait is bounded, and a closed tab is forgotten", async () => {
  const sw = await ready();
  sw.run("_cursorSettleAt.set(1, Date.now() + 60000)");
  const left = sw.run("_cursorGlideLeft(1)");
  assert.ok(left > 0 && left <= 500, `capped (${left}ms)`);
  sw.chrome.tabs.onRemoved.fire(1);
  assert.equal(sw.run("_cursorSettleAt.has(1)"), false);
});

// ── tools with no point to aim at ──────────────────────────────────────

test("scroll and tab actions show a label-only chip on the page they acted on", async () => {
  const sw = await ready();
  for (const [tool, result, expectTab, label] of [
    ["scroll", { success: true }, 1, "Scroll"],
    ["navigate", { success: true, url: "https://a.test" }, 1, "Navigate"],
    ["switch_tab", { success: true, tabId: 77 }, 77, "Switch tab"],
    ["open_new_tab", { success: true, tabId: 88 }, 88, "Open tab"],
  ]) {
    sw.calls.length = 0;
    const out = await sw.run(`_withActionChip(${JSON.stringify(tool)}, { tabId: 1 }, Promise.resolve(${JSON.stringify(result)}))`);
    assert.equal(plain(out).success, true, "the result passes through untouched");
    await new Promise((r) => setTimeout(r, 10));
    const d = draws(sw);
    assert.equal(d.length, 1, tool);
    assert.equal(d[0].target.tabId, expectTab, `${tool} draws in tab ${expectTab}`);
    assert.deepEqual(plain(d[0].args), [null, null, { labels: true, label, kind: "chip", ttl: 1200 }], tool);
  }
});

test("no chip for a failed action, a held one, the setting off, or no connection", async () => {
  const sw = await ready();
  const run = (result) => sw.run(`_withActionChip("scroll", { tabId: 1 }, Promise.resolve(${JSON.stringify(result)}))`);
  await run({ error: "no such element" });
  await run({ confirmRequired: true });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(draws(sw).length, 0);
  sw.run("_applyFeatureFlags({ overlayActionLabels: false })");
  await run({ success: true });
  sw.run("_applyFeatureFlags({ overlayActionLabels: true }); isConnected = false");
  await run({ success: true });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(draws(sw).length, 0, "off, and offline, draw nothing");
});

test("the chip never delays or changes the action's result", async () => {
  const sw = await ready();
  sw.chrome.scripting.executeScript = async () => {
    throw new Error("Cannot access a chrome:// URL");
  };
  const out = await sw.run(`_withActionChip("scroll", { tabId: 1 }, Promise.resolve({ success: true, y: 400 }))`);
  assert.deepEqual(plain(out), { success: true, y: 400 });
});

test("scroll through the real tool path draws its chip", async () => {
  const sw = await ready();
  const { result } = await sw.tool("scroll", { direction: "down" });
  assert.ok(!result.error, JSON.stringify(result));
  await new Promise((r) => setTimeout(r, 30));
  const d = draws(sw);
  assert.equal(d.length, 1, "one chip");
  assert.equal(plain(d[0].args)[2].label, "Scroll");
});

// ── every producer says what it did ─────────────────────────────────────

function body(name) {
  const start = swSrc.search(new RegExp(`^(async )?function ${name}\\b`, "m"));
  assert.ok(start >= 0, `${name} exists`);
  const rest = swSrc.slice(start + 10);
  const next = rest.search(/\n(async )?function \w+/);
  return swSrc.slice(start, start + 10 + (next < 0 ? rest.length : next));
}

test("every tool that draws the cursor names its action", () => {
  const expect = {
    toolRightClick: ['action: "rightclick"'],
    toolMiddleClick: ['action: "middle"'],
    toolForceClick: ['action: "click"'],
    toolClickByIndex: ['action: "click"'],
    toolCanvasInteract: ['action: "click"'],
    toolClickAtCoordinates: ['"dblclick"', '"rightclick"', '"middle"', '"click"'],
    _runIframeInteractInPage: ['action: "click"', 'action: "hover"'],
    toolShadowInteract: ['action: "click"', 'action: "hover"'],
    toolDragAndDrop: ['action: "drag"'],
    toolHover: ['action: "hover"'],
  };
  for (const [fn, needles] of Object.entries(expect)) {
    const src = body(fn);
    for (const n of needles) assert.ok(src.includes(n), `${fn} must say ${n}`);
  }
});

test("hover's cursor rests as long as the pointer does", () => {
  assert.match(body("toolHover"), /ttl: 1100 \+ holdMs/);
});

test("the popup has the Action cursor labels switch, wired to the flag", () => {
  const html = readFileSync(resolve(here, "../extension/popup/popup.html"), "utf8");
  const js = readFileSync(resolve(here, "../extension/popup/popup.js"), "utf8");
  const flags = readFileSync(resolve(here, "../extension/background/feature-flags.js"), "utf8");
  assert.match(html, /<input type="checkbox" id="featOverlayActionLabels"/);
  assert.match(html, /Action cursor labels/);
  assert.match(js, /featOverlayActionLabels: \["overlayActionLabels", "bool"\]/);
  assert.match(flags, /overlayActionLabels: true/);
});
