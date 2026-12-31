// drag_and_drop (and, below, hover / get_bounding_box) through the real
// service worker with a scripted page: what reaches CDP, what is refused
// before any input is sent, and what the result tells the caller.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { ready, plain } from "./helpers/sw-harness.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const swSrc = readFileSync(resolve(here, "../extension/background/service-worker.js"), "utf8");

const VIEWPORT = { w: 1000, h: 700, dpr: 1, scrollX: 0, scrollY: 0 };
const resolved = (x, y, extra = {}) => ({
  ok: true,
  mode: "element",
  point: { x, y },
  rect: { x: x - 40, y: y - 10, width: 80, height: 20 },
  tag: "DIV",
  id: "handle",
  cls: "drag-handle",
  hit: { ok: true, tag: "DIV" },
  viewport: VIEWPORT,
  frameOffset: { x: 0, y: 0 },
  animating: false,
  ...extra,
});
const collected = (extra = {}) => ({
  ok: true,
  moved: { dx: 0, dy: -80 },
  scrolled: { dx: 0, dy: 0 },
  events: { pointerdown: 1, mousedown: 1, mousemove: 12, mouseup: 1, dragstart: 0, drop: 0, selectstart: 0 },
  grabbed: { tag: "DIV", id: "handle", cls: "drag-handle", trusted: true },
  sourceConnected: true,
  selection: { before: 0, after: 0, cleared: false },
  ...extra,
});
// No hold/step/dwell delays: the engine is covered by pointer-input.test.mjs.
const FAST = { observe: false, holdMs: 0, stepDelayMs: 0, dropDelayMs: 0 };
const inputs = (sw) => sw.cdp.filter((c) => c.method.startsWith("Input.dispatch"));
const mouse = (sw) => sw.cdp.filter((c) => c.method === "Input.dispatchMouseEvent").map((c) => c.params);

function scripted(over = {}) {
  return {
    _pageDragResolve: ([s]) => (s.side === "source" ? resolved(500, 300) : resolved(500, 100)),
    _pageDragArm: () => ({ ok: true }),
    _pageDragCollect: ([s]) => ({ ...collected(), ...(s?.pointer ? { _autodomPointer: s.pointer } : {}) }),
    _pageDragHtml5: () => ({ ok: true, accepted: true }),
    _pageDragSynth: () => ({ ok: true, moves: 8 }),
    _pageCaptureStandIn: () => true,
    ...over,
  };
}

test("drag: selectors become a real press, held moves and a release over CDP", async () => {
  const sw = await ready({ scripts: scripted() });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".handle", targetSelector: ".drop", ...FAST });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.path, "cdp-mouse");
  const m = mouse(sw);
  const press = m.find((e) => e.type === "mousePressed");
  assert.deepEqual({ x: press.x, y: press.y, buttons: press.buttons }, { x: 500, y: 300, buttons: 1 });
  const moves = m.filter((e) => e.type === "mouseMoved" && e.buttons === 1);
  assert.ok(moves.length >= 8, "stepped moves with the button down");
  assert.deepEqual({ x: moves.at(-1).x, y: moves.at(-1).y }, { x: 500, y: 100 }, "ends on the target");
  assert.equal(m.at(-1).type, "mouseReleased");
  assert.deepEqual(plain(result.from), { x: 500, y: 300 });
  assert.deepEqual(plain(result.to), { x: 500, y: 100 });
  assert.equal(result.effect, true);
  assert.deepEqual(plain(result.moved), { dx: 0, dy: -80 });
  assert.equal(result.selection.suppressed, true);
});

test("drag: deltaY drags by an offset and resolves only the source", async () => {
  const sw = await ready({ scripts: scripted() });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".title", deltaY: -80, deltaX: 10, ...FAST });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual(plain(result.to), { x: 510, y: 220 });
  const sides = sw.calls.filter((c) => c.name === "_pageDragResolve").map((c) => c.args[0].side);
  assert.ok(sides.every((s) => s === "source"), `only the source is resolved: ${sides}`);
  assert.equal(mouse(sw).at(-1).y, 220);
});

test("drag: a source another element covers is refused before any input is sent", async () => {
  const sw = await ready({
    scripts: scripted({
      _pageDragResolve: ([s]) =>
        s.side === "source"
          ? { ok: false, code: "OCCLUDED", error: "OCCLUDED: .header is covered by DIV#backdrop, so a real pointer would hit that instead", occludedBy: { tag: "DIV", id: "backdrop" }, hint: "Close the popup" }
          : resolved(500, 100),
    }),
  });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".header", targetSelector: ".drop", ...FAST });
  assert.match(result.error, /^SOURCE_OCCLUDED: /);
  assert.deepEqual(plain(result.occludedBy), { tag: "DIV", id: "backdrop" });
  assert.equal(inputs(sw).length, 0, "no Input.* command was sent");
  assert.equal(sw.calls.some((c) => c.name === "_pageDragArm"), false, "page was never armed");
  assert.equal(sw.css.length, 0, "nothing was injected");
});

test("drag: an offscreen target is an error, not a drag to nowhere", async () => {
  const sw = await ready({
    scripts: scripted({
      _pageDragResolve: ([s]) => (s.side === "source" ? resolved(500, 300) : { ok: false, code: "OFFSCREEN", error: "OFFSCREEN: .drop is outside the viewport. Scroll first." }),
    }),
  });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".drop", ...FAST });
  assert.match(result.error, /^TARGET_OFFSCREEN: /);
  assert.equal(inputs(sw).length, 0);
});

test("drag: a missing source is SOURCE_NOT_FOUND, a missing endpoint is NO_ENDPOINT", async () => {
  const sw = await ready({
    scripts: scripted({ _pageDragResolve: () => ({ ok: false, code: "NOT_FOUND", error: "NOT_FOUND: no visible element for .nope" }) }),
  });
  let { result } = await sw.tool("drag_and_drop", { sourceSelector: ".nope", deltaY: 5, ...FAST });
  assert.match(result.error, /^SOURCE_NOT_FOUND: /);
  ({ result } = await sw.tool("drag_and_drop", { deltaY: 5, ...FAST }));
  assert.match(result.error, /^NO_ENDPOINT: /);
  ({ result } = await sw.tool("drag_and_drop", { sourceSelector: ".a", ...FAST }));
  assert.match(result.error, /^NO_ENDPOINT: /);
});

test("drag: a covered target warns but still drags (a drop zone can sit under the popup)", async () => {
  const sw = await ready({
    scripts: scripted({
      _pageDragResolve: ([s]) => (s.side === "source" ? resolved(500, 300) : resolved(500, 100, { hit: { ok: false, occludedBy: { tag: "DIV" } } })),
    }),
  });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".b", ...FAST });
  assert.equal(result.success, true);
  assert.ok(result.warnings.includes("target_covered"));
});

test("drag: mode html5 sends no Input.* commands", async () => {
  const sw = await ready({ scripts: scripted() });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".b", mode: "html5", ...FAST });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.path, "html5-synthetic");
  assert.equal(inputs(sw).length, 0);
  const call = sw.calls.find((c) => c.name === "_pageDragHtml5");
  assert.deepEqual(plain(call.args[0]), { from: { x: 500, y: 300 }, to: { x: 500, y: 100 } });
});

test("drag: auto falls back to synthetic events when the debugger cannot attach", async () => {
  const sw = await ready({ attachError: "Another debugger is already attached (DevTools)", scripts: scripted() });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".b", ...FAST });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.path, "synthetic-mouse", "what a press on a source that is not draggable starts");
  assert.ok(result.warnings.includes("cdp_unavailable"));
  assert.equal(inputs(sw).length, 0);
});

// ── without a real pointer: the right events, and only effects that were seen ──
const NO_POINTER = {
  Firefox: [{ gecko: true }, {}, /add-ons cannot create trusted input.*ask the user/],
  "no debugger": [{ attachError: "Another debugger is already attached (DevTools)" }, {}, /debugger could not attach.*close DevTools/],
  "a frame of another site": [{}, { frameOffset: null }, /frame is of another site.*top page/],
};
const sent = { pointerdown: 1, mousedown: 1, mousemove: 8, mouseup: 1, dragstart: 0, drop: 0, selectstart: 0 };
const dragEvents = { pointerdown: 0, mousedown: 0, mousemove: 0, mouseup: 0, dragstart: 1, drop: 1, selectstart: 0 };
const nothing = { moved: { dx: 0, dy: 0 } };
for (const [where, [setup, extra, hint]] of Object.entries(NO_POINTER)) {
  const drag = async ({ source = {}, collect = {}, page = {}, params = {} }) => {
    const sw = await ready({
      ...setup,
      scripts: scripted({
        _pageDragResolve: ([s]) => (s.side === "source" ? resolved(500, 300, { ...extra, ...source }) : resolved(500, 100, extra)),
        _pageDragCollect: () => collected(collect),
        ...page,
      }),
    });
    const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".b", ...FAST, ...params });
    assert.equal(inputs(sw).length, 0, "no real input");
    return result;
  };

  test(`drag, ${where}: a source that is not draggable gets mouse events, also in a list that looks sortable`, async () => {
    for (const dragContext of [false, true]) {
      const result = await drag({ source: { dragContext }, collect: { events: sent } });
      assert.deepEqual([result.path, result.effect], ["synthetic-mouse", true], JSON.stringify(result));
    }
  });

  test(`drag, ${where}: that events were sent is no effect, and the hint says what to do`, async () => {
    const result = await drag({ collect: { ...nothing, events: sent } });
    assert.deepEqual([result.success, result.effect], [true, false]);
    assert.match(result.hint, hint);
    assert.doesNotMatch(result.hint, /hidden or covered|SortableJS|fill_form/);
    assert.match((await drag({ collect: { ...nothing, events: sent }, params: { requireEffect: true } })).error, /^NO_EFFECT: /);
    assert.match((await drag({ collect: { ...nothing, events: sent, isRange: true, rangeChanged: false } })).hint, /fill_form/);
    assert.match((await drag({ source: { dragContext: true }, collect: { ...nothing, events: sent } })).hint, /draggable when it is pressed/);
  });

  test(`drag, ${where}: a draggable source gets drag events, and an effect only when one was seen`, async () => {
    for (const accepted of [true, false]) {
      const page = { _pageDragHtml5: () => ({ ok: true, accepted }) };
      const result = await drag({ source: { draggable: true }, collect: { ...nothing, events: dragEvents }, page });
      assert.deepEqual([result.path, result.success, result.effect], ["html5-synthetic", true, false], JSON.stringify(result));
      assert.match(result.hint, accepted ? /not certain/ : hint);
      assert.equal((await drag({ source: { draggable: true }, collect: { events: dragEvents }, page })).effect, true, "it moved");
      assert.match((await drag({ source: { draggable: true }, collect: { ...nothing, events: dragEvents }, page, params: { requireEffect: true } })).error, /^NO_EFFECT: /);
    }
  });

  test(`drag, ${where}: when the page refuses the drag of a link or picture, it gets mouse events`, async () => {
    const page = { _pageDragHtml5: () => ({ ok: true, refused: true }) };
    const result = await drag({ source: { draggable: true }, collect: { events: { ...sent, dragstart: 1 } }, page });
    assert.deepEqual([result.path, result.effect], ["synthetic-mouse", true], JSON.stringify(result));
    const html5 = await drag({ source: { draggable: true }, collect: { ...nothing, events: { ...dragEvents, drop: 0 } }, page, params: { mode: "html5" } });
    assert.deepEqual([html5.path, html5.effect], ["html5-synthetic", false]);
    assert.match(html5.hint, /refused.*dragstart/);
  });
}

