// The CDP gesture engine behind drag_and_drop: what a person's hand sends,
// and that it never leaves the button down, a native drag open, or
// interception on when something goes wrong.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(resolve(here, "../extension/background/pointer-input.js"), "utf8");

function load() {
  const sandbox = { setTimeout, clearTimeout, console };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return sandbox.AutoDOMPointer;
}
const P = load();
// vm objects come from another realm.
const plain = (v) => JSON.parse(JSON.stringify(v));
const noSleep = async () => {};

function recorder(handler) {
  const log = [];
  const send = async (method, params) => {
    log.push({ method, params });
    return handler ? handler(method, params, log) : {};
  };
  return { log, send };
}
const mouseLog = (log) => log.filter((c) => c.method === "Input.dispatchMouseEvent").map((c) => c.params);

test("modifierMask follows the CDP bit layout", () => {
  assert.equal(P.modifierMask(["alt"]), 1);
  assert.equal(P.modifierMask(["Control"]), 2);
  assert.equal(P.modifierMask(["meta"]), 4);
  assert.equal(P.modifierMask(["shift"]), 8);
  assert.equal(P.modifierMask(["shift", "ctrl"]), 10);
  assert.equal(P.modifierMask(undefined), 0);
  assert.equal(P.modifierMask(["bogus"]), 0);
});

test("interpolate: even steps along a line, ending exactly on the target", () => {
  const pts = plain(P.interpolate([{ x: 0, y: 0 }, { x: 0, y: 100 }], 10));
  assert.equal(pts.length, 10);
  assert.deepEqual(pts[9], { x: 0, y: 100 });
  for (let i = 1; i < pts.length; i++) assert.ok(pts[i].y > pts[i - 1].y, "monotonic");
  assert.equal(pts[0].y, 10);
});

test("interpolate: follows waypoints", () => {
  const pts = plain(P.interpolate([{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }], 20));
  assert.equal(pts.length, 20);
  assert.deepEqual(pts[19], { x: 100, y: 100 });
  // Half the path length is the corner.
  assert.deepEqual(pts[9], { x: 100, y: 0 });
  assert.ok(pts.every((p) => p.x === 100 || p.y === 0), "stays on the L");
});

test("interpolate: a zero-length drag is one move to the target", () => {
  assert.deepEqual(plain(P.interpolate([{ x: 5, y: 5 }, { x: 5, y: 5 }], 8)), [{ x: 5, y: 5 }]);
});

test("defaultSteps: one per ~20 px, clamped to 8..40", () => {
  assert.equal(P.defaultSteps(10), 8);
  assert.equal(P.defaultSteps(400), 20);
  assert.equal(P.defaultSteps(5000), 40);
});

test("planPath: a short drag starts with a threshold nudge and never steps backwards", () => {
  const { path } = plain(P.planPath({ x: 0, y: 0 }, [], { x: 0, y: 40 }));
  assert.equal(path[0].y, P.NUDGE_PX, "first move clears the drag threshold");
  for (let i = 1; i < path.length; i++) assert.ok(path[i].y > path[i - 1].y, `monotonic at ${i}`);
  assert.deepEqual(path[path.length - 1], { x: 0, y: 40 });
});

test("planPath: a drag shorter than the nudge is just the move", () => {
  const { path } = plain(P.planPath({ x: 0, y: 0 }, [], { x: 3, y: 0 }));
  assert.deepEqual(path[path.length - 1], { x: 3, y: 0 });
});

