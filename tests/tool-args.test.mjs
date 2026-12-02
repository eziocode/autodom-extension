// Lenient tool arguments (server/tool-args.js): what a model that fills a
// call a little differently still gets through, what it never invents, and
// that a dropped parameter is said so. The same module runs in front of every
// tool in the real server; tests/client-compat.test.mjs checks that end to end.
import { test } from "node:test";
import assert from "node:assert/strict";
import { argNotesText, buildArgSpec, normalizeToolArgs, suggestParam } from "../server/tool-args.js";

const num = { type: "number" };
const DRAG = buildArgSpec({
  type: "object",
  properties: {
    sourceSelector: { type: "string" },
    sourceRef: { type: "string" },
    sourceX: num,
    sourceY: num,
    targetSelector: { type: "string" },
    targetRef: { type: "string" },
    targetX: num,
    targetY: num,
    deltaX: num,
    deltaY: num,
    via: { type: "array", items: { type: "object", properties: { x: num, y: num }, required: ["x", "y"] } },
    from: { type: "string", enum: ["viewport", "screenshot"] },
    mode: { type: "string", enum: ["auto", "mouse", "html5"] },
    steps: { type: "integer", minimum: 1, maximum: 120 },
    modifiers: { type: "array", items: { type: "string", enum: ["alt", "ctrl", "meta", "shift"] } },
    waitStable: { anyOf: [{ type: "boolean" }, { type: "number" }] },
    requireEffect: { type: "boolean" },
    observe: { anyOf: [{ type: "boolean" }, { type: "number" }] },
  },
});
const run = (tool, args, spec = DRAG) => normalizeToolArgs(tool, args, spec);
const fixed = (tool, args, spec) => run(tool, args, spec).args;

// ── values ──────────────────────────────────────────────────────────────

test("null and an empty string leave an optional parameter out", () => {
  // strict function-calling modes make a model send every field, null for the unused
  assert.deepEqual(fixed("drag_and_drop", { sourceSelector: "#a", deltaY: null, targetSelector: null, steps: "", requireEffect: null, via: "", modifiers: "  " }), { sourceSelector: "#a" });
});

test("an empty string is still a string: it is only dropped where a number, flag, list or object is expected", () => {
  // type_text {text: ""} clears a field; that must not be thrown away
  assert.equal(fixed("drag_and_drop", { sourceSelector: "" }).sourceSelector, "");
});

test("null stays where the schema accepts it", () => {
  const spec = buildArgSpec({ type: "object", properties: { value: { anyOf: [{ type: "string" }, { type: "null" }] } } });
  assert.deepEqual(fixed("set_attribute", { value: null }, spec), { value: null });
});

test("numbers arrive as strings: 80, -12.5, 80px", () => {
  assert.deepEqual(fixed("drag_and_drop", { deltaY: "-80", sourceX: " 12.5 ", deltaX: "80px", steps: "20" }), { deltaY: -80, sourceX: 12.5, deltaX: 80, steps: 20 });
  assert.equal(fixed("drag_and_drop", { steps: "2.5" }).steps, "2.5", "a fraction is not an integer: left for validation to report");
  assert.equal(fixed("drag_and_drop", { deltaY: "far" }).deltaY, "far", "not a number: left as it was");
});

test("booleans arrive as words, and a flag that is a boolean or a number takes either", () => {
  assert.deepEqual(fixed("drag_and_drop", { requireEffect: "True", waitStable: "false", observe: "1500" }), { requireEffect: true, waitStable: false, observe: 1500 });
  assert.equal(fixed("drag_and_drop", { observe: "true" }).observe, true);
  assert.equal(fixed("drag_and_drop", { requireEffect: 1 }).requireEffect, true);
});

test("a list arrives as JSON, as words, or as one item", () => {
  assert.deepEqual(fixed("drag_and_drop", { modifiers: "shift" }).modifiers, ["shift"]);
  assert.deepEqual(fixed("drag_and_drop", { modifiers: "Shift, ALT" }).modifiers, ["shift", "alt"], "split, and the words matched to the enum");
  assert.deepEqual(fixed("drag_and_drop", { modifiers: '["ctrl","meta"]' }).modifiers, ["ctrl", "meta"]);
  assert.deepEqual(fixed("drag_and_drop", { via: '[{"x":"10","y":20}]' }).via, [{ x: 10, y: 20 }], "JSON text, and its numbers coerced too");
  assert.deepEqual(fixed("drag_and_drop", { via: { x: 1, y: 2 } }).via, [{ x: 1, y: 2 }], "one waypoint is a list of one");
  assert.deepEqual(fixed("drag_and_drop", { via: [{ x: "5", y: "6" }] }).via, [{ x: 5, y: 6 }]);
});

test("an enum word matches in any case", () => {
  assert.deepEqual(fixed("drag_and_drop", { mode: " Mouse ", from: "SCREENSHOT" }), { mode: "mouse", from: "screenshot" });
  assert.equal(fixed("drag_and_drop", { mode: "teleport" }).mode, "teleport", "an unknown word is left for validation to reject");
});