test("drag: the page may capture AutoDOM's pointer in every synthetic mouse drag, and in no other", async () => {
  const drag = async (setup, scripts = {}, params = {}) => {
    const sw = await ready({ ...setup, scripts: scripted(scripts) });
    const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".b", ...FAST, ...params });
    assert.equal(result.success, true, JSON.stringify(result));
    const names = sw.calls.map((c) => c.name).filter((name) => /StandIn|Synth/.test(name));
    return { names, args: (name) => plain(sw.calls.find((c) => c.name === name)?.args) };
  };
  for (const setup of [{ gecko: true }, { attachError: "Another debugger is already attached" }]) {
    const { names, args } = await drag(setup);
    assert.deepEqual(names, ["_pageCaptureStandIn", "_pageDragSynth"], "just before the press");
    const [key, id] = args("_pageCaptureStandIn");
    assert.deepEqual(args("_pageDragSynth")[0].capture, { key, id });
  }
  const without = await drag({ gecko: true }, { _pageCaptureStandIn: () => false });
  assert.equal(without.args("_pageDragSynth")[0].capture, undefined, "a page that has locked its functions is dragged on as before");
  assert.deepEqual((await drag({})).names, [], "a real pointer needs none");
  assert.deepEqual((await drag({ gecko: true }, {}, { mode: "html5" })).names, []);
});

// _pageCaptureStandIn as code of a page.
function capturePage(key = "k") {
  const body = swSrc.slice(swSrc.indexOf("function _pageCaptureStandIn"));
  const source = body.slice(0, body.indexOf("\n}\n") + 2);
  const calls = [];
  const timers = new Map();
  class Element extends EventTarget {
    isConnected = true;
    setPointerCapture(id) { calls.push(["set", id]); }
    releasePointerCapture(id) { calls.push(["release", id]); }
    hasPointerCapture(id) { calls.push(["has", id]); return false; }
  }
  class PointerEvent extends Event {
    constructor(type, init) { super(type, init); Object.assign(this, { pointerId: init.pointerId }); }
  }
  const window = new EventTarget();
  const document = new EventTarget();
  let last = 0;
  const setTimeout = (fn) => (timers.set(++last, fn), last);
  const start = new Function("window", "document", "Element", "PointerEvent", "setTimeout", "clearTimeout", `return ${source}`)(window, document, Element, PointerEvent, setTimeout, (id) => timers.delete(id));
  const own = Object.getOwnPropertyDescriptors(Element.prototype);
  const log = [];
  const hear = (name, target) => {
    for (const type of ["gotpointercapture", "lostpointercapture", "k-at"]) target.addEventListener(type, () => log.push(`${name} ${type}`));
    return target;
  };
  hear("document", document);
  assert.equal(start(key, 99, 1000, []), true);
  return {
    Element, calls, timers, log, start, window,
    element: (name) => hear(name, new Element()),
    ask: (detail) => (log.length = 0, window.dispatchEvent(new CustomEvent("k", { detail })), log.splice(0)),
    isOwn: () => ["setPointerCapture", "releasePointerCapture", "hasPointerCapture"].map((name) => Element.prototype[name] === own[name].value),
  };
}

test("capture: the events come before the next pointer event, once, and the last one that asked has the pointer", () => {
  const page = capturePage();
  const [a, b] = [page.element("a"), page.element("b")];
  assert.deepEqual(page.ask("next"), [], "nobody asked");
  a.setPointerCapture(99);
  assert.equal(a.hasPointerCapture(99), true, "at once");
  assert.deepEqual(page.ask("next"), ["a gotpointercapture", "a k-at"]);
  assert.deepEqual(page.ask("next"), ["a k-at"]);
  b.setPointerCapture("99");
  assert.deepEqual([a.hasPointerCapture(99), b.hasPointerCapture(99)], [false, true]);
  assert.deepEqual(page.ask("next"), ["a lostpointercapture", "b gotpointercapture", "b k-at"]);
  a.releasePointerCapture(99);
  assert.deepEqual(page.ask("next"), ["b k-at"], "it was not a's to release");
  assert.deepEqual(page.ask("up"), ["b lostpointercapture"]);
  assert.equal(b.hasPointerCapture(99), false);
  assert.deepEqual(page.calls, [], "the browser was not asked about our pointer");
});

test("capture: an element that leaves the page loses the pointer", () => {
  const page = capturePage();
  const a = page.element("a");
  a.setPointerCapture(99);
  page.ask("next");
  a.isConnected = false;
  assert.deepEqual(page.ask("next"), ["document lostpointercapture"]);
  assert.throws(() => a.setPointerCapture(99), { name: "InvalidStateError" });
});

test("capture: every other pointer is the browser's, and so are the functions after the drag", () => {
  const page = capturePage();
  const a = page.element("a");
  const saved = a.setPointerCapture;
  assert.deepEqual([saved.name, saved.length], ["setPointerCapture", 1]);
  a.setPointerCapture(1);
  a.hasPointerCapture(0);
  a.releasePointerCapture(1);
  assert.deepEqual(page.calls.splice(0), [["set", 1], ["has", 0], ["release", 1]]);
  page.ask("off");
  assert.deepEqual(page.isOwn(), [true, true, true]);
  assert.equal(page.timers.size, 0);
  saved.call(a, 99);
  assert.deepEqual(page.calls, [["set", 99]], "also one that the page has kept");
});

test("capture: it ends by itself when nobody ends it, and leaves what the page has put there", () => {
  const page = capturePage();
  page.ask("next");
  assert.equal(page.timers.size, 1, "one timer, set anew by each event");
  const mine = (page.Element.prototype.hasPointerCapture = () => true);
  [...page.timers.values()][0]();
  assert.deepEqual(page.isOwn(), [true, true, false]);
  assert.equal(page.Element.prototype.hasPointerCapture, mine);
});

// The drag events a page is sent, by the real page function.
test("drag: once the page has refused the drag, no other drag event is sent", () => {
  const body = swSrc.slice(swSrc.indexOf("function _pageDragHtml5"));
  const run = (cancels) => {
    const log = [];
    const element = { dispatchEvent: (e) => (log.push(e.type), !cancels.includes(e.type)) };
    class DragEvent { constructor(type) { this.type = type; } }
    const page = { __autodomDragEls: { source: element, target: element } };
    const fn = new Function("globalThis", "document", "window", "DataTransfer", "DragEvent", `return ${body.slice(0, body.indexOf("\n}\n") + 2)}`)(page, {}, {}, class {}, DragEvent);
    return [fn({ from: { x: 1, y: 1 }, to: { x: 2, y: 2 } }), log];
  };
  assert.deepEqual(run(["dragstart"]), [{ ok: true, refused: true }, ["dragstart"]]);
  const all = ["dragstart", "dragenter", "dragover", "drop", "dragend"];
  assert.deepEqual(run(["dragover"]), [{ ok: true, accepted: true }, all]);
  assert.deepEqual(run([]), [{ ok: true, accepted: false }, all]);
});

test("drag: a source that is still moving by itself is said, since its effect may be its own", async () => {
  const sw = await ready({ gecko: true, scripts: scripted({ _pageDragResolve: ([s]) => resolved(500, s.side === "source" ? 300 : 100, { animating: s.side === "source" }) }) });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".b", ...FAST, waitStable: false });
  assert.ok(result.warnings.includes("source_still_moving"), JSON.stringify(result));
});

test("drag: a call that is cancelled sends no drop any more", async () => {
  const cancelled = async (setup, scripts, at, cdp) => {
    const abort = new AbortController();
    const stop = (name, then) => (...args) => (at === name && abort.abort("client_cancelled"), then(...args));
    const sw = await ready({ ...setup, scripts: scripted(Object.fromEntries(Object.entries(scripts).map(([name, fn]) => [name, stop(name, fn)]))), ...(cdp && { cdp: cdp(abort) }) });
    sw.ctx.__signal = abort.signal;
    const result = await sw.run(`toolDragAndDrop(${JSON.stringify({ sourceSelector: ".a", targetSelector: ".b", ...FAST })}, _makeCallContext({ origin: "bridge", signal: __signal }))`);
    assert.equal(result.error, "CANCELLED", JSON.stringify(plain(result)));
    assert.ok(sw.calls.some((c) => c.name === "_pageDragCollect"), "the page's listeners are gone");
    return sw;
  };
  const arm = { _pageDragArm: () => ({ ok: true }) };
  let sw = await cancelled({ gecko: true }, arm, "_pageDragArm");
  assert.equal(sw.calls.some((c) => /Synth|Html5|StandIn/.test(c.name)), false);
  sw = await cancelled({ gecko: true }, { _pageCaptureStandIn: () => true }, "_pageCaptureStandIn");
  assert.deepEqual(plain(sw.calls.filter((c) => c.name === "_pageDragSynth").map((c) => c.args[0].giveUp)), [true], "only takes the stand-in out");
  // A real pointer: back to where it began, and let go there.
  let moves = 0;
  sw = await cancelled({}, arm, null, (abort) => ({ "Input.dispatchMouseEvent": (p) => (p.type === "mouseMoved" && p.buttons && ++moves === 2 && abort.abort("client_cancelled"), {}) }));
  assert.equal(moves, 3);
  assert.deepEqual(mouse(sw).slice(-2).map((p) => [p.type, p.x, p.y]), [["mouseMoved", 500, 300], ["mouseReleased", 500, 300]]);
});

test("drag: the target of an earlier drag is forgotten when the next one begins", () => {
  const body = swSrc.slice(swSrc.indexOf("function _pageDragResolve"));
  const old = {};
  const page = { __autodomDragEls: { source: old, target: old } };
  const resolveEnd = new Function("globalThis", `return ${body.slice(0, body.indexOf("\n}\n") + 2)}`)(page);
  const stub = { innerWidth: 1, innerHeight: 1, devicePixelRatio: 1, scrollX: 0, scrollY: 0 };
  Object.assign(globalThis, stub);
  try {
    resolveEnd({ side: "source", selector: "#a" });
  } catch (_) {} // there is no page to look in
  for (const name of Object.keys(stub)) delete globalThis[name];
  assert.deepEqual(page.__autodomDragEls, {});
});

test("capture: of two drags that overlap neither leaves its functions behind", () => {
  for (const order of [["a", "b"], ["b", "a"]]) {
    const page = capturePage("a");
    page.start("b", 99, 1000, ["a", "gone"]);
    for (const key of order) page.window.dispatchEvent(new CustomEvent(key, { detail: "off" }));
    assert.deepEqual(page.isOwn(), [true, true, true], order.join());
    assert.equal(page.timers.size, 0);
  }
});

