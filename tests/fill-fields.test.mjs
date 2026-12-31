// fill_form's one rule for all kinds of field, in the real page library on fake elements. The
// worker's half: where it sends the fields of a frame or a shadow root, and what counts as ok.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { plain, ready } from "./helpers/sw-harness.mjs";
import { failedField } from "../server/unknown-navigation.js";

const source = readFileSync(new URL("../extension/background/workflow-engine.js", import.meta.url), "utf8");

// A page with these elements. `more` of an element: type, role, checked, value, attributes, on(type).
function page(...specs) {
  const elements = specs.map(({ tag = "input", id, type = "text", role, attrs = {}, disabled = false, on, clean = (v) => v, ...more }) => {
    let value = more.value ?? "";
    let checked = !!more.checked;
    const el = {
      id, nodeName: tag.toUpperCase(), tagName: tag.toUpperCase(), localName: tag, type, nodeType: 1, className: "", isConnected: true, labels: [], childNodes: [], textContent: "", min: "", max: "", step: "", form: null, seen: [],
      ...(tag === "input" && { name: more.name || "" }),
      getAttribute: (name) => (name === "role" ? role ?? null : name === "value" ? attrs.value ?? null : attrs[name] ?? null),
      hasAttribute: (name) => attrs[name] !== undefined,
      setAttribute: (name, v) => (attrs[name] = v),
      matches: (sel) => (sel === ":disabled" ? disabled : sel.split(",").includes(tag)),
      closest: () => null,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10, right: 10, bottom: 10 }),
      checkVisibility: () => true,
      scrollIntoView() {}, focus() {}, getRootNode: () => document,
      dispatchEvent: (e) => (el.seen.push(e.type), on?.(e.type, el), true),
      click() {
        el.seen.push("click");
        if (/^(checkbox|radio)$/.test(type) && tag === "input") {
          if (type === "radio") elements.filter((e) => e.type === "radio" && e.name === el.name).forEach((e) => (e.checked = false));
          checked = type === "radio" ? true : !checked;
          for (const t of ["input", "change"]) el.dispatchEvent({ type: t });
        }
        on?.("click", el);
      },
    };
    if (tag === "input") Object.defineProperty(el, "checked", { get: () => checked, set: (v) => (checked = v) });
    if (["input", "textarea", "select"].includes(tag)) Object.defineProperty(el, "value", { get: () => value, set: (v) => (value = clean(String(v))) });
    if (more.options) el.options = more.options.map(([v, text]) => ({ value: v, text }));
    return el;
  });
  const document = {
    title: "", body: null, documentElement: {},
    querySelectorAll: (sel) => {
      if (sel === "[[") throw new SyntaxError("'[[' is not a valid selector.");
      return sel === "input[type=radio]" ? elements.filter((e) => e.type === "radio") : elements.filter((e) => sel === "#" + e.id || sel === ".all");
    },
  };
  const context = vm.createContext({ document, Event, MouseEvent: Event, MessageChannel, URL, setTimeout, innerWidth: 100, innerHeight: 100, location: { origin: "https://x.test" }, getComputedStyle: () => ({ display: "block", visibility: "visible" }), HTMLInputElement: class {}, HTMLTextAreaElement: class {}, HTMLSelectElement: class {} });
  context.window = context;
  vm.runInContext(source, context);
  const P = context.AutoDOMWorkflow._page;
  P._pageWfLib();
  const fill = async (values, more) => plain(await P._pageWfFillFields([], Object.entries(values).map(([id, value]) => ({ selector: "#" + id, value }))));
  return { P, fill, one: async (value) => (await fill({ f: value })).results[0], f: elements[0], elements };
}
const box = (more) => ({ id: "f", type: "checkbox", ...more });

test("a checkbox: the words for yes and no in any case, its own value, and nothing else", async () => {
  for (const [checked, value, want] of [
    ...["true", "ON", "yes", "1", "Checked", " true "].map((v) => [false, v, true]),
    ...["false", "Off", "no", "0", "unchecked", ""].map((v) => [true, v, false]),
    [false, "terms-v2", true],
  ]) {
    const p = page(box({ checked, attrs: { value: "terms-v2" } }));
    assert.deepEqual(await p.one(value), { selector: "#f", success: true }, value);
    assert.deepEqual([p.f.checked, p.f.seen], [want, ["click", "input", "change"]], value);
  }
  const p = page(box({ attrs: { value: "terms-v2" } }));
  const { error } = await p.one("s3cret-maybe");
  assert.match(error, /true \/ on \/ yes \/ 1 \/ checked.*false \/ off \/ no \/ 0 \/ unchecked.*"terms-v2"/);
  assert.ok(!error.includes("s3cret"), "the value may be a secret for another field");
  assert.deepEqual([p.f.checked, p.f.seen], [false, []]);
});