test("runGesture: move, press with buttons:1, held moves, release on the target", async () => {
  const { log, send } = recorder();
  const to = { x: 300, y: 100 };
  const r = await P.runGesture({ send, sleep: noSleep }, { from: { x: 100, y: 100 }, to, steps: 10 });
  const methods = log.map((c) => c.method);
  assert.deepEqual(methods.slice(0, 2), ["Input.setInterceptDrags", "Input.dispatchMouseEvent"]);
  assert.deepEqual(plain(log[0].params), { enabled: true });
  const mouse = mouseLog(log);
  assert.equal(mouse[0].type, "mouseMoved");
  assert.equal(mouse[0].buttons, 0, "first move is a plain hover");
  assert.equal(mouse[1].type, "mousePressed");
  assert.equal(mouse[1].buttons, 1);
  assert.equal(mouse[1].button, "left");
  assert.equal(mouse[1].clickCount, 1);
  const moves = mouse.slice(2, -1);
  assert.ok(moves.length >= 10);
  for (const m of moves) {
    assert.equal(m.type, "mouseMoved");
    assert.equal(m.buttons, 1, "moves carry the held button, or Chrome treats them as hover");
    assert.equal(m.button, "left");
  }
  const lastMove = moves[moves.length - 1];
  assert.deepEqual({ x: lastMove.x, y: lastMove.y }, to, "final move lands exactly on the target");
  const up = mouse[mouse.length - 1];
  assert.equal(up.type, "mouseReleased");
  assert.equal(up.buttons, 0);
  assert.deepEqual({ x: up.x, y: up.y }, to);
  assert.equal(methods[methods.length - 1], "Input.setInterceptDrags");
  assert.deepEqual(plain(log[log.length - 1].params), { enabled: false });
  assert.equal(r.intercepted, false);
  assert.equal(r.dropped, false);
  assert.equal(r.moves, moves.length);
});

test("runGesture: waits holdMs after the press and dwells before the release", async () => {
  const { log, send } = recorder();
  const sleeps = [];
  const sleep = async (ms) => {
    sleeps.push({ ms, at: log.length });
  };
  await P.runGesture({ send, sleep }, { from: { x: 0, y: 0 }, to: { x: 50, y: 0 }, steps: 4, holdMs: 120, stepDelayMs: 7, dropDelayMs: 90 });
  const pressedAt = log.findIndex((c) => c.params?.type === "mousePressed");
  assert.ok(sleeps.some((s) => s.ms === 120 && s.at === pressedAt + 1), "holds after the press");
  const releasedAt = log.findIndex((c) => c.params?.type === "mouseReleased");
  assert.ok(sleeps.some((s) => s.ms === 90 && s.at === releasedAt), "dwells right before the release");
});

test("runGesture: passes modifier bits on every mouse event", async () => {
  const { log, send } = recorder();
  await P.runGesture({ send, sleep: noSleep }, { from: { x: 0, y: 0 }, to: { x: 40, y: 0 }, steps: 3, modifiers: ["shift", "alt"] });
  for (const m of mouseLog(log)) assert.equal(m.modifiers, 9);
});

test("runGesture: follows waypoints", async () => {
  const { log, send } = recorder();
  await P.runGesture({ send, sleep: noSleep }, { from: { x: 0, y: 0 }, via: [{ x: 100, y: 0 }], to: { x: 100, y: 100 }, steps: 20 });
  const moves = mouseLog(log).filter((m) => m.buttons === 1 && m.type === "mouseMoved");
  assert.ok(moves.some((m) => m.x === 100 && m.y === 0), "passes through the corner");
});

test("runGesture: a native HTML5 drag continues as drag events and drops before the release", async () => {
  const dragData = { items: [{ mimeType: "text/plain", data: "x" }], dragOperationsMask: 1 };
  let intercepted = null;
  const { log, send } = recorder((method, params) => {
    // The browser starts the native drag on the 2nd held move.
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseMoved" && params.buttons === 1) {
      const held = log.filter((c) => c.params?.type === "mouseMoved" && c.params.buttons === 1).length;
      if (held === 2) intercepted = dragData;
    }
    return {};
  });
  const to = { x: 200, y: 50 };
  const r = await P.runGesture({ send, sleep: noSleep, getIntercepted: () => intercepted }, { from: { x: 0, y: 50 }, to, steps: 8 });
  const types = log.map((c) => c.params?.type ?? c.method);
  assert.equal(r.intercepted, true);
  assert.equal(r.dropped, true);
  const enter = types.indexOf("dragEnter");
  const drop = types.indexOf("drop");
  const up = types.indexOf("mouseReleased");
  assert.ok(enter > 0 && drop > enter && up > drop, `order dragEnter < drop < mouseReleased: ${types.join(",")}`);
  const heldMoves = log.filter((c) => c.params?.type === "mouseMoved" && c.params.buttons === 1);
  assert.equal(heldMoves.length, 2, "no mouse moves after the browser took the drag");
  const dropCall = log[types.indexOf("drop")];
  assert.deepEqual({ x: dropCall.params.x, y: dropCall.params.y }, to);
  assert.deepEqual(plain(dropCall.params.data), dragData);
  assert.ok(log.some((c) => c.params?.type === "dragOver"));
});