test("capture: a drag that cannot begin takes the stand-in out at once", async () => {
  const body = swSrc.slice(swSrc.indexOf("async function _pageDragSynth"));
  const source = body.slice(0, body.indexOf("\n}\n") + 2);
  for (const [spec, st] of [[{ onlyIfUntouched: true }, { counts: { mousedown: 1 } }], [{ giveUp: true }], [{}]]) {
    const said = [];
    const window = new EventTarget();
    window.addEventListener("k", (e) => said.push(e.detail));
    const fn = new Function("globalThis", "window", "document", `return ${source}`)({ __autodomDrag: st }, window, { elementFromPoint: () => null });
    const result = await fn({ from: { x: 1, y: 1 }, to: { x: 9, y: 9 }, capture: { key: "k", id: 99 }, ...spec });
    assert.equal(result.ok, false);
    assert.deepEqual(said, ["off"], JSON.stringify(spec));
  }
});

test("drag: mode html5 has no effect where the page took no part, and one where something moved", async () => {
  for (const [collect, effect] of [[nothing, false], [{}, true], [{ ...nothing, sourceConnected: false }, true]]) {
    const sw = await ready({ scripts: scripted({ _pageDragHtml5: () => ({ ok: true, accepted: false }), _pageDragCollect: () => collected({ events: dragEvents, ...collect }) }) });
    const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".b", mode: "html5", ...FAST });
    assert.equal(result.effect, effect, JSON.stringify(result));
    if (!effect) assert.match(result.hint, /took no part.*mode:"auto"/);
  }
});

test("drag: a native slider that a real pointer set counts as an effect", async () => {
  const sw = await ready({ scripts: scripted({ _pageDragCollect: () => collected({ ...nothing, isRange: true, rangeChanged: true }) }) });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: "#range", deltaX: 80, ...FAST });
  assert.deepEqual([result.path, result.effect, result.hint], ["cdp-mouse", true, undefined]);
});

test("drag: mode mouse does not fall back, it says why", async () => {
  const sw = await ready({ attachError: "Another debugger is already attached (DevTools)", scripts: scripted() });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".b", mode: "mouse", ...FAST });
  assert.match(result.error, /Trusted drag unavailable/);
  assert.equal(sw.calls.some((c) => c.name === "_pageDragHtml5"), false);
});

test("drag: a native HTML5 drag the browser intercepts continues as drag events and drops", async () => {
  const data = { items: [{ mimeType: "text/plain", data: "row-3" }], dragOperationsMask: 1 };
  let held = 0;
  let outcome = { sourceConnected: false }; // the page took the row out
  const sw = await ready({
    scripts: scripted({ _pageDragCollect: () => collected({ moved: null, events: { dragstart: 1, drop: 1, mousedown: 1 }, ...outcome }) }),
    cdp: {
      "Input.dispatchMouseEvent": (p, chrome) => {
        if (p.type === "mouseMoved" && p.buttons === 1 && ++held === 2) chrome.debugger.onEvent.fire({ tabId: 1 }, "Input.dragIntercepted", { data });
        return {};
      },
    },
  });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".row", targetSelector: ".slot", ...FAST });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.path, "cdp-html5");
  const o = sw.order.filter((e) => /dragEnter|drop|mouseReleased/.test(e));
  assert.deepEqual(o, ["cdp:Input.dispatchDragEvent:dragEnter", "cdp:Input.dispatchDragEvent:drop", "cdp:Input.dispatchMouseEvent:mouseReleased"]);
  assert.equal(result.effect, true);

  // The browser's own dragstart and drop say only that the page allowed it.
  const again = async (moved, params) => {
    outcome = { moved };
    held = 0;
    return (await sw.tool("drag_and_drop", { sourceSelector: ".row", targetSelector: ".slot", ...FAST, ...params })).result;
  };
  const still = await again({ dx: 0, dy: 0 });
  assert.deepEqual([still.path, still.success, still.effect], ["cdp-html5", true, false]);
  assert.match(still.hint, /not certain.*no change that it can put down to the drop/);
  assert.match((await again({ dx: 0, dy: 0 }, { requireEffect: true })).error, /^NO_EFFECT: .*not certain/);
  assert.equal((await again({ dx: 0, dy: 40 })).effect, true);
  outcome = { targetChanged: true };
  held = 0;
  const { result: changed } = await sw.tool("drag_and_drop", { sourceSelector: ".row", targetSelector: ".slot", ...FAST, requireEffect: true });
  assert.deepEqual([changed.effect, changed.hint, "targetChanged" in changed], [true, undefined, false], "what the drop did to its target");
});

test("drag: no visible change is success with a hint, and requireEffect makes it an error", async () => {
  const still = collected({ moved: { dx: 0, dy: 0 }, events: { mousedown: 1, mousemove: 12, mouseup: 1, dragstart: 0, drop: 0 } });
  const sw = await ready({ scripts: scripted({ _pageDragCollect: () => still }) });
  let { result } = await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".b", ...FAST });
  assert.equal(result.success, true);
  assert.equal(result.effect, false);
  assert.match(result.hint, /the source did not move/);
  ({ result } = await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".b", requireEffect: true, ...FAST }));
  assert.match(result.error, /^NO_EFFECT: /);
  assert.equal(result.success, false);
});

test("drag: a draggable source that saw no dragstart suggests mode html5", async () => {
  const sw = await ready({
    scripts: scripted({
      _pageDragResolve: ([s]) => (s.side === "source" ? resolved(500, 300, { draggable: true }) : resolved(500, 100)),
      _pageDragCollect: () => collected({ moved: { dx: 0, dy: 0 }, events: { mousedown: 1, mousemove: 3 } }),
    }),
  });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".b", ...FAST });
  assert.equal(result.effect, false);
  assert.match(result.hint, /mode:"html5"/);
});

test("drag: text selection is blocked for exactly the length of the gesture", async () => {
  const sw = await ready({ scripts: scripted() });
  await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".b", ...FAST });
  const o = sw.order;
  const insert = o.indexOf("css:insert");
  const press = o.indexOf("cdp:Input.dispatchMouseEvent:mousePressed");
  const release = o.indexOf("cdp:Input.dispatchMouseEvent:mouseReleased");
  const remove = o.indexOf("css:remove");
  assert.ok(insert >= 0 && insert < press, "CSS goes in before the press");
  assert.ok(remove > release, "and comes out after the release");
  assert.match(sw.css[0].css, /user-select:\s*none/);
  assert.equal(sw.css[0].origin, "USER");
  // The page is armed before the press and collected after the release.
  assert.ok(o.indexOf("script:_pageDragArm") < press);
  assert.ok(o.indexOf("script:_pageDragCollect") > release);
});

test("drag: selectText:true leaves selection alone", async () => {
  const sw = await ready({ scripts: scripted() });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".b", selectText: true, ...FAST });
  assert.equal(sw.css.length, 0);
  assert.equal(result.selection.suppressed, false);
  assert.deepEqual(plain(sw.calls.find((c) => c.name === "_pageDragArm").args[0]), { selectText: true });
});

test("drag: the gesture cleans up when CDP fails mid-way, and the error says what happened", async () => {
  let n = 0;
  const sw = await ready({
    scripts: scripted(),
    cdp: {
      "Input.dispatchMouseEvent": (p) => {
        if (p.type === "mouseMoved" && p.buttons === 1 && ++n === 3) throw new Error("Debugger is not attached to the tab");
        return {};
      },
    },
  });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".b", ...FAST });
  assert.match(result.error, /Debugger is not attached/);
  assert.equal(mouse(sw).at(-1).type, "mouseReleased", "button released");
  assert.ok(sw.css.some((c) => c.op === "remove"), "selection CSS removed");
  assert.ok(sw.calls.some((c) => c.name === "_pageDragCollect"), "page listeners removed");
});

test("drag: from screenshot maps through the last screenshot's geometry", async () => {
  const sw = await ready({ scripts: scripted() });
  let { result } = await sw.tool("drag_and_drop", { sourceX: 40, sourceY: 30, deltaY: -10, from: "screenshot", ...FAST });
  assert.match(result.error, /No screenshot of this tab/);
  sw.run("_lastShotGeometry.set(1, { originX: 100, originY: 50, scale: 0.5 })");
  ({ result } = await sw.tool("drag_and_drop", { sourceX: 40, sourceY: 30, deltaY: -10, from: "screenshot", ...FAST }));
  assert.equal(result.success, true, JSON.stringify(result));
  const spec = sw.calls.find((c) => c.name === "_pageDragResolve").args[0];
  assert.deepEqual(plain(spec.doc), { x: 180, y: 110 }, "document point = origin + px / scale");
});

test("drag: raw x/y endpoints and offsets are passed to the resolver", async () => {
  const sw = await ready({ scripts: scripted() });
  await sw.tool("drag_and_drop", { sourceX: 200, sourceY: 120, targetSelector: ".slot", targetOffsetY: 6, ...FAST });
  const [src, tgt] = sw.calls.filter((c) => c.name === "_pageDragResolve").map((c) => c.args[0]);
  assert.equal(src.x, 200);
  assert.equal(src.y, 120);
  assert.equal(src.selector, null);
  assert.equal(tgt.selector, ".slot");
  assert.equal(tgt.oy, 6);
  assert.equal(tgt.soft, true, "a covered target only warns");
  assert.equal(src.soft, false);
});

test("drag: @eN refs are sent as refs", async () => {
  const sw = await ready({ scripts: scripted() });
  await sw.tool("drag_and_drop", { sourceSelector: "@e12", targetRef: "@e40", ...FAST });
  const [src, tgt] = sw.calls.filter((c) => c.name === "_pageDragResolve").map((c) => c.args[0]);
  assert.equal(src.ref, "e12");
  assert.equal(src.selector, null);
  assert.equal(tgt.ref, "e40");
});

test("drag: a sliding popup is measured again until two reads agree", async () => {
  let reads = 0;
  const sw = await ready({
    scripts: scripted({
      _pageDragResolve: ([s]) => {
        if (s.side !== "source") return resolved(500, 100);
        reads++;
        // Slides in for three reads, then holds still.
        const y = reads <= 3 ? 400 - reads * 50 : 250;
        return resolved(500, y, { animating: reads < 5 });
      },
    }),
  });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".title", targetSelector: ".b", ...FAST });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.ok(reads >= 4, `re-measured while animating (${reads} reads)`);
  assert.equal(result.from.y, 250, "uses the settled position");
});

test("drag: waitStable:false measures once", async () => {
  let reads = 0;
  const sw = await ready({
    scripts: scripted({
      _pageDragResolve: ([s]) => {
        if (s.side === "source") reads++;
        return resolved(500, s.side === "source" ? 300 : 100, { animating: true });
      },
    }),
  });
  await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".b", waitStable: false, ...FAST });
  assert.equal(reads, 1);
});

