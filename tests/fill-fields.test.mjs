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
      id, nodeName: tag.toUpperCase(), tagName: tag.toUpperCase(), localName: tag, type, nodeType: 1, className: "", isConnected: true, labels: [], childNodes: [], textContent: "", disabled, readOnly: !!more.readOnly, hidden: !!more.hidden, clear: !!more.clear, min: "", max: "", step: "", form: null, seen: [],
      ...(tag === "input" && { name: more.name || "" }),
      getAttribute: (name) => (name === "role" ? role ?? null : name === "value" ? attrs.value ?? null : attrs[name] ?? null),
      hasAttribute: (name) => attrs[name] !== undefined,
      setAttribute: (name, v) => (attrs[name] = v),
      matches: (sel) => (sel === ":disabled" ? el.disabled : sel.split(",").includes(tag)),
      closest: () => null,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10, right: 10, bottom: 10 }),
      checkVisibility: (opts) => !el.hidden && !(el.clear && opts?.checkOpacity),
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
  // As the worker does: a field that is not ready is asked for once more, and then given up; a
  // custom element, which the page's own world has to set, counts as filled.
  const fill = async (values) => {
    const fields = Object.entries(values).map(([id, value]) => ({ selector: "#" + id, value }));
    const results = [];
    for (let giveUp = false; results.length < fields.length; ) {
      const reply = plain(await P._pageWfFillFields([], fields.slice(results.length), giveUp));
      if (reply.error) return reply;
      results.push(...reply.results);
      if (reply.custom) results.push({ selector: fields[results.length].selector, custom: true });
      giveUp = !!reply.waiting;
    }
    return { success: true, results };
  };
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
  // A box of the browser's own that the page ticks only when its server has agreed.
  for (const ms of [40, 400]) {
    let mine = false;
    const p = page(box({ on: (type, el) => type === "click" && !mine && ((el.checked = false), setTimeout(() => ((mine = true), (el.checked = true)), ms)) }));
    assert.equal((await p.one("true")).success, true, `${ms} ms`);
    assert.equal(p.f.seen.filter((e) => e === "click").length, 1, "clicked once");
  }
  const start = Date.now();
  await page(box()).one("true");
  assert.ok(Date.now() - start < 40, "one that is right at once costs no wait");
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
  const { error } = await list.one("hunter2");
  assert.match(error, /option not found.*"Red", "Blue"/);
  assert.ok(!error.includes("hunter2"), "never the given value");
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

test("a box that does not say whether it is ticked: never plain success", async () => {
  const mute = () => page({ tag: "span", id: "f", role: "checkbox" });
  const on = mute();
  assert.match((await on.one("true")).error, /^It is not known whether the checkbox is ticked.*clicked once/);
  assert.deepEqual(on.f.seen, ["click"]);
  const off = mute();
  assert.match((await off.one("false")).error, /^It is not known whether the checkbox is ticked.*Nothing was done/);
  assert.deepEqual(off.f.seen, []);
  const attrs = {};
  const speaks = page({ tag: "span", id: "f", role: "checkbox", attrs, on: () => (attrs["aria-checked"] = "true") });
  assert.equal((await speaks.one("true")).success, true, "it says so once it was clicked");
});

test("a field that is not ready is reported as waiting, and named only when it is given up", async () => {
  for (const [more, says] of [[{ disabled: true }, /is disabled/], [{ readOnly: true }, /read-only/]]) {
    const p = page({ id: "a" }, { id: "f", ...more }, { id: "z" });
    const ask = async (from, giveUp) => plain(await p.P._pageWfFillFields([], ["#a", "#f", "#z"].slice(from).map((selector) => ({ selector, value: "x" })), giveUp));
    assert.deepEqual(await ask(0, false), { success: true, results: [{ selector: "#a", success: true }], waiting: true });
    assert.deepEqual([p.elements[1].seen, p.elements[2].seen], [[], []], "later fields wait their turn");
    const given = await ask(1, true);
    assert.match(given.results[0].error, says);
    assert.equal(given.results[1].success, true);
    assert.equal(p.elements[1].value, "");
  }
});