test("runGesture: a throw mid-gesture still releases the button and turns interception off", async () => {
  let held = 0;
  const { log, send } = recorder((method, params) => {
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseMoved" && params.buttons === 1 && ++held === 3) {
      throw new Error("Target closed");
    }
    return {};
  });
  await assert.rejects(
    P.runGesture({ send, sleep: noSleep }, { from: { x: 0, y: 0 }, to: { x: 400, y: 0 }, steps: 10 }),
    /Target closed/,
  );
  const mouse = mouseLog(log);
  assert.equal(mouse[mouse.length - 1].type, "mouseReleased", "button comes up");
  assert.deepEqual(plain(log[log.length - 1].params), { enabled: false }, "interception goes off");
});

test("runGesture: a call that is given up goes back to the start before it lets go", async () => {
  const { log, send } = recorder();
  let sleeps = 0;
  const sleep = async () => {
    if (++sleeps === 4) throw Object.assign(new Error("CANCELLED"), { cancelled: true });
  };
  await assert.rejects(P.runGesture({ send, sleep }, { from: { x: 10, y: 10 }, to: { x: 10, y: 210 }, steps: 10 }), /CANCELLED/);
  const [before, back, release] = mouseLog(log).slice(-3);
  assert.ok(before.y > 10, "it was on its way");
  assert.deepEqual([back.type, back.buttons, back.x, back.y], ["mouseMoved", 1, 10, 10]);
  assert.deepEqual([release.type, release.x, release.y], ["mouseReleased", 10, 10]);
});

test("runGesture: an open native drag is cancelled when the gesture fails", async () => {
  const dragData = { items: [], dragOperationsMask: 1 };
  let live = false;
  const { log, send } = recorder((method, params) => {
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseMoved" && params.buttons === 1) live = true;
    if (method === "Input.dispatchDragEvent" && params.type === "dragOver") throw new Error("boom");
    return {};
  });
  await assert.rejects(
    P.runGesture({ send, sleep: noSleep, getIntercepted: () => (live ? dragData : null) }, { from: { x: 0, y: 0 }, to: { x: 200, y: 0 }, steps: 8 }),
    /boom/,
  );
  assert.ok(log.some((c) => c.params?.type === "dragCancel"), "dragCancel sent");
});

test("runGesture: a command that never answers fails as DRAG_STUCK and still tries to release", async () => {
  const { log, send } = recorder((method, params) => {
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseMoved" && params.buttons === 1) return new Promise(() => {});
    return {};
  });
  const started = Date.now();
  await assert.rejects(
    P.runGesture({ send, sleep: noSleep }, { from: { x: 0, y: 0 }, to: { x: 200, y: 0 }, steps: 8, commandTimeoutMs: 30 }),
    (err) => err.code === "DRAG_STUCK" && /did not answer/.test(err.message),
  );
  assert.ok(Date.now() - started < 1500, "bounded");
  assert.ok(mouseLog(log).some((m) => m.type === "mouseReleased"), "release attempted");
});

test("runGesture: Chrome without drag interception still drags with the mouse", async () => {
  const { log, send } = recorder((method) => {
    if (method === "Input.setInterceptDrags") throw new Error("'Input.setInterceptDrags' wasn't found");
    return {};
  });
  const r = await P.runGesture({ send, sleep: noSleep }, { from: { x: 0, y: 0 }, to: { x: 100, y: 0 }, steps: 5 });
  assert.equal(r.moves >= 5, true);
  assert.equal(log.filter((c) => c.method === "Input.setInterceptDrags").length, 1, "does not try to turn off what never turned on");
});