test("drag: a hidden tab gets focus emulation for the gesture", async () => {
  const sw = await ready({ tab: { active: false }, scripts: scripted() });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".b", ...FAST });
  assert.equal(result.tabVisible, false);
  const focus = sw.cdp.filter((c) => c.method === "Emulation.setFocusEmulationEnabled").map((c) => c.params.enabled);
  assert.deepEqual(focus, [true, false]);
});

test("drag: frame targets are resolved, armed and collected in that frame", async () => {
  const sw = await ready({ scripts: scripted() });
  await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".b", frameId: 3, ...FAST });
  for (const name of ["_pageDragResolve", "_pageDragArm", "_pageDragCollect"]) {
    const call = sw.calls.find((c) => c.name === name);
    assert.deepEqual(plain(call.target), { tabId: 1, frameIds: [3] }, name);
  }
  assert.deepEqual(plain(sw.css[0].target), { tabId: 1, frameIds: [3] }, "selection CSS goes into the same frame");
});

test("drag: the debugger session is released when nothing else holds it", async () => {
  const sw = await ready({ scripts: scripted() });
  await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".b", ...FAST });
  assert.equal(sw.detached.length, 1);
});

test("drag: the library handshake (needLib) retries once after injecting the lib", async () => {
  let first = true;
  const sw = await ready({
    scripts: scripted({
      _pageDragResolve: ([s]) => {
        if (s.ref && first) {
          first = false;
          return { ok: false, needLib: true };
        }
        return resolved(500, s.side === "source" ? 300 : 100);
      },
      _pageWfLib: () => ({ ok: true }),
    }),
  });
  const { result } = await sw.tool("drag_and_drop", { sourceRef: "@e1", targetSelector: ".b", ...FAST });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.ok(sw.order.includes("script:_pageWfLib"));
});

test("drag: legacy two-selector calls and the browser_drag alias still work", async () => {
  const sw = await ready({ scripts: scripted() });
  let { result } = await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".b", ...FAST });
  assert.equal(result.success, true);
  ({ result } = await sw.tool("browser_drag", { startTarget: ".a", endTarget: ".b" }));
  assert.equal(result.success, true, JSON.stringify(result));
});