test("of several matches the only one that is enabled is meant", async () => {
  const all = (p) => p.P._pageWfFillFields([], [{ selector: ".all", value: "x" }], true).then(plain);
  const twins = page({ id: "a", disabled: true }, { id: "b" });
  assert.equal((await all(twins)).results[0].success, true);
  assert.deepEqual(twins.elements.map((e) => e.value), ["", "x"]);
  assert.match((await all(page({ id: "a", disabled: true }, { id: "b", disabled: true }))).results[0].error, /disabled/);
  assert.match((await all(page({ id: "a" }, { id: "b" }))).results[0].error, /Ambiguous/);
});

test("a hidden field never wins over one that shows, also when that is disabled for now", async () => {
  const ask = async (p, giveUp) => plain(await p.P._pageWfFillFields([], [{ selector: ".all", value: "x" }], giveUp));
  const p = page({ id: "a", hidden: true }, { id: "b", disabled: true });
  assert.deepEqual(await ask(p, false), { success: true, results: [], waiting: true });
  p.elements[1].disabled = false;
  assert.equal((await ask(p, false)).results[0].success, true);
  assert.deepEqual(p.elements.map((e) => e.value), ["", "x"]);
  const never = page({ id: "a", hidden: true }, { id: "b", disabled: true });
  assert.match((await ask(never, true)).results[0].error, /disabled/);
  assert.equal(never.elements[0].value, "");
  assert.match((await ask(page({ id: "a", hidden: true }, { id: "b", hidden: true }), false)).results[0].error, /Ambiguous/);
  assert.equal((await ask(page({ id: "a", hidden: true }), false)).results[0].success, true, "the only match, as before");
});

test("a transparent box without a label counts when nothing that shows matches", async () => {
  const ask = async (p, value = "true") => plain(await p.P._pageWfFillFields([], [{ selector: ".all", value }], true)).results[0];
  const drawn = page(box({ clear: true }));
  drawn.P._pageWfLib();
  const alone = plain(await drawn.P._pageWfRunAction({ selector: "#f", hostPath: [], actionableOnly: true }, { action: "set", value: "true" }));
  assert.equal(alone.ok, true, JSON.stringify(alone));
  assert.equal(drawn.f.checked, true);
  assert.equal((await ask(page(box({ clear: true }), { id: "b", hidden: true }))).success, true, "a hidden twin does not matter");
  const twins = page(box({ clear: true }), box({ id: "b" }));
  assert.equal((await ask(twins)).success, true);
  assert.deepEqual(twins.elements.map((e) => e.checked), [false, true], "one that shows wins");
  const waits = page(box({ clear: true }), box({ id: "b", disabled: true }));
  assert.match((await ask(waits)).error, /disabled/);
  assert.equal(waits.f.checked, false);
  assert.match((await ask(page(box({ clear: true }), box({ id: "b", clear: true })))).error, /Ambiguous/);
  const text = page({ id: "f", clear: true });
  assert.equal(plain(await text.P._pageWfRunAction({ selector: "#f", hostPath: [], actionableOnly: true }, { action: "set", value: "x" })).ok, false, "only boxes are drawn that way");
});

test("the search in all frames: a transparent box gives way to a field that shows, ready or not", async () => {
  const target = (selector) => ({ frameId: 0, documentId: "top-1", hostPath: [], selector });
  const clear = { target: target("#clear"), faint: true };
  for (const [set, unusable, chosen] of [
    [[clear], [], "#clear"],
    [[clear, { target: target("#shown") }], [], "#shown"],
    [[clear], [{ target: target("#off"), unusable: "disabled" }], null],
    [[clear], [{ target: target("#off"), unusable: "disabled", faint: true }], "#clear"],
  ]) {
    const done = [];
    const sw = await ready({ scripts: { _pageWfRunAction: ([t]) => (t.actionableOnly ? (done.push(t.selector), { ok: true, via: "document" }) : { ok: false, needsContext: true }) } });
    documents(sw);
    sw.ctx.AutoDOMContext.collect = async (_t, q) => ({ results: q.action === "set" ? set : unusable, searchComplete: true });
    const { result } = await sw.tool("fill_form", { fields: [list3[0]], observe: false, timeout: 200 });
    assert.deepEqual(done, chosen ? [chosen] : [], JSON.stringify(result));
    if (!chosen) assert.equal(result.results[0].error, "the field is disabled");
  }
});