const FOCUS = "Emulation.setFocusEmulationEnabled";
const focusLog = (log) => log.filter((c) => c.method === FOCUS).map((c) => [c.tabId, c.params.enabled]);
// The same recorder, told which tab a command goes to.
function tabRecorder(answer = () => ({})) {
  const log = [];
  return { log, send: async (tabId, method, params) => (log.push({ tabId, method, params }), answer(method, params)) };
}

test("withFocus: the page is told it has focus while the work runs, also when it throws", async () => {
  const { log, send } = tabRecorder();
  const withFocus = P.makeFocusEmulation(send);
  assert.equal(await withFocus(7, true, async () => (log.push({ method: "work" }), "done")), "done");
  assert.deepEqual(log.map((c) => c.method), [FOCUS, "work", FOCUS]);
  await assert.rejects(withFocus(7, true, async () => { throw new Error("boom"); }), /boom/);
  assert.deepEqual(focusLog(log), [[7, true], [7, false], [7, true], [7, false]]);
});

test("withFocus: a page that needs none is left alone", async () => {
  const { log, send } = tabRecorder();
  await P.makeFocusEmulation(send)(7, false, async () => {});
  assert.deepEqual(log, []);
});

test("withFocus: uses that overlap share it, and the last one turns it off", async () => {
  const { log, send } = tabRecorder();
  const withFocus = P.makeFocusEmulation(send);
  let endFirst;
  const first = withFocus(7, true, () => new Promise((r) => (endFirst = r)));
  await withFocus(7, true, async () => {});
  await withFocus(8, true, async () => {});
  assert.deepEqual(focusLog(log), [[7, true], [8, true], [8, false]], "still on for the first use of tab 7");
  endFirst();
  await first;
  assert.deepEqual(focusLog(log).at(-1), [7, false]);
});

test("withFocus: one that does not answer is turned off again, and the work is not started", async () => {
  const { log, send } = tabRecorder((_m, params) => (params.enabled ? new Promise(() => {}) : {}));
  let ran = false;
  await assert.rejects(P.makeFocusEmulation(send)(7, true, async () => (ran = true), 30), (err) => err.code === "DRAG_STUCK");
  assert.equal(ran, false);
  assert.deepEqual(focusLog(log), [[7, true], [7, false]]);
});

test("withFocus: one that fails outright is reported, and nothing is left to undo", async () => {
  const { log, send } = tabRecorder(() => { throw new Error("not allowed"); });
  await assert.rejects(P.makeFocusEmulation(send)(7, true, async () => {}), /not allowed/);
  assert.deepEqual(focusLog(log), [[7, true]]);
});

test("runGesture: interceptDrags:false never touches drag interception", async () => {
  const { log, send } = recorder();
  await P.runGesture({ send, sleep: noSleep }, { from: { x: 0, y: 0 }, to: { x: 60, y: 0 }, steps: 3, interceptDrags: false });
  assert.equal(log.some((c) => c.method === "Input.setInterceptDrags"), false);
});

test("runGesture: a press that times out (e.g. held back by an alert()) is still released", async () => {
  // The press never answers within the timeout but is applied later: the
  // cleanup flag must be raised before the command, not after it returns.
  const { log, send } = recorder((method, params) => {
    if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") return new Promise(() => {});
    return {};
  });
  await assert.rejects(
    P.runGesture({ send, sleep: noSleep }, { from: { x: 0, y: 0 }, to: { x: 100, y: 0 }, steps: 4, commandTimeoutMs: 30 }),
    (err) => err.code === "DRAG_STUCK",
  );
  assert.ok(mouseLog(log).some((m) => m.type === "mouseReleased"), "release attempted although the press never confirmed");
});

test("runGesture: drag interception that times out is still turned off", async () => {
  const { log, send } = recorder((m, params) => (m === "Input.setInterceptDrags" && params.enabled === true ? new Promise(() => {}) : {}));
  await assert.rejects(
    P.runGesture({ send, sleep: noSleep }, { from: { x: 0, y: 0 }, to: { x: 50, y: 0 }, steps: 3, commandTimeoutMs: 30 }),
    (err) => err.code === "DRAG_STUCK",
  );
  const sent = log.filter((c) => c.method === "Input.setInterceptDrags").map((c) => c.params.enabled);
  assert.equal(sent.at(-1), false, `turned off in cleanup (${sent})`);
});