test("quick mode no longer sends x/y to tools that only read selectors", () => {
  assert.doesNotMatch(swSrc, /executeAgentTool\("click", \{ x:/);
  assert.doesNotMatch(swSrc, /executeAgentTool\("right_click", \{ x:/);
  assert.match(swSrc, /executeAgentTool\("click_at_coordinates", \{ x: qcmd\.x, y: qcmd\.y \}/);
  assert.match(swSrc, /executeAgentTool\("drag_and_drop", \{ sourceX: qcmd\.x1/);
  assert.match(swSrc, /executeAgentTool\("hover", \{ x: qcmd\.x, y: qcmd\.y, trusted: true \}/, "typed coordinates have no element: real pointer");
});

// ── hover ──────────────────────────────────────────────────────────────

const hoverScripts = (over = {}) => ({
  ...scripted(),
  _pageHoverReport: ([s]) => ({ ok: true, hovered: true, ...(s?.pointer ? { _autodomPointer: s.pointer } : {}) }),
  _pageWfRunAction: () => ({ ok: true, via: "document", tag: "BUTTON" }),
  _pageDragResolve: () => resolved(400, 220, { id: "menu-btn", tag: "BUTTON" }),
  ...over,
});
const HOVER = { observe: false, holdMs: 0 };

test("hover: without a debugger session it stays synthetic (workflow lib)", async () => {
  const sw = await ready({ scripts: hoverScripts() });
  const { result } = await sw.tool("hover", { selector: "#menu-btn", ...HOVER });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.trusted, undefined);
  assert.equal(inputs(sw).length, 0);
  assert.ok(sw.calls.some((c) => c.name === "_pageWfRunAction"));
});

test("hover: with a debugger session attached it moves a real pointer onto the element", async () => {
  const sw = await ready({ scripts: hoverScripts() });
  sw.run("_debuggerAttached.add(1)");
  const { result } = await sw.tool("hover", { selector: "#menu-btn", ...HOVER });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.path, "cdp-mouse");
  assert.equal(result.trusted, true);
  assert.equal(result.hovered, true, "reports whether the element is :hover now");
  const m = mouse(sw);
  assert.equal(m.length, 2);
  for (const e of m) {
    assert.equal(e.type, "mouseMoved");
    assert.equal(e.buttons, 0, "a hover moves with no button down");
  }
  assert.deepEqual({ x: m[1].x, y: m[1].y }, { x: 400, y: 220 });
  assert.equal(m[0].x, 392, "arrives from 8px away so the target sees mouseenter");
  assert.equal(sw.calls.some((c) => c.name === "_pageWfRunAction"), false, "no synthetic events");
});

test("hover: on a hidden tab the page is told it has focus, and the emulation is switched off after", async () => {
  const sw = await ready({ scripts: hoverScripts(), tab: { active: false } });
  sw.run("_debuggerAttached.add(1)");
  const { result } = await sw.tool("hover", { selector: "#menu-btn", ...HOVER });
  assert.equal(result.trusted, true, JSON.stringify(result));
  const focus = sw.cdp.filter((c) => c.method === "Emulation.setFocusEmulationEnabled").map((c) => c.params.enabled);
  assert.deepEqual(focus, [true, false]);
});

test("hover: the tab in front of a hidden window is told so too, and the result says the page is hidden", async () => {
  const sw = await ready({ scripts: hoverScripts({ _pageDragResolve: () => resolved(400, 220, { pageVisible: false }) }) });
  sw.run("_debuggerAttached.add(1)");
  const { result } = await sw.tool("hover", { selector: "#menu-btn", ...HOVER });
  assert.equal(result.trusted, true, JSON.stringify(result));
  assert.deepEqual(plain(result.warnings), ["page_hidden"]);
  assert.deepEqual(focusEmulation(sw), [true, false]);
});

test("hover: a page that shows gets no focus emulation and no warning", async () => {
  const sw = await ready({ scripts: hoverScripts({ _pageDragResolve: () => resolved(400, 220, { pageVisible: true, pageFocused: false }) }) });
  const { result } = await sw.tool("hover", { selector: "#menu-btn", trusted: true, ...HOVER });
  assert.equal(result.warnings, undefined);
  assert.deepEqual(focusEmulation(sw), []);
});

test("hover: a stalled move on a hidden page keeps the page_hidden warning", async () => {
  const sw = await ready({
    scripts: hoverScripts({ _pageDragResolve: () => resolved(400, 220, { pageVisible: false }) }),
    tab: { active: false },
    cdp: { "Input.dispatchMouseEvent": () => new Promise(() => {}) },
  });
  sw.run("_debuggerAttached.add(1)");
  let { result } = await sw.tool("hover", { selector: "#menu-btn", ...HOVER });
  assert.deepEqual(plain(result.warnings), ["page_hidden", "trusted_input_stalled"]);
  ({ result } = await sw.tool("hover", { selector: "#menu-btn", ...HOVER }));
  assert.deepEqual(plain(result.warnings), ["page_hidden"], "synthetic from the start, and says why");
});

test("hover: a move Chrome holds back on a hidden tab falls back to synthetic events, and stays synthetic", async () => {
  const sw = await ready({
    scripts: hoverScripts(),
    tab: { active: false },
    cdp: { "Input.dispatchMouseEvent": () => new Promise(() => {}) },
  });
  sw.run("_debuggerAttached.add(1)");
  const t0 = Date.now();
  let { result } = await sw.tool("hover", { selector: "#menu-btn", ...HOVER });
  assert.ok(Date.now() - t0 < 3000, `bounded (${Date.now() - t0}ms), not the 30 s bridge deadline`);
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual(result.warnings, ["trusted_input_stalled"]);
  assert.ok(sw.calls.some((c) => c.name === "_pageWfRunAction" || c.name === "_pageWfObserveAct"), "synthetic events sent");
  // The next hover on the same hidden tab does not try the real pointer again.
  sw.cdp.length = 0;
  ({ result } = await sw.tool("hover", { selector: "#menu-btn", ...HOVER }));
  assert.equal(result.success, true);
  assert.equal(mouse(sw).length, 0);
  // Asked for a real pointer, it says why it cannot have one.
  ({ result } = await sw.tool("hover", { selector: "#menu-btn", trusted: true, ...HOVER }));
  assert.match(result.error, /^HOVER_STUCK/);
});

test("hover: trusted:true forces the real pointer, trusted:false forces synthetic", async () => {
  const sw = await ready({ scripts: hoverScripts() });
  let { result } = await sw.tool("hover", { selector: "#a", trusted: true, ...HOVER });
  assert.equal(result.path, "cdp-mouse", JSON.stringify(result));
  sw.run("_debuggerAttached.add(1)");
  sw.cdp.length = 0;
  ({ result } = await sw.tool("hover", { selector: "#a", trusted: false, ...HOVER }));
  assert.equal(result.success, true);
  assert.equal(inputs(sw).length, 0);
});

test("hover: a covered target is an error, never a hover on the overlay", async () => {
  const sw = await ready({
    scripts: hoverScripts({
      _pageDragResolve: () => ({ ok: false, code: "OCCLUDED", error: "OCCLUDED: #btn is covered by DIV#backdrop, so a real pointer would hit that instead", occludedBy: { tag: "DIV", id: "backdrop" } }),
    }),
  });
  const { result } = await sw.tool("hover", { selector: "#btn", trusted: true, ...HOVER });
  assert.match(result.error, /^OCCLUDED: /);
  assert.deepEqual(plain(result.occludedBy), { tag: "DIV", id: "backdrop" });
  assert.equal(inputs(sw).length, 0);
});

test("hover: a target the top document does not have falls back to the context search (frames, shadow)", async () => {
  const sw = await ready({
    scripts: hoverScripts({ _pageDragResolve: () => ({ ok: false, code: "NOT_FOUND", error: "NOT_FOUND: no visible element for #in-frame" }) }),
  });
  sw.run("_debuggerAttached.add(1)");
  const { result } = await sw.tool("hover", { selector: "#in-frame", ...HOVER });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.ok(sw.calls.some((c) => c.name === "_pageWfRunAction"), "synthetic path searched every context");
  assert.equal(inputs(sw).length, 0);
});

test("hover: trusted:true with a missing target is an error, not a silent synthetic hover", async () => {
  const sw = await ready({
    scripts: hoverScripts({ _pageDragResolve: () => ({ ok: false, code: "NOT_FOUND", error: "NOT_FOUND: no visible element for #x" }) }),
  });
  const { result } = await sw.tool("hover", { selector: "#x", trusted: true, ...HOVER });
  assert.match(result.error, /^NOT_FOUND: /);
});

test("hover: x/y needs a real pointer, and says so otherwise", async () => {
  const sw = await ready({ scripts: hoverScripts({ _pageDragResolve: () => resolved(120, 60, { mode: "point", tag: "A" }) }) });
  let { result } = await sw.tool("hover", { x: 120, y: 60, trusted: true, ...HOVER });
  assert.equal(result.success, true, JSON.stringify(result));
  const last = plain(mouse(sw).at(-1));
  assert.deepEqual({ type: last.type, x: last.x, y: last.y, buttons: last.buttons }, { type: "mouseMoved", x: 120, y: 60, buttons: 0 });
  ({ result } = await sw.tool("hover", { x: 120, y: 60, trusted: false, ...HOVER }));
  assert.match(result.error, /needs a real pointer/);
});

test("hover: needs a target", async () => {
  const sw = await ready({ scripts: hoverScripts() });
  const { result } = await sw.tool("hover", { ...HOVER });
  assert.match(result.error, /^NO_ENDPOINT: /);
});

test("hover: a >>> chain is a shadow-root path, and trusted debugger failure is explained", async () => {
  const sw = await ready({ attachError: "Another debugger is already attached", scripts: hoverScripts() });
  const { result } = await sw.tool("hover", { selector: "app-shell >>> menu-bar >>> button.save", trusted: true, ...HOVER });
  assert.match(result.error, /Trusted hover unavailable/);
  const spec = sw.calls.find((c) => c.name === "_pageDragResolve").args[0];
  assert.equal(spec.selector, "button.save");
  assert.deepEqual(plain(spec.hostPath), ["app-shell", "menu-bar"]);
});

test("hover: dwells holdMs on the target before reporting", async () => {
  const sw = await ready({ scripts: hoverScripts() });
  const t0 = Date.now();
  await sw.tool("hover", { selector: "#a", trusted: true, observe: false, holdMs: 250 });
  assert.ok(Date.now() - t0 >= 240, "waited for hover-intent");
});

// ── get_bounding_box ───────────────────────────────────────────────────

const measuredEl = (extra = {}) => ({
  ok: true,
  mode: "element",
  point: { x: 120, y: 85 },
  rect: { x: 100, y: 80, width: 40, height: 10 },
  tag: "DIV",
  id: "t",
  visible: true,
  inViewport: true,
  hit: { ok: true, tag: "DIV", id: "t" },
  animating: false,
  viewport: { w: 1000, h: 700, dpr: 2, scrollX: 5, scrollY: 300 },
  frameOffset: { x: 0, y: 0 },
  ...extra,
});

test("get_bounding_box: keeps the old keys and adds center, pageRect, scroll and hit", async () => {
  const sw = await ready({ scripts: { _pageDragResolve: () => measuredEl() } });
  const { result } = await sw.tool("get_bounding_box", { selector: "#t" });
  for (const [k, v] of Object.entries({ x: 100, y: 80, width: 40, height: 10, top: 80, right: 140, bottom: 90, left: 100 })) assert.equal(result[k], v, k);
  assert.deepEqual(plain(result.center), { x: 120, y: 85 });
  assert.deepEqual(plain(result.pageRect), { x: 105, y: 380, width: 40, height: 10 });
  assert.deepEqual(plain(result.scroll), { x: 5, y: 300 });
  assert.equal(result.dpr, 2);
  assert.deepEqual(plain(result.viewport), { w: 1000, h: 700 });
  assert.equal(result.visible, true);
  assert.equal(result.inViewport, true);
  assert.deepEqual(plain(result.hit), { occluded: false, tag: "DIV", id: "t" });
});

test("get_bounding_box: measures, never refuses (measure + soft), and scrolls only on request", async () => {
  const sw = await ready({ scripts: { _pageDragResolve: () => measuredEl() } });
  await sw.tool("get_bounding_box", { selector: "#t" });
  let spec = sw.calls.find((c) => c.name === "_pageDragResolve").args[0];
  assert.equal(spec.measure, true);
  assert.equal(spec.soft, true);
  assert.equal(spec.allowScroll, false);
  sw.calls.length = 0;
  await sw.tool("get_bounding_box", { selector: "#t", scrollIntoView: true });
  spec = sw.calls.find((c) => c.name === "_pageDragResolve").args[0];
  assert.equal(spec.allowScroll, true);
});

test("get_bounding_box: says when something covers the element", async () => {
  const sw = await ready({ scripts: { _pageDragResolve: () => measuredEl({ hit: { ok: false, occludedBy: { tag: "DIV", id: "backdrop" } } }) } });
  const { result } = await sw.tool("get_bounding_box", { selector: "#t" });
  assert.deepEqual(plain(result.hit), { occluded: true, occludedBy: { tag: "DIV", id: "backdrop" } });
  const off = await sw.tool("get_bounding_box", { selector: "#t", hitTest: false });
  assert.equal("hit" in off.result, false);
});

test("get_bounding_box: a hidden element still answers, flagged", async () => {
  const sw = await ready({
    scripts: { _pageDragResolve: () => measuredEl({ visible: false, inViewport: false, rect: { x: 0, y: 0, width: 0, height: 0 }, hit: { ok: false, hidden: true } }) },
  });
  const { result } = await sw.tool("get_bounding_box", { selector: "#ghost" });
  assert.equal(result.visible, false);
  assert.equal(result.inViewport, false);
  assert.deepEqual(plain(result.hit), { occluded: null, reason: "hidden" });
});

test("get_bounding_box: re-measures an element that is still sliding in", async () => {
  let reads = 0;
  const sw = await ready({
    scripts: {
      _pageDragResolve: () => {
        reads++;
        return measuredEl({ rect: { x: 100, y: reads < 4 ? 200 - reads * 30 : 110, width: 40, height: 10 }, animating: reads < 5 });
      },
    },
  });
  const { result } = await sw.tool("get_bounding_box", { selector: "#dlg" });
  assert.ok(reads >= 4, `re-measured (${reads})`);
  assert.equal(result.y, 110);
  reads = 0;
  await sw.tool("get_bounding_box", { selector: "#dlg", waitStable: false });
  assert.equal(reads, 1, "waitStable:false measures once");
});

test("get_bounding_box: refs, frames and a hint for cross-origin frames", async () => {
  const sw = await ready({ scripts: { _pageDragResolve: () => measuredEl({ frameOffset: null }) } });
  const { result } = await sw.tool("get_bounding_box", { ref: "@e5", frameId: 2 });
  assert.equal(result.frameOffset, null);
  assert.match(result.hint, /Cross-origin frame/);
  const call = sw.calls.find((c) => c.name === "_pageDragResolve");
  assert.equal(call.args[0].ref, "e5");
  assert.deepEqual(plain(call.target), { tabId: 1, frameIds: [2] });
});

test("get_bounding_box: needs a selector or a ref, and reports a miss", async () => {
  const sw = await ready({ scripts: { _pageDragResolve: () => ({ ok: false, code: "NOT_FOUND", error: "NOT_FOUND: no visible element for #nope" }) } });
  let { result } = await sw.tool("get_bounding_box", {});
  assert.match(result.error, /^NO_ENDPOINT: /);
  ({ result } = await sw.tool("get_bounding_box", { selector: "#nope" }));
  assert.match(result.error, /^NOT_FOUND: /);
});

// ── frames: CDP wants top-page coordinates ─────────────────────────────

test("drag in a frame: CDP gets top-page coordinates, the cursor overlay and html5 events stay frame-local", async () => {
  const sw = await ready({
    scripts: scripted({
      _pageDragResolve: ([s]) => (s.side === "source" ? resolved(500, 300, { frameOffset: { x: 100, y: 50 } }) : resolved(500, 100, { frameOffset: { x: 100, y: 50 } })),
    }),
  });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".b", frameId: 3, ...FAST });
  assert.equal(result.success, true, JSON.stringify(result));
  const m = mouse(sw);
  const press = m.find((e) => e.type === "mousePressed");
  assert.deepEqual({ x: press.x, y: press.y }, { x: 600, y: 350 }, "frame-local (500,300) + the frame's offset");
  const up = m.at(-1);
  assert.deepEqual({ x: up.x, y: up.y }, { x: 600, y: 150 });
  assert.deepEqual(plain(result.from), { x: 500, y: 300 }, "reported in the frame's own coordinates");
  assert.deepEqual(plain(result.frameOffset), { x: 100, y: 50 });
  const collect = sw.calls.find((c) => c.name === "_pageDragCollect").args[0];
  assert.deepEqual({ x: collect.pointer.x, y: collect.pointer.y }, { x: 500, y: 100 }, "cursor drawn inside the frame");
});

test("drag in a frame by delta and via: every point is shifted, not just the endpoints", async () => {
  const sw = await ready({ scripts: scripted({ _pageDragResolve: () => resolved(500, 300, { frameOffset: { x: 10, y: 20 } }) }) });
  await sw.tool("drag_and_drop", { sourceSelector: ".a", deltaY: -100, via: [{ x: 520, y: 250 }], frameId: 1, ...FAST });
  const moves = mouse(sw).filter((e) => e.type === "mouseMoved" && e.buttons === 1);
  assert.ok(moves.some((e) => e.x === 530 && e.y === 270), "waypoint (520,250) + (10,20)");
  assert.deepEqual({ x: moves.at(-1).x, y: moves.at(-1).y }, { x: 510, y: 220 }, "(500, 200) + (10,20)");
});

test("drag in a cross-origin frame (offset unknown): auto falls back to in-frame events, mouse refuses", async () => {
  const sw = await ready({ scripts: scripted({ _pageDragResolve: () => resolved(500, 300, { frameOffset: null }) }) });
  let { result } = await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".b", frameId: 3, ...FAST });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.path, "synthetic-mouse");
  assert.ok(result.warnings.includes("frame_offset_unknown"));
  assert.equal(inputs(sw).length, 0, "no pointer aimed at a guess");
  ({ result } = await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".b", frameId: 3, mode: "mouse", ...FAST }));
  assert.match(result.error, /^FRAME_OFFSET_UNKNOWN: /);
});

test("hover in a frame: the real pointer goes to top-page coordinates", async () => {
  const sw = await ready({ scripts: hoverScripts({ _pageDragResolve: () => resolved(400, 220, { frameOffset: { x: 60, y: 30 } }) }) });
  const { result } = await sw.tool("hover", { selector: "#in-frame", frameId: 2, trusted: true, ...HOVER });
  assert.equal(result.success, true, JSON.stringify(result));
  const m = mouse(sw);
  assert.deepEqual({ x: m.at(-1).x, y: m.at(-1).y }, { x: 460, y: 250 });
  assert.equal(m[0].x, 452, "approach is relative to the shifted point");
  assert.deepEqual(plain(result.point), { x: 400, y: 220 }, "reported frame-local");
  assert.deepEqual(plain(result.frameOffset), { x: 60, y: 30 });
  const report = sw.calls.find((c) => c.name === "_pageHoverReport").args[0];
  assert.deepEqual({ x: report.pointer.x, y: report.pointer.y }, { x: 400, y: 220 }, "cursor overlay stays in the frame");
});

test("hover in a cross-origin frame: default falls back to the frame-aware synthetic path, trusted:true says why not", async () => {
  const sw = await ready({ scripts: hoverScripts({ _pageDragResolve: () => resolved(400, 220, { frameOffset: null }) }) });
  sw.run("_debuggerAttached.add(1)");
  let { result } = await sw.tool("hover", { selector: "#x", frameId: 2, ...HOVER });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.ok(result.warnings.includes("frame_offset_unknown"));
  assert.equal(inputs(sw).length, 0);
  ({ result } = await sw.tool("hover", { selector: "#x", frameId: 2, trusted: true, ...HOVER }));
  assert.match(result.error, /^FRAME_OFFSET_UNKNOWN: /);
});