test("a number or flag where text is expected becomes text", () => {
  const spec = buildArgSpec({ type: "object", properties: { text: { type: "string" }, key: { type: "string" } } });
  assert.deepEqual(fixed("type_text", { text: 12345, key: true }, spec), { text: "12345", key: "true" });
});

test("what is already right is untouched, including falsy values", () => {
  const a = { sourceSelector: "#a", deltaY: 0, requireEffect: false, via: [], steps: 8 };
  assert.deepEqual(fixed("drag_and_drop", a), a);
});

test("the whole argument object as JSON text, and no arguments at all", () => {
  assert.deepEqual(fixed("drag_and_drop", '{"sourceSelector":"#a","deltaY":"5"}'), { sourceSelector: "#a", deltaY: 5 });
  assert.deepEqual(fixed("drag_and_drop", undefined), {});
  assert.deepEqual(fixed("drag_and_drop", null), {});
  assert.equal(fixed("drag_and_drop", [1, 2]).length, 2, "an array is not an argument object: left alone");
});

// ── names ───────────────────────────────────────────────────────────────

test("a name that differs only in case or separators is the declared one", () => {
  const r = run("drag_and_drop", { source_selector: "#a", TargetSelector: "#b", "delta-y": 4 });
  assert.deepEqual(r.args, { sourceSelector: "#a", targetSelector: "#b", deltaY: 4 });
  assert.equal(r.notes.length, 3);
});

test("a declared name is never overridden by an alias", () => {
  const r = run("drag_and_drop", { sourceSelector: "#real", source: "#other", target: "#t" });
  assert.equal(r.args.sourceSelector, "#real");
  assert.equal(r.args.targetSelector, "#t");
  assert.ok(!r.notes.some((n) => /^source →/.test(n)), "nothing was applied, so nothing is claimed");
});

test("drag: source and target, in the words other tools use", () => {
  assert.deepEqual(fixed("drag_and_drop", { source: "#a", target: "#b" }), { sourceSelector: "#a", targetSelector: "#b" });
  assert.deepEqual(fixed("drag_and_drop", { source: "@e4", destination: "e9" }), { sourceRef: "@e4", targetRef: "@e9" });
  assert.deepEqual(fixed("drag_and_drop", { from: "#a", to: "#b" }), { sourceSelector: "#a", targetSelector: "#b" });
  assert.deepEqual(fixed("drag_and_drop", { start: { x: 10, y: 20 }, end: { x: 30, y: 40 } }), { sourceX: 10, sourceY: 20, targetX: 30, targetY: 40 });
  assert.deepEqual(fixed("drag_and_drop", { from: [1, 2], to: "30,40" }), { sourceX: 1, sourceY: 2, targetX: 30, targetY: 40 });
  assert.deepEqual(fixed("drag_and_drop", { startX: 1, startY: 2, endX: "3", endY: 4 }), { sourceX: 1, sourceY: 2, targetX: 3, targetY: 4 });
});

test("drag: `from` stays the coordinate-space flag when it is one", () => {
  assert.deepEqual(fixed("drag_and_drop", { sourceX: 1, sourceY: 2, targetX: 3, targetY: 4, from: "screenshot" }), { sourceX: 1, sourceY: 2, targetX: 3, targetY: 4, from: "screenshot" });
});

test("drag: an offset as dx/dy, or as a direction and a distance", () => {
  assert.deepEqual(fixed("drag_and_drop", { sourceSelector: "#h", dy: -80 }), { sourceSelector: "#h", deltaY: -80 });
  assert.deepEqual(fixed("drag_and_drop", { sourceSelector: "#h", direction: "Up", distance: 80 }), { sourceSelector: "#h", deltaY: -80 });
  assert.deepEqual(fixed("drag_and_drop", { sourceSelector: "#h", direction: "down", pixels: "50px" }), { sourceSelector: "#h", deltaY: 50 });
  assert.deepEqual(fixed("drag_and_drop", { sourceSelector: "#h", direction: "left", amount: -30 }), { sourceSelector: "#h", deltaX: -30 });
  assert.deepEqual(fixed("drag_and_drop", { sourceSelector: "#h", direction: "right", distance: 12 }), { sourceSelector: "#h", deltaX: 12 });
  // a direction with a target is not an offset: nothing to turn into one
  const withTarget = fixed("drag_and_drop", { sourceSelector: "#h", targetSelector: "#t", direction: "up", distance: 5 });
  assert.equal(withTarget.deltaY, undefined);
});

test("drag: mode in other words", () => {
  assert.equal(fixed("drag_and_drop", { mode: "real" }).mode, "mouse");
  assert.equal(fixed("drag_and_drop", { mode: "synthetic" }).mode, "html5");
  assert.equal(fixed("drag_and_drop", { mode: "default" }).mode, "auto");
});