test("a box that is right already is left alone, without events", async () => {
  for (const checked of [true, false]) {
    const p = page(box({ checked }));
    assert.equal((await p.one(String(checked))).success, true);
    assert.deepEqual(p.f.seen, []);
  }
});

test("a radio is chosen by a word or its own value, also when that is \"no\", and is never unticked", async () => {
  const group = () => page({ id: "f", type: "radio", name: "g", attrs: { value: "no" } }, { id: "b", type: "radio", name: "g", checked: true, attrs: { value: "yes" } });
  for (const value of ["true", "no"]) {
    const p = group();
    assert.equal((await p.one(value)).success, true, value);
    assert.deepEqual(p.elements.map((e) => e.checked), [true, false], value);
  }
  const p = group();
  assert.match((await p.fill({ b: "false" })).results[0].error, /cannot be unticked: choose another/);
  assert.equal(p.elements[1].checked, true);
});

test("a disabled box, and one the page puts back a moment later, are errors", async () => {
  const off = page(box({ disabled: true }));
  assert.match((await off.one("true")).error, /disabled/);
  assert.deepEqual(off.f.seen, []);
  for (const later of [(put) => put(), (put) => void Promise.resolve().then(put), (put) => void setImmediate(put)]) {
    const p = page(box({ on: (type, el) => type === "click" && later(() => (el.checked = false)) }));
    assert.match((await p.one("true")).error, /did not take it.*put it back/);
  }
});

test("a switch or checkbox of the page's own making, also when it changes a little later", async () => {
  for (const role of ["switch", "checkbox", "radio"]) {
    const attrs = { "aria-checked": "false" };
    const p = page({ tag: "span", id: "f", role, attrs, on: (type) => type === "click" && setTimeout(() => (attrs["aria-checked"] = "true"), 30) });
    assert.equal((await p.one("true")).success, true, role);
    assert.deepEqual(p.f.seen, ["click"]);
  }
  const deaf = page({ tag: "span", id: "f", role: "switch", attrs: { "aria-checked": "false" } });
  assert.match((await deaf.one("true")).error, /did not take it/);
});