// ── html5 mode keeps the old, lenient meaning ───────────────────────────

test("mode html5 does not require a visible, on-screen, uncovered target (a card dragged to a column below the fold)", async () => {
  const strict = ([s]) =>
    !s.measure && s.side === "target"
      ? { ok: false, code: "OFFSCREEN", error: "OFFSCREEN: .col is outside the viewport. Scroll first." }
      : resolved(500, s.side === "source" ? 300 : 1400, { visible: true, inViewport: s.side === "source" });
  const sw = await ready({ scripts: scripted({ _pageDragResolve: strict }) });
  let { result } = await sw.tool("drag_and_drop", { sourceSelector: ".card", targetSelector: ".col", mode: "html5", ...FAST });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.path, "html5-synthetic");
  const specs = sw.calls.filter((c) => c.name === "_pageDragResolve").map((c) => c.args[0]);
  for (const sp of specs) {
    assert.equal(sp.measure, true, "measured, not refused");
    assert.equal(sp.allowScroll, false, "the old path never scrolled");
  }
  // a real pointer still needs the target on screen
  ({ result } = await sw.tool("drag_and_drop", { sourceSelector: ".card", targetSelector: ".col", ...FAST }));
  assert.match(result.error, /^TARGET_OFFSCREEN: /);
});

// ── several matches: drag takes the popup's (last), hover and bbox keep the first ──

test("which of several matches: drag prefers the last in DOM order, hover and get_bounding_box the first", async () => {
  const sw = await ready({ scripts: hoverScripts({ _pageDragResolve: () => resolved(400, 220) }) });
  await sw.tool("drag_and_drop", { sourceSelector: ".row", deltaY: 5, ...FAST });
  assert.equal(sw.calls.find((c) => c.name === "_pageDragResolve").args[0].prefer, undefined, "default: last (a popup is appended after the page)");
  sw.calls.length = 0;
  await sw.tool("hover", { selector: ".row", trusted: true, ...HOVER });
  assert.equal(sw.calls.find((c) => c.name === "_pageDragResolve").args[0].prefer, "first");
  sw.calls.length = 0;
  await sw.tool("get_bounding_box", { selector: ".row" });
  assert.equal(sw.calls.find((c) => c.name === "_pageDragResolve").args[0].prefer, "first");
});

test("get_bounding_box says when several elements matched", async () => {
  const sw = await ready({ scripts: { _pageDragResolve: () => measuredEl({ matches: 12 }) } });
  const { result } = await sw.tool("get_bounding_box", { selector: ".row" });
  assert.equal(result.matches, 12);
  assert.match(result.hint, /12 elements match.*first visible one/);
});

// ── the on-page cursor is told what a drag and a hover were ─────────────

test("drag hands the cursor overlay its action, from the source to the target", async () => {
  const sw = await ready({ scripts: scripted() });
  await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".b", ...FAST });
  const p = sw.calls.find((c) => c.name === "_pageDragCollect").args[0].pointer;
  assert.equal(p.action, "drag");
  assert.deepEqual({ x: p.x, y: p.y }, { x: 500, y: 100 });
  assert.deepEqual({ x: p.from.x, y: p.from.y }, { x: 500, y: 300 });
});

test("a trusted hover hands the cursor 'hover' and keeps it up for the dwell", async () => {
  const sw = await ready({ scripts: hoverScripts() });
  await sw.tool("hover", { selector: "#a", trusted: true, observe: false, holdMs: 400 });
  const p = sw.calls.find((c) => c.name === "_pageHoverReport").args[0].pointer;
  assert.equal(p.action, "hover");
  assert.equal(p.ttl, 1500, "1100 ms plus the 400 ms dwell");
});

// ── the cursor's label names what was dragged or hovered ────────────────

test("a drag's label names the source and, when it lands on something named, the target", async () => {
  const sw = await ready({
    scripts: scripted({ _pageDragResolve: ([s]) => ({ ...resolved(500, s.side === "source" ? 300 : 100), name: s.side === "source" ? "Alpha" : "Charlie" }) }),
  });
  await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".b", ...FAST });
  assert.equal(sw.calls.find((c) => c.name === "_pageDragCollect").args[0].pointer.label, "Alpha → Charlie");
});

test("a drag by offset, or onto the same name, is labelled with the source alone", async () => {
  const sw = await ready({ scripts: scripted({ _pageDragResolve: () => ({ ...resolved(500, 300), name: "Popup handle" }) }) });
  await sw.tool("drag_and_drop", { sourceSelector: ".a", deltaY: -40, ...FAST });
  assert.equal(sw.calls.find((c) => c.name === "_pageDragCollect").args[0].pointer.label, "Popup handle");
  sw.calls.length = 0;
  await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".b", ...FAST });
  assert.equal(sw.calls.find((c) => c.name === "_pageDragCollect").args[0].pointer.label, "Popup handle", "not 'Popup handle → Popup handle'");
});

test("an unnamed drag source adds no label, and a point has no name", async () => {
  const sw = await ready({ scripts: scripted({ _pageDragResolve: () => ({ ...resolved(500, 300), name: "" }) }) });
  await sw.tool("drag_and_drop", { sourceSelector: ".a", deltaY: -40, ...FAST });
  assert.equal("label" in sw.calls.find((c) => c.name === "_pageDragCollect").args[0].pointer, false);
  sw.calls.length = 0;
  await sw.tool("drag_and_drop", { sourceX: 500, sourceY: 300, deltaY: -40, ...FAST });
  assert.equal("label" in sw.calls.find((c) => c.name === "_pageDragCollect").args[0].pointer, false);
});

test("a trusted hover's label names the element", async () => {
  const sw = await ready({ scripts: hoverScripts({ _pageDragResolve: () => ({ ...resolved(400, 220), name: "Hover for menu" }) }) });
  await sw.tool("hover", { selector: "#a", trusted: true, ...HOVER });
  assert.equal(sw.calls.find((c) => c.name === "_pageHoverReport").args[0].pointer.label, "Hover for menu");
  const sw2 = await ready({ scripts: hoverScripts({ _pageDragResolve: () => ({ ...resolved(400, 220), name: "" }) }) });
  await sw2.tool("hover", { selector: "#a", trusted: true, ...HOVER });
  assert.equal("label" in sw2.calls.find((c) => c.name === "_pageHoverReport").args[0].pointer, false);
});

test("the names never reach the tool result (only the on-page label)", async () => {
  const sw = await ready({ scripts: scripted({ _pageDragResolve: ([s]) => ({ ...resolved(500, s.side === "source" ? 300 : 100), name: "SENSITIVE NAME" }) }) });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".a", targetSelector: ".b", ...FAST });
  assert.equal(JSON.stringify(result).includes("SENSITIVE NAME"), false);
  const hv = await ready({ scripts: hoverScripts({ _pageDragResolve: () => ({ ...resolved(400, 220), name: "SENSITIVE NAME" }) }) });
  const h = await hv.tool("hover", { selector: "#a", trusted: true, ...HOVER });
  assert.equal(JSON.stringify(h.result).includes("SENSITIVE NAME"), false);
});

// ── a hidden or covered window ──────────────────────────────────────────
// Chrome holds a real press back until the page is visible again, so a real
// drag stalls. Probed live: trusted click, trusted hover and synthetic HTML5
// events all work in a hidden window; the real press with drag interception on
// does not.

const hiddenScripts = (over = {}) =>
  scripted({
    _pageDragResolve: ([s]) =>
      s.side === "source" ? resolved(500, 300, { pageVisible: false, ...(over.draggable && { draggable: true }) }) : resolved(500, 100, { pageVisible: false }),
    ...(over.scripts || {}),
  });
const stallsOnPress = () => ({
  "Input.dispatchMouseEvent": (p) => (p.type === "mousePressed" ? new Promise(() => {}) : {}),
});

test("hidden: a draggable source is dragged with synthetic HTML5 events, with no real input at all", async () => {
  const sw = await ready({ scripts: hiddenScripts({ draggable: true }) });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: "li", targetSelector: "ul", ...FAST });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.path, "html5-synthetic");
  assert.ok(result.warnings.includes("page_hidden"));
  assert.equal(result.tabVisible, false);
  assert.equal(inputs(sw).length, 0, "nothing sent that a hidden window would hold back");
  assert.ok(sw.calls.some((c) => c.name === "_pageDragHtml5"));
});

test("hidden: any other source gets a real pointer without drag interception, with focus emulated", async () => {
  const sw = await ready({ scripts: hiddenScripts() });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".handle", deltaY: -80, ...FAST });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.path, "cdp-mouse");
  assert.ok(result.warnings.includes("page_hidden"));
  assert.equal(sw.cdp.some((c) => c.method === "Input.setInterceptDrags"), false, "interception stays off: it is what a hidden window holds back");
  const focus = sw.cdp.filter((c) => c.method === "Emulation.setFocusEmulationEnabled").map((c) => c.params.enabled);
  assert.deepEqual(focus, [true, false], "focus emulated for the gesture only");
});

test("hidden: a real press that stalls is redone with synthetic mouse events, and the button is released", async () => {
  const sw = await ready({ scripts: hiddenScripts({ scripts: { _pageDragSynth: () => ({ ok: true, moves: 8 }) } }), cdp: stallsOnPress() });
  const t0 = Date.now();
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".handle", deltaY: -80, ...FAST });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.path, "synthetic-mouse");
  assert.ok(result.warnings.includes("real_input_stalled"));
  const synth = sw.calls.find((c) => c.name === "_pageDragSynth");
  assert.ok(synth, "synthetic events were used");
  assert.deepEqual(plain(synth.args[0]).from, { x: 500, y: 300 });
  assert.deepEqual(plain(synth.args[0]).to, { x: 500, y: 220 });
  assert.equal(synth.args[0].onlyIfUntouched, true, "never a second press after one that got through");
  assert.equal(mouse(sw).at(-1).type, "mouseReleased", "the stalled press is undone");
  assert.ok(Date.now() - t0 < 12000);
});

test("hidden: the next drag in that tab goes straight to synthetic events, not through another stall", async () => {
  const sw = await ready({ scripts: hiddenScripts({ scripts: { _pageDragSynth: () => ({ ok: true, moves: 8 }) } }), cdp: stallsOnPress() });
  await sw.tool("drag_and_drop", { sourceSelector: ".handle", deltaY: -80, ...FAST });
  sw.cdp.length = 0;
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".handle", deltaY: -40, ...FAST });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.path, "synthetic-mouse");
  assert.equal(inputs(sw).length, 0, "no real input tried");
});