test("hover and get_bounding_box: an element given as element/target, or a position", () => {
  const spec = buildArgSpec({ type: "object", properties: { selector: { type: "string" }, ref: { type: "string" }, x: num, y: num } });
  assert.deepEqual(fixed("hover", { element: "#menu" }, spec), { selector: "#menu" });
  assert.deepEqual(fixed("hover", { target: "@e12" }, spec), { ref: "@e12" });
  assert.deepEqual(fixed("hover", { position: { x: "5", y: 6 } }, spec), { x: 5, y: 6 });
  assert.deepEqual(fixed("get_bounding_box", { element: "#box" }, spec), { selector: "#box" });
});

test("click_at_coordinates: clientX/clientY and a position", () => {
  const spec = buildArgSpec({ type: "object", properties: { x: num, y: num, double: { type: "boolean" } } });
  assert.deepEqual(fixed("click_at_coordinates", { clientX: 4, clientY: "5", doubleClick: "true" }, spec), { x: 4, y: 5, double: true });
  assert.deepEqual(fixed("click_at_coordinates", { coordinates: [7, 8] }, spec), { x: 7, y: 8 });
});

test("step_trail: other words for its actions and counts", () => {
  const spec = buildArgSpec({ type: "object", properties: { action: { type: "string", enum: ["list", "get", "clear"] }, n: { type: "integer" }, last: { type: "integer" } } });
  assert.deepEqual(fixed("step_trail", { action: "show", step: "3" }, spec), { action: "get", n: 3 });
  assert.deepEqual(fixed("step_trail", { action: "Delete" }, spec), { action: "clear" });
  assert.deepEqual(fixed("step_trail", { action: "get", count: 2 }, spec), { action: "get", last: 2 });
});

test("every tool that takes a selector also takes the usual other names for it", () => {
  const spec = buildArgSpec({ type: "object", properties: { selector: { type: "string" }, text: { type: "string" } } });
  assert.deepEqual(fixed("click", { element: ".a", text: "x" }, spec), { selector: ".a", text: "x" });
  assert.deepEqual(fixed("click", { css: ".b" }, spec), { selector: ".b" });
  assert.deepEqual(fixed("click", { selector: ".keep", css: ".drop" }, spec).selector, ".keep");
  const own = buildArgSpec({ type: "object", properties: { selector: { type: "string" }, element: { type: "string" } } });
  assert.deepEqual(fixed("x", { element: "e" }, own), { element: "e" }, "a tool that declares `element` itself keeps it");
});

// ── what it will not do ─────────────────────────────────────────────────

test("an unknown parameter is dropped and named, with the likely meant one", () => {
  const r = run("drag_and_drop", { sourceSelector: "#a", targetSelectr: "#b", colour: "red" });
  assert.deepEqual(r.args, { sourceSelector: "#a" });
  assert.ok(r.notes.some((n) => n === 'ignored unknown parameter "targetSelectr" (did you mean "targetSelector"?)'), r.notes.join("|"));
  assert.ok(r.notes.some((n) => n === 'ignored unknown parameter "colour"'), "no guess when nothing is close");
});

test("an empty or null unknown field, and transport metadata, are not worth a note", () => {
  const r = run("drag_and_drop", { sourceSelector: "#a", extra: null, other: "", _meta: { progressToken: 1 } });
  assert.deepEqual(r.args, { sourceSelector: "#a" });
  assert.deepEqual(r.notes, []);
});

test("an object that takes any keys keeps them", () => {
  const spec = buildArgSpec({ type: "object", properties: { name: { type: "string" } }, additionalProperties: {} });
  assert.deepEqual(fixed("record", { name: "x", anything: 1 }, spec), { name: "x", anything: 1 });
});

test("a caller cannot pass the note channel", () => {
  assert.equal("_argNotes" in fixed("drag_and_drop", { sourceSelector: "#a", _argNotes: ["fake"] }), false);
});

test("a required value that is missing stays missing", () => {
  const spec = buildArgSpec({ type: "object", properties: { selector: { type: "string" } }, required: ["selector"] });
  assert.deepEqual(fixed("click", { selector: null }, spec), {}, "validation then says `selector` is required");
});

test("plain value fixes are not reported; renames and drops are", () => {
  assert.deepEqual(run("drag_and_drop", { deltaY: "5", requireEffect: "true" }).notes, []);
  assert.deepEqual(run("drag_and_drop", { sourceSelector: "#a", dy: 5 }).notes, ["dy → deltaY"]);
});

test("suggestParam: close names only", () => {
  const names = ["sourceSelector", "targetSelector", "deltaX", "holdMs"];
  assert.equal(suggestParam("sourceSelectr", names), "sourceSelector");
  assert.equal(suggestParam("holdms", names), "holdMs");
  assert.equal(suggestParam("color", names), null);
  assert.equal(suggestParam("x", names), null, "too short to guess");
});

test("argNotesText: one short line, bounded", () => {
  assert.equal(argNotesText([]), "");
  assert.equal(argNotesText(undefined), "");
  const line = argNotesText(["a → b"]);
  assert.match(line, /^\[autodom\] arguments adjusted: a → b\./);
  const many = argNotesText(Array.from({ length: 20 }, (_, i) => `k${i} → v${i}`));
  assert.match(many, /\+14 more/);
  assert.ok(many.length < 400);
});