test("a page that arrives while the first field is looked for is the one to fill; after it, no other", async () => {
  const filled = [];
  const sw = await ready({ tab: { status: "loading" }, scripts: { _pageWfRunAction: ([t], { target }) => (filled.push(`${t.selector} ${target.documentIds?.[0]}`), { ok: true, via: "document" }) } });
  const now = documents(sw);
  const all = sw.chrome.webNavigation.getAllFrames;
  let looks = 0;
  // Between the look at the tab and the act the new page comes, twice.
  sw.chrome.webNavigation.getAllFrames = async () => { const list = await all(); if (++looks < 3) now[0] = `top-${looks + 1}`; return list; };
  let { result } = await sw.tool("fill_form", { fields: list3.slice(0, 2), observe: false });
  assert.deepEqual(filled, ["#a top-3", "#b top-3"], JSON.stringify(result));
  assert.deepEqual(result.results.map((r) => r.success), [true, true]);
  // H2 holds from the first field on.
  filled.length = 0;
  const run = sw.chrome.scripting.executeScript;
  sw.chrome.scripting.executeScript = async (spec) => { const out = await run(spec); if (filled.length === 1) now[0] = "other"; return out; };
  ({ result } = await sw.tool("fill_form", { fields: list3.slice(0, 2), observe: false }));
  assert.equal(filled.length, 1);
  assert.match(result.results[1].error, /^not filled: the page was left/);
  // An act that may have run in the old page settles it as well.
  filled.length = 0;
  now[0] = "top-9";
  sw.chrome.scripting.executeScript = async (spec) => { if (spec.args?.[1]?.value) { filled.push("maybe"); now[0] = "top-10"; throw new Error("Frame with ID 0 was removed."); } return run(spec); };
  ({ result } = await sw.tool("fill_form", { fields: list3.slice(0, 2), observe: false }));
  assert.equal(filled.length, 1, "nothing goes into the page that came");
  assert.match(result.results[0].error, /^It is not known/);
});

test("the page library is put in once more at most", async () => {
  const sw = await ready({ scripts: { _pageWfFillFields: () => ({ ok: false, needLib: true, error: "workflow lib not loaded" }) } });
  const { result } = await sw.tool("iframe_interact", { frameId: 7, action: "fill_form", fields: [list3[0]] });
  assert.match(JSON.stringify(result), /not loaded/);
  assert.equal(sw.calls.filter((c) => c.name === "_pageWfFillFields").length, 2);
});

test("a round ends at a custom element, and after a field that took its time", async () => {
  const p = page({ id: "a" }, { tag: "my-field", id: "f" }, { id: "z" });
  const list = (...ids) => ids.map((id) => ({ selector: "#" + id, value: "x" }));
  assert.deepEqual(plain(await p.P._pageWfFillFields([], list("a", "f", "z"), false)), { success: true, results: [{ selector: "#a", success: true }], custom: true });
  assert.equal(p.elements[2].value, "", "what comes after it waits for it");
  const slow = page(box({ on: (type, el) => type === "click" && ((el.checked = false), setTimeout(() => (el.checked = true), 150)) }), { id: "z" });
  const reply = plain(await slow.P._pageWfFillFields([], [{ selector: "#f", value: "true" }, { selector: "#z", value: "x" }], false));
  assert.deepEqual(reply, { success: true, results: [{ selector: "#f", success: true }], more: true });
  const start = Date.now();
  const none = page(box({ on: (type, el) => type === "click" && (el.checked = false) }));
  assert.match(plain(await none.P._pageWfFillFields([], [{ selector: "#f", value: "true" }], false, 0)).results[0].error, /did not take it/);
  assert.ok(Date.now() - start < 60, "no time left to wait: it is read once");
});