test("hidden: once the same tab is visible again the real pointer is back", async () => {
  let hidden = true;
  const sw = await ready({
    scripts: hiddenScripts({
      scripts: {
        _pageDragSynth: () => ({ ok: true, moves: 8 }),
        _pageDragResolve: ([s]) => (s.side === "source" ? resolved(500, 300, { pageVisible: !hidden }) : resolved(500, 100)),
      },
    }),
    cdp: { "Input.dispatchMouseEvent": (p) => (hidden && p.type === "mousePressed" ? new Promise(() => {}) : {}) },
  });
  const first = (await sw.tool("drag_and_drop", { sourceSelector: ".handle", deltaY: -80, ...FAST })).result;
  assert.equal(first.path, "synthetic-mouse");
  assert.equal(sw.run("_hiddenInputStall.has(1)"), true, "remembered while hidden");
  hidden = false;
  sw.cdp.length = 0;
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".handle", deltaY: -80, ...FAST });
  assert.equal(result.path, "cdp-mouse", "a visible page is never sent down the hidden path");
  assert.equal(result.warnings, undefined);
  assert.equal(sw.run("_hiddenInputStall.has(1)"), false, "forgotten once seen visible");
});

test("hidden: mode mouse does not fall back to synthetic events, and says what to do", async () => {
  const sw = await ready({ scripts: hiddenScripts(), cdp: stallsOnPress() });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".handle", deltaY: -80, mode: "mouse", ...FAST });
  assert.match(result.error, /^DRAG_STUCK/);
  assert.match(result.hint, /hidden or covered/);
  assert.equal(result.tabVisible, false);
  assert.equal(sw.calls.some((c) => c.name === "_pageDragSynth"), false);
});

test("hidden: a page that already saw a real press is not given a second one", async () => {
  const sw = await ready({
    scripts: hiddenScripts({ scripts: { _pageDragSynth: () => ({ ok: false, skipped: true, error: "the page already saw a real press" }) } }),
    cdp: stallsOnPress(),
  });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".handle", deltaY: -80, ...FAST });
  assert.match(result.error, /^DRAG_STUCK/, "the original error stands");
});

test("a stall on a visible page is not hidden: no synthetic fallback, the error stands", async () => {
  const sw = await ready({ scripts: scripted({ _pageDragSynth: () => ({ ok: true }) }), cdp: stallsOnPress() });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".handle", deltaY: -80, ...FAST });
  assert.match(result.error, /^DRAG_STUCK/);
  assert.equal(sw.calls.some((c) => c.name === "_pageDragSynth"), false, "an alert() or a native drag is not a hidden window");
});

test("hidden: when the synthetic drag changed nothing, it says why instead of guessing", async () => {
  const sw = await ready({
    scripts: hiddenScripts({
      scripts: { _pageDragSynth: () => ({ ok: true, moves: 8 }), _pageDragCollect: () => collected({ moved: { dx: 0, dy: 0 }, events: { pointerdown: 1, mousedown: 1, mousemove: 8, mouseup: 1, dragstart: 0, drop: 0, selectstart: 0 } }) },
    }),
    cdp: stallsOnPress(),
  });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".handle", deltaY: -80, ...FAST });
  assert.equal(result.success, true);
  assert.equal(result.effect, false);
  assert.match(result.hint, /hidden or covered/);
  assert.match(result.hint, /isTrusted/);
});

// ── what a drag needs from the page: interception and focus ────────────

const interceptions = (sw) => sw.cdp.filter((c) => c.method === "Input.setInterceptDrags").map((c) => c.params.enabled);
const focusEmulation = (sw) => sw.cdp.filter((c) => c.method === "Emulation.setFocusEmulationEnabled").map((c) => c.params.enabled);
const withSource = (extra) =>
  scripted({ _pageDragResolve: ([s]) => (s.side === "source" ? resolved(500, 300, { pageVisible: true, pageFocused: true, ...extra }) : resolved(500, 100)) });

test("drag: a draggable source has its native drag intercepted, for the gesture only", async () => {
  const sw = await ready({ scripts: withSource({ draggable: true }) });
  await sw.tool("drag_and_drop", { sourceSelector: "li", targetSelector: ".slot", ...FAST });
  assert.deepEqual(interceptions(sw), [true, false]);
});

test("drag: any other source is not intercepted, which breaks pointer-capture sliders and stalls a hidden window", async () => {
  const sw = await ready({ scripts: withSource({ draggable: false }) });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".thumb", deltaX: 100, ...FAST });
  assert.equal(result.path, "cdp-mouse");
  assert.deepEqual(interceptions(sw), [], "no Input.setInterceptDrags at all");
});

test("drag: a visible page that does not have focus is told it does, for the gesture only", async () => {
  // Another app in front: the window is visible but a native drag does not start without focus
  const sw = await ready({ scripts: withSource({ pageFocused: false, draggable: true }) });
  await sw.tool("drag_and_drop", { sourceSelector: "li", targetSelector: ".slot", ...FAST });
  assert.deepEqual(focusEmulation(sw), [true, false]);
});

test("drag: a focused page is left alone", async () => {
  const sw = await ready({ scripts: withSource({ pageFocused: true, draggable: true }) });
  await sw.tool("drag_and_drop", { sourceSelector: "li", targetSelector: ".slot", ...FAST });
  assert.deepEqual(focusEmulation(sw), []);
});

// ── the previous action's cursor overlay ───────────────────────────────
// It is removed by a timer a second or so after the action. Removed mid-gesture
// it makes the browser send a hover move with no button down, which drops a
// pointer capture: a slider thumb stopped following the pointer about half the
// time when a drag started about a second after the previous action.

test("drag: a cursor overlay left up by the previous action is taken down first, and the press waits for the browser to settle", async () => {
  const at = {};
  const sw = await ready({
    scripts: scripted({ _pageDragArm: () => ((at.armed = Date.now()), { ok: true, clearedCursor: true }) }),
    cdp: { "Input.dispatchMouseEvent": () => ((at.first ??= Date.now()), {}) },
  });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".thumb", deltaX: 100, ...FAST });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.ok(at.first - at.armed >= 140, `the first input came ${at.first - at.armed}ms after the overlay was cleared`);
});

test("drag: with no overlay up there is nothing to wait for", async () => {
  const at = {};
  const sw = await ready({
    scripts: scripted({ _pageDragArm: () => ((at.armed = Date.now()), { ok: true, clearedCursor: false }) }),
    cdp: { "Input.dispatchMouseEvent": () => ((at.first ??= Date.now()), {}) },
  });
  await sw.tool("drag_and_drop", { sourceSelector: ".thumb", deltaX: 100, ...FAST });
  assert.ok(at.first - at.armed < 100, `${at.first - at.armed}ms`);
});

test("drag: a cursor still up in another frame is taken down too, and the press waits for it", async () => {
  // Click in the page, then drag in an iframe: _pageDragArm runs in the iframe
  // and cannot reach the page's overlay, which its timer would remove mid-drag.
  const at = {};
  const sw = await ready({
    scripts: scripted({ _pageDragArm: () => ((at.armed = Date.now()), { ok: true, clearedCursor: false }) }),
    cdp: { "Input.dispatchMouseEvent": () => ((at.first ??= Date.now()), {}) },
  });
  sw.run("globalThis.__sent = []; chrome.tabs.sendMessage = async (tabId, msg, opts) => { __sent.push({ tabId, type: msg.type, opts }); }");
  sw.run("_cursorDocumentByTab.set(1, { frameId: 3, until: Date.now() + 5000 })");
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".thumb", deltaX: 100, ...FAST });
  assert.equal(result.success, true, JSON.stringify(result));
  const sent = JSON.parse(JSON.stringify(sw.run("__sent")));
  assert.deepEqual(sent.filter((m) => m.type === "AUTODOM_CLEAR_ACTION_CURSOR"), [{ tabId: 1, type: "AUTODOM_CLEAR_ACTION_CURSOR", opts: { frameId: 3 } }]);
  assert.ok(at.first - at.armed >= 140, `the first input came ${at.first - at.armed}ms after the arm`);
});

test("drag: a cursor up in the drag's own frame is left to _pageDragArm, with no message", async () => {
  const sw = await ready({ scripts: scripted({ _pageDragArm: () => ({ ok: true, clearedCursor: true }) }) });
  sw.run("globalThis.__sent = []; chrome.tabs.sendMessage = async (tabId, msg, opts) => { __sent.push({ tabId, type: msg.type, opts }); }");
  sw.run("_cursorDocumentByTab.set(1, { frameId: 0, until: Date.now() + 5000 })");
  await sw.tool("drag_and_drop", { sourceSelector: ".thumb", deltaX: 100, ...FAST });
  assert.equal(JSON.parse(JSON.stringify(sw.run("__sent"))).filter((m) => m.type === "AUTODOM_CLEAR_ACTION_CURSOR").length, 0);
});

test("drag: the synthetic HTML5 path does not wait (no real input to protect)", async () => {
  const at = {};
  const sw = await ready({ scripts: scripted({ _pageDragArm: () => ((at.armed = Date.now()), { ok: true, clearedCursor: true }), _pageDragHtml5: () => ((at.fired = Date.now()), { ok: true }) }) });
  await sw.tool("drag_and_drop", { sourceSelector: "li", targetSelector: ".slot", mode: "html5", ...FAST });
  assert.ok(at.fired - at.armed < 100, `${at.fired - at.armed}ms`);
});

// ── hover when the pointer is knocked away, or the layout moves ────────
// Seen live on a visible window: the user's own mouse sends a real move a few
// ms after ours and :hover is gone; and a target below a menu moves up when the
// pointer leaves the menu, so the point aimed at before the move is empty.

test("hover: aims again after the approach move, since leaving the last element can move the target", async () => {
  let reads = 0;
  const sw = await ready({ scripts: hoverScripts({ _pageDragResolve: () => resolved(400, ++reads === 1 ? 220 : 190, { id: "tip", tag: "SPAN" }) }) });
  sw.run("_debuggerAttached.add(1)");
  const { result } = await sw.tool("hover", { selector: "#tip", ...HOVER });
  assert.equal(result.success, true, JSON.stringify(result));
  const m = mouse(sw);
  assert.equal(m.length, 2);
  assert.deepEqual({ x: m[0].x, y: m[0].y }, { x: 392, y: 220 }, "approaches the first position");
  assert.deepEqual({ x: m[1].x, y: m[1].y }, { x: 400, y: 190 }, "then lands where the target is now");
  assert.equal(result.point.y, 190, "and reports that point");
});

test("hover: the re-aim keeps a target that became covered, so the report can say what covers it", async () => {
  // Seen live: a veil the approach move opened made a strict re-aim fail, the
  // page dropped the element, and the result claimed success with no hovered.
  const sw = await ready({ scripts: hoverScripts() });
  sw.run("_debuggerAttached.add(1)");
  await sw.tool("hover", { selector: "#menu-btn", ...HOVER });
  const resolves = sw.calls.filter((c) => c.name === "_pageDragResolve");
  assert.equal(resolves.length, 2);
  assert.equal(resolves[0].args[0].soft, false, "the first resolve still refuses a covered target");
  assert.equal(resolves[1].args[0].soft, true, "the re-aim does not");
});

test("hover: a target that has not moved is not aimed at twice", async () => {
  const sw = await ready({ scripts: hoverScripts() });
  sw.run("_debuggerAttached.add(1)");
  await sw.tool("hover", { selector: "#menu-btn", ...HOVER });
  assert.equal(mouse(sw).length, 2);
});