test("kinds of input that keep only certain values: another one is an error, and the field stays as it was", async () => {
  const date = (v) => (/^\d{4}-\d\d-\d\d$/.test(v) ? v : "");
  for (const [type, good, bad, clean, says] of [
    ["date", "2026-12-31", "31.12.", date, /YYYY-MM-DD/],
    ["number", "42", "many", (v) => (v === "" || Number.isNaN(Number(v)) ? "" : v), /a number/],
    ["range", "7", "99", (v) => String(Math.min(10, Number(v) || 0)), /a number from 0 to 10/],
    ["color", "#00FF00", "green", (v) => (/^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : "#000000"), /#rrggbb/],
  ]) {
    const p = page({ id: "f", type, clean });
    p.f.max = "10";
    const before = p.f.value;
    assert.match((await p.one(bad)).error, says, type);
    assert.deepEqual([p.f.value === clean(before), p.f.seen], [true, []], type);
    assert.equal((await p.one(good)).success, true, type);
    assert.deepEqual(p.f.seen, ["input", "change"], type);
  }
  assert.match((await page({ id: "f", type: "file" }).one("a.txt")).error, /upload_file/);
  assert.match((await page({ id: "f", type: "submit" }).one("x")).error, /use click/);
});

test("lists take a value or a text; editable content is filled; a missing or doubled field is an error", async () => {
  const list = page({ tag: "select", id: "f", options: [["r", "Red"], ["b", "Blue"]], value: "r" });
  assert.equal((await list.one("Blue")).success, true);
  assert.equal(list.f.value, "b");
  assert.match((await list.one("Grey")).error, /option not found/);
  const rich = page({ tag: "div", id: "f" });
  rich.f.isContentEditable = true;
  assert.equal((await rich.one("new")).success, true);
  assert.deepEqual([rich.f.textContent, rich.f.seen], ["new", ["input"]]);
  assert.match((await page({ tag: "div", id: "f" }).one("x")).error, /^Cannot type into <div>/);
  const two = page(box(), box({ id: "g" }));
  assert.deepEqual((await two.fill({ h: "x" })).results, [{ selector: "#h", error: "Not found" }]);
  assert.deepEqual(plain(await two.P._pageWfFillFields([], [{ selector: ".all", value: "x" }])).results, [{ selector: ".all", error: "Ambiguous field" }]);
  assert.match(plain(await two.P._pageWfFillFields([], [{ selector: "[[", value: "x" }])).error, /not a valid selector/);
  assert.deepEqual((await page({ tag: "my-field", id: "f" }).one("x")), { selector: "#f", custom: true });
});

test("text into a box says what to use, whichever tool sends it", async () => {
  for (const type of ["checkbox", "radio"]) {
    const p = page({ id: "f", type });
    const res = p.P._pageWfRunAction({ hostPath: [], selector: "#f" }, { action: "fill", value: "true" });
    assert.match(res.error, new RegExp(`${type} takes no text: use fill_form`));
    assert.deepEqual([p.f.value, p.f.seen], ["", []]);
  }
});

test("undo: a box as it was, a radio by the one that was chosen before", async () => {
  const set = async (p, id, value) => plain(await p.P._pageWfRunAction({ hostPath: [], selector: "#" + id }, { action: "set", value, undo: true }));
  const ticked = await set(page(box()), "f", "true");
  assert.deepEqual([ticked.did, ticked.prev], ["check", { kind: "check", value: false }]);
  const group = page({ id: "a", type: "radio", name: "g" }, { id: "b", type: "radio", name: "g", checked: true });
  const chosen = await set(group, "a", "true");
  assert.deepEqual([chosen.prev, chosen.after.id], [{ kind: "check", value: true }, "b"]);
  const none = await set(page({ id: "a", type: "radio", name: "g" }), "a", "true");
  assert.equal(none.prev.kind, "none");
});

// ─── The worker ──────────────────────────────────────────────

const fields = [{ selector: "#a", value: "1" }, { selector: "my-field", value: "2" }];
for (const [tool, params, hostPath] of [
  ["iframe_interact", { frameId: 7 }, []],
  ["shadow_interact", { piercingSelector: "#host >>> #a" }, ["#host"]],
]) {
  test(`${tool} fill_form asks the page library in that place, and the page's own world only for custom elements`, async () => {
    const sw = await ready({
      scripts: {
        _pageWfFillFields: () => ({ success: true, results: [{ selector: "#a", success: true }, { selector: "my-field", custom: true }] }),
        _runIframeInteractInPage: () => ({ success: true, results: [{ selector: "my-field", success: true }] }),
      },
    });
    const { result } = await sw.tool(tool, { ...params, action: "fill_form", fields });
    assert.deepEqual(plain(result.results), [{ selector: "#a", success: true }, { selector: "my-field", success: true }]);
    const [lib, own] = ["_pageWfFillFields", "_runIframeInteractInPage"].map((name) => sw.calls.find((c) => c.name === name));
    assert.deepEqual([lib.world, own.world], ["ISOLATED", "MAIN"]);
    assert.deepEqual(plain([lib.args, own.args[4], own.args[8]]), [[hostPath, fields], [fields[1]], hostPath]);
    if (params.frameId) assert.deepEqual(plain(lib.target.frameIds), [7]);
  });
}

test("a form with a field that failed is not ok: batches, the trail and the server's agents", async () => {
  const reply = { success: true, results: [{ selector: "#a", success: true }, { selector: "#b", error: "the checkbox is disabled" }] };
  const sw = await ready({ scripts: { _pageWfRunAction: ([, step]) => (step.value === "bad" ? { ok: false, error: "the checkbox is disabled" } : { ok: true, via: "document" }) } });
  const form = (value) => ({ tool: "fill_form", params: { fields: [{ selector: "#b", value }] } });
  const { result } = await sw.tool("batch_actions", { actions: [form("bad"), form("good")] });
  assert.deepEqual([result.ok, result.executed], [false, 1], JSON.stringify(result));
  assert.equal(result.results[0].result.success, true, "the reply of the form keeps its format");
  assert.equal(sw.run("_whyNotOk")(reply), "Field #b: the checkbox is disabled");
  assert.equal(failedField(reply), "Field #b: the checkbox is disabled");
  assert.equal(failedField({ success: true, results: [{ selector: "#a", success: true }] }), "");
});