test("a check step on a box that is disabled but right already ends at once", async () => {
  for (const [checked, value] of [[true, true], [false, false]]) {
    const p = page(box({ checked, disabled: true }));
    const start = Date.now();
    const res = plain(await p.P._pageWfRunStep({ action: "check", value, locator: { css: "#f" } }, 2000));
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.ok(Date.now() - start < 500, `${Date.now() - start} ms`);
    assert.deepEqual(p.f.seen, []);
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

// A tab whose frame 0 and frame 7 hold documents that a test can replace.
function documents(sw) {
  const now = { 0: "top-1", 7: "frame-1" };
  const list = () => Object.entries(now).map(([id, documentId]) => ({ frameId: Number(id), documentId, url: `https://crm.test/${documentId}` }));
  sw.chrome.webNavigation.getAllFrames = async () => list();
  sw.chrome.webNavigation.getFrame = async ({ frameId }) => list().find((f) => f.frameId === frameId) || null;
  const run = sw.chrome.scripting.executeScript;
  sw.chrome.scripting.executeScript = async (spec) => {
    const [pinned] = spec.target.documentIds || [];
    if (pinned && !Object.values(now).includes(pinned)) throw new Error(`No document with id ${pinned} in tab with id 1`);
    const documentId = pinned || now[spec.target.frameIds?.[0] ?? 0];
    return (await run(spec)).map((entry) => ({ ...entry, documentId }));
  };
  return now;
}
const PLACES = [["fill_form", {}, 0], ["iframe_interact", { frameId: 7, action: "fill_form" }, 7], ["shadow_interact", { piercingSelector: "#host >>> #a", action: "fill_form" }, 0]];
const list3 = ["#a", "#b", "#c"].map((selector) => ({ selector, value: "secret" }));
// A page where #b never becomes ready. filled: what was set, with the document it went to.
async function stuckAt(place, meanwhile) {
  const filled = [];
  const at = (target) => target.documentIds?.[0] ?? "any";
  let polls = 0;
  const sw = await ready({ scripts: {
    _pageWfRunAction: ([target, step], { target: where }) => {
      if (step.action !== "set") return { ok: true };
      if (target.selector === "#b") return meanwhile?.(++polls, sw), { ok: false, miss: true };
      return filled.push(`${target.selector} ${at(where)}`), { ok: true, via: "document" };
    },
    _pageWfObserveAct: undefined,
    _pageWfFillFields: ([, fields, giveUp], { target: where }) => {
      const results = [];
      for (const { selector } of fields) {
        if (selector === "#b") {
          if (!(giveUp && !results.length)) return meanwhile?.(++polls, sw), { success: true, results, waiting: true };
          results.push({ selector, error: "the field is disabled" });
        } else filled.push(`${selector} ${at(where)}`), results.push({ selector, success: true });
      }
      return { success: true, results };
    },
  } });
  const now = documents(sw);
  sw.ctx.AutoDOMContext.collect = async () => ({ results: [{ target: {}, unusable: "disabled" }], searchComplete: true });
  return { sw, now, filled, call: (more) => sw.tool(place[0], { ...place[1], fields: list3, observe: false, ...more }) };
}

test("a page that is left during the wait: the rest is not filled anywhere, and the reply says so", async () => {
  for (const place of PLACES) {
    let page;
    page = await stuckAt(place, (n) => n === 2 && (page.now[place[2]] = "another"));
    const { result, ms } = await page.call();
    assert.equal(page.filled.length, 1, `${place[0]}: ${page.filled}`);
    assert.deepEqual(plain(result.results[0]), { selector: "#a", success: true });
    for (const r of result.results.slice(1)) assert.match(r.error, /^not filled: the (page|frame) was left/, place[0]);
    assert.equal(result.results.length, 3);
    assert.ok(ms < 900, `${place[0]}: at once, not when the wait is over (${ms} ms)`);
  }
});

test("a frame that is replaced in a tab that is still loading: told as the frame's going", async () => {
  let page;
  const place = PLACES[1];
  page = await stuckAt(place, (n) => n === 2 && (page.now[7] = "another"));
  page.sw.tabs.get(1).status = "loading";
  const { result } = await page.call();
  assert.equal(page.filled.length, 1);
  assert.deepEqual(result.results.map((r) => r.success || r.error), [true, "not filled: the frame was left meanwhile", "not filled: the frame was left meanwhile"]);
});

test("a page that goes away while a round is in it: what that round did is not known", async () => {
  for (const place of PLACES) {
    for (const goes of [() => { throw new Error("Frame with ID 7 was removed."); }, () => null]) {
      const page = await stuckAt(place, goes);
      const run = page.sw.chrome.scripting.executeScript;
      page.sw.chrome.scripting.executeScript = async (spec) => {
        const [entry] = await run(spec);
        return spec.args?.[1]?.value || Array.isArray(spec.args?.[1]) ? [{ ...entry, result: goes() }] : [entry];
      };
      const { result } = await page.call({ fields: [list3[0]] });
      assert.match(result.results[0].error, /^It is not known whether this field was filled|gave no answer/, `${place[0]}: ${JSON.stringify(result)}`);
      assert.equal(result.success, true);
    }
  }
});

test("a cancelled call fills nothing more, and says what it had filled", async () => {
  for (const place of PLACES) {
    const page = await stuckAt(place);
    const aborter = new AbortController();
    page.sw.ctx.__signal = aborter.signal;
    page.sw.ctx.__args = { ...place[1], fields: list3 };
    const running = page.sw.run(`TOOL_HANDLERS.get("${place[0]}")(__args, { ..._makeCallContext({ origin: "bridge", tabId: 1 }), signal: __signal })`);
    await new Promise((r) => setTimeout(r, 250));
    aborter.abort("client_cancelled");
    const start = Date.now();
    const result = plain(await running);
    assert.ok(Date.now() - start < 400, `${place[0]}: ${Date.now() - start} ms`);
    assert.deepEqual([result.error, result.cancelled, page.filled.length], ["CANCELLED", true, 1], place[0]);
    assert.deepEqual(result.results.map((r) => r.success || r.error), [true, "not filled: the call was cancelled", "not filled: the call was cancelled"], place[0]);
  }
});

test("a click or a text that waits for its element is not done after a cancel either", async () => {
  for (const [tool, params] of [["click", { selector: "#late" }], ["type_text", { selector: "#late", text: "x" }]]) {
    let there = false;
    let done = 0;
    const sw = await ready({ scripts: { _pageWfRunAction: () => (there ? (done++, { ok: true, via: "document" }) : { ok: false, miss: true }) } });
    const aborter = new AbortController();
    Object.assign(sw.ctx, { __signal: aborter.signal, __args: params });
    const running = sw.run(`TOOL_HANDLERS.get("${tool}")(__args, { ..._makeCallContext({ origin: "bridge", tabId: 1 }), signal: __signal })`);
    await new Promise((r) => setTimeout(r, 200));
    aborter.abort("client_cancelled");
    there = true;
    await running;
    assert.equal(done, 0, tool);
  }
});

test("all waiting of a call has one limit, so the reply always comes; ready fields are filled after it", async () => {
  for (const place of PLACES) {
    const page = await stuckAt(place);
    page.sw.ctx.__args = { ...place[1], fields: [list3[1], list3[1], list3[1], list3[2]], timeout: 10000 };
    const start = Date.now();
    const result = plain(await page.sw.run(`TOOL_HANDLERS.get("${place[0]}")(__args, { ..._makeCallContext({ origin: "bridge", tabId: 1 }), deadline: Date.now() + 1600 })`));
    const ms = Date.now() - start;
    assert.ok(ms > 700 && ms < 1300, `${place[0]}: half of the call's own time, not 30 s (${ms} ms)`);
    assert.deepEqual(result.results.map((r) => r.success || r.error), ["the field is disabled", "the field is disabled", "the field is disabled", true], place[0]);
    assert.match(result.note, /time for waiting/, place[0]);
  }
});

test("the frame of a field that went to another page is not filled; one that comes later is", async () => {
  const sw = await ready({ scripts: { _pageWfRunAction: ([target, step], { target: where }) => (target.actionableOnly ? { ok: true, via: "document", at: where } : { ok: false, needsContext: true }) } });
  const now = documents(sw);
  let rows = [];
  sw.ctx.AutoDOMContext.collect = async (_t, q) => ({ results: q.action === "set" ? rows : [], searchComplete: true });
  const row = (frameId) => ({ target: { frameId, documentId: now[frameId], hostPath: [], selector: "#a" } });
  const go = (change) => (setTimeout(change, 200), sw.tool("fill_form", { fields: [list3[0]], observe: false }));
  let { result } = await go(() => { now[7] = "frame-2"; rows = [row(7)]; });
  assert.match(result.results[0].error, /^not filled: the frame was left/);
  // The frames of a page that is being left go first, and the search is then only incomplete.
  sw.ctx.AutoDOMContext.collect = async () => (setTimeout(() => (now[0] = "top-2"), 100), { results: [], searchComplete: false });
  ({ result } = await sw.tool("fill_form", { fields: [list3[0]], observe: false }));
  assert.equal(result.results[0].error, "not filled: the page was left meanwhile");
  sw.ctx.AutoDOMContext.collect = async (_t, q) => ({ results: q.action === "set" ? rows : [], searchComplete: true });
  rows = [];
  ({ result } = await go(() => { now[9] = "new"; rows = [row(9)]; }));
  assert.equal(result.results[0].success, true, JSON.stringify(result));
});

// The page's answers in turn; the last one stays.
const inTurn = (...answers) => () => (answers.length > 1 ? answers.shift() : answers[0]);

test("fill_form in the page waits for a field that is about to be enabled, and says so when it never is", async () => {
  const miss = { ok: false, miss: true };
  const soon = await ready({ scripts: { _pageWfRunAction: inTurn(miss, miss, { ok: true, via: "document" }) } });
  assert.deepEqual(plain((await soon.tool("fill_form", { fields: [{ selector: "#state", value: "x" }] })).result.results), [{ selector: "#state", success: true }]);
  // Never: only then it looks for one that cannot be used.
  const never = await ready({ scripts: { _pageWfRunAction: () => miss } });
  const asked = [];
  never.ctx.AutoDOMContext.collect = async (_tab, query) => (asked.push(query.action), { results: [{ target: { selector: "#state" }, unusable: "disabled" }], searchComplete: true });
  const { result } = await never.tool("fill_form", { fields: [{ selector: "#state", value: "x" }], timeout: 300 });
  assert.equal(result.results[0].error, "the field is disabled");
  assert.ok(result.results[0].waited_ms >= 300, JSON.stringify(result));
  assert.deepEqual(asked, ["unusable"]);
});

for (const [tool, params] of [["iframe_interact", { frameId: 7 }], ["shadow_interact", { piercingSelector: "#host >>> #a" }]]) {
  test(`${tool} fill_form waits for such a field on the worker's clock, then goes on with the next`, async () => {
    const three = ["#a", "#b", "#c"].map((selector) => ({ selector, value: "x" }));
    const ok = (...names) => names.map((selector) => ({ selector, success: true }));
    const run = async (answers, more) => {
      const sw = await ready({ scripts: { _pageWfFillFields: inTurn(...answers) } });
      const { result, ms } = await sw.tool(tool, { ...params, action: "fill_form", fields: three, ...more });
      return { result: plain(result.results), ms, asked: sw.calls.filter((c) => c.name === "_pageWfFillFields").map((c) => [c.args[1].map((f) => f.selector).join(), c.args[2]]) };
    };
    const waiting = (...results) => ({ success: true, results, waiting: true });
    const soon = await run([waiting(...ok("#a")), waiting(), { success: true, results: ok("#b", "#c") }]);
    assert.deepEqual(soon.result, ok("#a", "#b", "#c"));
    assert.deepEqual(soon.asked, [["#a,#b,#c", false], ["#b,#c", false], ["#b,#c", false]]);
    const never = await run([...Array(8).fill(waiting()), { success: true, results: [{ selector: "#a", error: "the field is disabled" }, ...ok("#b", "#c")] }]);
    assert.deepEqual(never.asked.at(-1), ["#a,#b,#c", true], "given up when the time is over");
    assert.equal(never.result[0].error, "the field is disabled");
    assert.ok(never.ms >= 1000 && never.ms < 2500, `${never.ms} ms`);
  });
}

const fields = [{ selector: "#a", value: "1" }, { selector: "my-field", value: "2" }, { selector: "#z", value: "3" }];
for (const [tool, params, hostPath] of [
  ["iframe_interact", { frameId: 7 }, []],
  ["shadow_interact", { piercingSelector: "#host >>> #a" }, ["#host"]],
]) {
  test(`${tool} fill_form asks the page library in that place, and the page's own world only for custom elements`, async () => {
    const sw = await ready({
      scripts: {
        _pageWfFillFields: ([, [{ selector }]]) => (selector === "#a" ? { success: true, results: [{ selector: "#a", success: true }], custom: true } : { success: true, results: [{ selector, success: true }] }),
        _runIframeInteractInPage: () => ({ success: true, results: [{ selector: "my-field", success: true }] }),
      },
    });
    const { result } = await sw.tool(tool, { ...params, action: "fill_form", fields });
    assert.deepEqual(plain(result.results), fields.map(({ selector }) => ({ selector, success: true })));
    assert.deepEqual(sw.calls.map((c) => c.name).filter((name) => /FillFields|IframeInteract/.test(name)), ["_pageWfFillFields", "_runIframeInteractInPage", "_pageWfFillFields"], "in the given order");
    const [lib, own] = ["_pageWfFillFields", "_runIframeInteractInPage"].map((name) => sw.calls.find((c) => c.name === name));
    assert.deepEqual([lib.world, own.world], ["ISOLATED", "MAIN"]);
    assert.deepEqual(plain([lib.args.slice(0, 3), own.args[4], own.args[8]]), [[hostPath, fields, false], [fields[1]], hostPath]);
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