test("hover: when the page says it is not hovered, it moves the pointer once more and reports the second try", async () => {
  let reports = 0;
  const sw = await ready({ scripts: hoverScripts({ _pageHoverReport: ([s]) => ({ ok: true, hovered: ++reports > 1, ...(s?.pointer ? { _autodomPointer: s.pointer } : {}) }) }) });
  sw.run("_debuggerAttached.add(1)");
  const { result } = await sw.tool("hover", { selector: "#menu-btn", ...HOVER });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.hovered, true);
  assert.equal(result.attempts, 2);
  assert.equal(result.hint, undefined);
  assert.equal(mouse(sw).length, 4, "approach and move, twice");
  assert.equal(sw.calls.filter((c) => c.name === "_pageDrawActionCursor").length, 1, "the cursor is drawn once, for the last try");
});

test("hover: still not hovered after the second try is said plainly, not hidden", async () => {
  const sw = await ready({ scripts: hoverScripts({ _pageHoverReport: ([s]) => ({ ok: true, hovered: false, ...(s?.pointer ? { _autodomPointer: s.pointer } : {}) }) }) });
  sw.run("_debuggerAttached.add(1)");
  const { result } = await sw.tool("hover", { selector: "#menu-btn", ...HOVER });
  assert.equal(result.success, true, "the pointer was moved");
  assert.equal(result.hovered, false);
  assert.equal(result.attempts, 2);
  assert.match(result.hint, /Nothing on the page is hovered/);
  assert.equal(mouse(sw).length, 4, "no third try");
});

test("hover: the page is told where the pointer went, to check what is there", async () => {
  const sw = await ready({ scripts: hoverScripts() });
  sw.run("_debuggerAttached.add(1)");
  const { result } = await sw.tool("hover", { selector: "#menu-btn", ...HOVER });
  const spec = sw.calls.find((c) => c.name === "_pageHoverReport").args[0];
  assert.ok(Math.abs(spec.point.x - result.point.x) < 0.1 && Math.abs(spec.point.y - result.point.y) < 0.1, JSON.stringify({ spec: spec.point, result: result.point }));
});

test("hover: a covered target is not tried twice, and the result names what covers it", async () => {
  const sw = await ready({ scripts: hoverScripts({ _pageHoverReport: ([s]) => ({ ok: true, hovered: false, covered: true, coveredBy: { tag: "DIV", id: "veil" }, ...(s?.pointer ? { _autodomPointer: s.pointer } : {}) }) }) });
  sw.run("_debuggerAttached.add(1)");
  const { result } = await sw.tool("hover", { selector: "#menu-btn", ...HOVER });
  assert.equal(result.hovered, false);
  assert.equal(result.attempts, undefined);
  assert.equal(mouse(sw).length, 2, "one approach and one move: a retry would land on the cover again");
  assert.deepEqual(result.coveredBy, { tag: "DIV", id: "veil" });
  assert.match(result.hint, /covered .*div#veil/);
  assert.doesNotMatch(result.hint, /real mouse/, "the user's mouse is not blamed for a cover");
});

test("hover: a pointer the page sees elsewhere is retried and named", async () => {
  const sw = await ready({ scripts: hoverScripts({ _pageHoverReport: ([s]) => ({ ok: true, hovered: false, pointerOn: { tag: "NAV", id: "top" }, ...(s?.pointer ? { _autodomPointer: s.pointer } : {}) }) }) });
  sw.run("_debuggerAttached.add(1)");
  const { result } = await sw.tool("hover", { selector: "#menu-btn", ...HOVER });
  assert.equal(result.attempts, 2);
  assert.deepEqual(result.pointerOn, { tag: "NAV", id: "top" });
  assert.match(result.hint, /pointer is over nav#top.*real mouse/);
});

test("hover: x/y has no element to check, so it never retries", async () => {
  const sw = await ready({ scripts: hoverScripts({ _pageHoverReport: ([s]) => ({ ok: true, hovered: false, ...(s?.pointer ? { _autodomPointer: s.pointer } : {}) }) }) });
  const { result } = await sw.tool("hover", { x: 400, y: 220, trusted: true, ...HOVER });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(mouse(sw).length, 2);
  assert.equal(result.attempts, undefined);
});

// ── when drag interception is on ───────────────────────────────────────
// Libraries like SortableJS make an item draggable only when it is pressed, so
// the attribute cannot be read before the press. The list around a draggable
// item, or a sortable-looking container, counts; the slider thumb does not.

test("drag: an item in a drag context is intercepted although it is not draggable yet", async () => {
  const sw = await ready({ scripts: withSource({ draggable: false, dragContext: true }) });
  await sw.tool("drag_and_drop", { sourceSelector: ".item", targetSelector: ".slot", ...FAST });
  assert.deepEqual(interceptions(sw), [true, false]);
});

test("drag: no draggable item and no sortable context means no interception", async () => {
  const sw = await ready({ scripts: withSource({ draggable: false, dragContext: false }) });
  await sw.tool("drag_and_drop", { sourceSelector: ".thumb", deltaX: 100, ...FAST });
  assert.deepEqual(interceptions(sw), []);
});

test("drag: interceptDrags in the call overrides the guess, either way", async () => {
  let sw = await ready({ scripts: withSource({ draggable: false, dragContext: false }) });
  await sw.tool("drag_and_drop", { sourceSelector: ".item", targetSelector: ".slot", interceptDrags: true, ...FAST });
  assert.deepEqual(interceptions(sw), [true, false], "forced on for a page that makes items draggable on press");
  sw = await ready({ scripts: withSource({ draggable: true, dragContext: true }) });
  await sw.tool("drag_and_drop", { sourceSelector: "li", targetSelector: ".slot", interceptDrags: false, ...FAST });
  assert.deepEqual(interceptions(sw), [], "forced off for a draggable item that misbehaves");
});

test("drag: a hidden page counts only the source itself, never its list", async () => {
  const sw = await ready({ scripts: hiddenScripts({ scripts: { _pageDragResolve: ([s]) => (s.side === "source" ? resolved(500, 300, { pageVisible: false, draggable: false, dragContext: true }) : resolved(500, 100, { pageVisible: false })) } }) });
  await sw.tool("drag_and_drop", { sourceSelector: ".item", deltaY: -40, ...FAST });
  assert.deepEqual(interceptions(sw), [], "a hidden window holds an intercepted press back");
});

test("drag: when nothing changed with interception off, the hint names interceptDrags", async () => {
  const still = collected({ moved: { dx: 0, dy: 0 }, events: { mousedown: 1, mousemove: 10, mouseup: 1, dragstart: 0, drop: 0 } });
  const sw = await ready({ scripts: { ...withSource({ draggable: false, dragContext: false }), _pageDragCollect: () => still } });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".thumb", deltaX: 100, ...FAST });
  assert.equal(result.effect, false);
  assert.match(result.hint, /interceptDrags:true/);
  assert.match(result.hint, /SortableJS/);
});

test("drag: with interception on, that hint is not added", async () => {
  const still = collected({ moved: { dx: 0, dy: 0 }, events: { mousedown: 1, mousemove: 10, mouseup: 1, dragstart: 0, drop: 0 } });
  const sw = await ready({ scripts: { ...withSource({ draggable: false, dragContext: true }), _pageDragCollect: () => still } });
  const { result } = await sw.tool("drag_and_drop", { sourceSelector: ".item", deltaY: -40, ...FAST });
  assert.doesNotMatch(result.hint || "", /interceptDrags/);
});

// ── hover: only aim again at a target that has settled ─────────────────

test("hover: a target still sliding after the approach move is not chased", async () => {
  let reads = 0;
  const sw = await ready({
    scripts: hoverScripts({ _pageDragResolve: () => (++reads === 1 ? resolved(400, 220, { id: "tip", tag: "SPAN" }) : resolved(400, 190, { id: "tip", tag: "SPAN", animating: true })) }),
  });
  sw.run("_debuggerAttached.add(1)");
  const { result } = await sw.tool("hover", { selector: "#tip", waitStable: false, ...HOVER });
  assert.equal(result.success, true, JSON.stringify(result));
  const m = mouse(sw);
  assert.deepEqual({ x: m[1].x, y: m[1].y }, { x: 400, y: 220 }, "stays on the settled position");
  assert.equal(result.point.y, 220);
});

test("hover: a target that moved and has settled is aimed at, as before", async () => {
  let reads = 0;
  const sw = await ready({
    scripts: hoverScripts({ _pageDragResolve: () => resolved(400, ++reads === 1 ? 220 : 190, { id: "tip", tag: "SPAN", animating: false }) }),
  });
  sw.run("_debuggerAttached.add(1)");
  await sw.tool("hover", { selector: "#tip", ...HOVER });
  assert.equal(mouse(sw)[1].y, 190);
});

// ── click_at_coordinates on a page Chrome is not showing ───────────────

const clickAt = async (page, tab, cdp) => {
  const sw = await ready({ tab, cdp });
  const run = sw.chrome.scripting.executeScript;
  sw.chrome.scripting.executeScript = async (spec) =>
    spec.args?.length === 6 ? [{ documentId: "doc-a", frameId: 0, result: { x: 50, y: 60, tag: "A", id: "go", ...page } }] : run(spec);
  const { result } = await sw.tool("click_at_coordinates", { x: 50, y: 60, trusted: true, observe: false });
  return { sw, result };
};

test("click_at_coordinates: a hidden page is told it has focus for the click only", async () => {
  for (const [page, tab] of [[{ hidden: true }, {}], [{ hidden: true }, { active: false }], [{ hidden: false }, { active: false }]]) {
    const { sw, result } = await clickAt(page, tab);
    assert.equal(result.success, true, JSON.stringify(result));
    const sent = sw.cdp.map((c) => c.params?.type || c.params?.enabled).filter((x) => x !== undefined);
    assert.deepEqual(plain(sent), [true, "mouseMoved", "mousePressed", "mouseReleased", false]);
    assert.equal("hidden" in result, false, "the reply keeps its fields");
  }
});

test("a browser that refuses focus emulation: hover and the click still go to the page", async () => {
  const cdp = { "Emulation.setFocusEmulationEnabled": () => { throw new Error("'Emulation.setFocusEmulationEnabled' wasn't found"); } };
  const sw = await ready({ cdp, tab: { active: false }, scripts: hoverScripts() });
  sw.run("_debuggerAttached.add(1)");
  const { result } = await sw.tool("hover", { selector: "#menu-btn", ...HOVER });
  assert.deepEqual([result.trusted, result.hovered], [true, true], JSON.stringify(result));
  const click = await clickAt({ hidden: true }, { active: false }, cdp);
  assert.equal(click.result.success, true, JSON.stringify(click.result));
  assert.equal(mouse(click.sw).filter((e) => e.type === "mousePressed").length, 1);
});

test("click_at_coordinates: a page that shows gets no focus emulation", async () => {
  const { sw } = await clickAt({ hidden: false });
  assert.deepEqual(focusEmulation(sw), []);
});
