// iframe_interact and shadow_interact in the real worker: what is typed, and what they
// answer when a value is missing. And what any tool answers when its page function throws.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { plain, ready, panelSender } from "./helpers/sw-harness.mjs";

const FRAME = { frameId: 7, selector: "#field" };
const SHADOW = { piercingSelector: "#host >>> #field" };

async function typing(tool, params) {
  const sent = [];
  const sw = await ready({ scripts: { _runIframeInteractInPage: (args) => (sent.push(args), { success: true }) } });
  if (tool === "shadow_interact") {
    const run = sw.chrome.scripting.executeScript;
    sw.chrome.scripting.executeScript = (call) => (call.func.name === "" && sent.push(call.args), run(call));
  }
  const { result } = await sw.tool(tool, params);
  return { result, sent };
}

test("iframe_interact type: `value` and `text` both give the text, `value` first", async () => {
  for (const [given, typed] of [[{ value: "a" }, "a"], [{ text: "b" }, "b"], [{ value: "a", text: "b" }, "a"], [{ value: "", text: "b" }, ""], [{ text: "" }, ""]]) {
    const { result, sent } = await typing("iframe_interact", { ...FRAME, action: "type", ...given });
    assert.equal(result.error, undefined, JSON.stringify(given));
    assert.equal(sent[0][3], typed, JSON.stringify(given));
  }
});

test("without a value nothing reaches the page, where it would be the word null", async () => {
  for (const [tool, target] of [["iframe_interact", FRAME], ["shadow_interact", SHADOW]]) {
    for (const [action, params] of [["type", {}], ["select_option", {}], ["fill_form", { fields: [{ selector: "#a", value: "x" }, { selector: "#b" }] }]]) {
      const { result, sent } = await typing(tool, { ...target, action, ...params });
      assert.match(String(result.error), /value/, `${tool} ${action}`);
      assert.equal(sent.length, 0, `${tool} ${action}`);
    }
  }
});

test("the other actions need no value", async () => {
  for (const action of ["click", "query", "extract_text", "hover", "scroll", "check_element_state", "get_dom_state"]) {
    const { result, sent } = await typing("iframe_interact", { ...FRAME, action, ...(action === "click" && { selector: undefined, text: "Go" }) });
    assert.equal(result.error, undefined, action);
    assert.equal(sent.length, 1, action);
    if (action === "click") assert.equal(sent[0][2], "Go");
  }
});

// ─── What a page function throws ─────────────────────────────
// Chromium reports it as a result of null, without a word about the exception.

const swSrc = readFileSync(new URL("../extension/background/service-worker.js", import.meta.url), "utf8");
const pageFunction = (name) => new RegExp(`^function ${name}\\([\\s\\S]*?^}`, "m").exec(swSrc)[0];

function fakeElement(more) {
  const el = {
    seen: [],
    textContent: "old",
    focus() {},
    append(text) { el.textContent += text; },
    dispatchEvent(e) { el.seen.push(e.type); },
    ...more,
  };
  return el;
}
// The real page function of iframe_interact on a document with one element.
function inFrame(el, action, { value = null, clearFirst = false, selector = "x" } = {}) {
  class Input { set value(v) { if (!(this instanceof Input)) throw new TypeError("Illegal invocation"); this.now = v; } get value() { return this.now ?? ""; } }
  const document = {
    querySelectorAll(sel) {
      if (sel === "[[") throw new SyntaxError("'[[' is not a valid selector.");
      return [el];
    },
  };
  const window = { HTMLInputElement: Input, HTMLTextAreaElement: Input };
  const sandbox = vm.createContext({ document, window, Event: class { constructor(type) { this.type = type; } } });
  vm.runInContext(pageFunction("_runIframeInteractInPage"), sandbox);
  return sandbox._runIframeInteractInPage(action, selector, null, value, [{ selector, value: "1" }], clearFirst, null, null, []);
}

test("iframe_interact types into editable content: added at the end, or in place of what is there", () => {
  for (const [clearFirst, text] of [[false, "old new"], [true, " new"]]) {
    const body = fakeElement({ tagName: "BODY", isContentEditable: true });
    assert.deepEqual(plain(inFrame(body, "type", { value: " new", clearFirst })), { success: true, value: text });
    assert.equal(body.textContent, text);
    assert.deepEqual(body.seen, ["input"]);
  }
});

test("iframe_interact type: an element that takes no text is an error", () => {
  assert.match(inFrame(fakeElement({ tagName: "DIV", isContentEditable: false }), "type", { value: "a" }).error, /Cannot type into <div>/);
  assert.match(inFrame(fakeElement({ tagName: "BUTTON", isContentEditable: false, value: "" }), "type", { value: "a" }).error, /Cannot type into <button>/);
  assert.equal(inFrame(fakeElement({ tagName: "MY-FIELD", isContentEditable: false, value: "a" }), "type", { value: "b" }).value, "ab");
  assert.match(inFrame(fakeElement({ tagName: "SELECT", isContentEditable: false, value: "r" }), "type", { value: "a" }).error, /select_option/);
});

// The page function of shadow_interact, on a shadow root with one element.
function inShadow(el, action) {
  const source = /^async function toolShadowInteract[\s\S]*?^}/m.exec(swSrc)[0];
  const start = source.indexOf("(parts, action,");
  const root = { querySelectorAll: () => [el] };
  const document = { querySelectorAll: () => [{ shadowRoot: root }] };
  const run = vm.runInNewContext(`(${source.slice(start, source.indexOf("\n    },", start) + 6)})`, { document, window: {}, Event: class { constructor(type) { this.type = type; } } });
  return run(["#host", "x"], action, null, false, [{ selector: "x", value: "1" }]);
}

test("fill_form in a frame or a shadow root fills editable content, and what takes no text is an error", () => {
  for (const fill of [(el) => inFrame(el, "fill_form"), (el) => inShadow(el, "fill_form")]) {
    const rich = fakeElement({ tagName: "DIV", isContentEditable: true });
    assert.deepEqual(plain(fill(rich)), { success: true, results: [{ selector: "x", success: true }] });
    assert.deepEqual([rich.textContent, rich.value, rich.seen], ["1", undefined, ["input"]]);
    const box = fakeElement({ tagName: "DIV", isContentEditable: false });
    assert.match(fill(box).results[0].error, /^Cannot type into <div>/);
    assert.deepEqual([box.textContent, box.value, box.seen], ["old", undefined, []]);
    const own = fakeElement({ tagName: "MY-FIELD", isContentEditable: false, value: "a" });
    fill(own);
    assert.deepEqual([own.value, own.seen], ["1", ["input", "change"]]);
    const list = (values) => fakeElement({ tagName: "SELECT", value: "r", options: values.map((value) => ({ value, textContent: `no. ${value}` })) });
    const [known, unknown] = [list(["r", "1"]), list(["r"])];
    fill(known);
    assert.deepEqual([known.value, known.seen], ["1", ["change"]]);
    assert.match(fill(unknown).results[0].error, /no option "1"/i);
    assert.deepEqual([unknown.value, unknown.seen], ["r", []]);
  }
});

test("iframe_interact: an exception in the page is an error, for every action", () => {
  for (const action of ["click", "type", "query", "extract_text", "fill_form", "select_option", "hover", "scroll", "check_element_state"]) {
    assert.equal(inFrame(fakeElement({ tagName: "INPUT" }), action, { value: "a", selector: "[[" }).error, "iframe interaction failed: '[[' is not a valid selector.", action);
  }
});

test("a tool whose page function gave nothing back is an error, however it is called", async () => {
  const sw = await ready({});
  const plainScript = sw.chrome.scripting.executeScript;
  sw.chrome.scripting.executeScript = async (call) => (/^$|_runIframeInteractInPage/.test(call.func.name) ? [{ frameId: 0, documentId: "d", result: null }] : plainScript(call));
  for (const [tool, params] of [
    ["right_click", { selector: "[[" }],
    ["query_elements", { selector: "[[" }],
    ["set_attribute", { selector: "[[", attribute: "a", value: "b" }],
    ["shadow_interact", { ...SHADOW, action: "click" }],
    ["iframe_interact", { ...FRAME, action: "click" }],
  ]) {
    assert.match(String((await sw.tool(tool, params)).result?.error), /page gave no answer/, tool);
  }
  const { result } = await sw.tool("batch_actions", { actions: [{ tool: "check_element_state", params: { selector: "[[" } }] });
  assert.match(JSON.stringify(result), /page gave no answer/);
  const fromPanel = await new Promise((resolve) => sw.chrome.runtime.onMessage.fire({ type: "CHAT_TOOL_CALL", tool: "right_click", params: { selector: "[[" }, requestId: 1 }, panelSender(sw.chrome), resolve));
  assert.match(String(fromPanel?.error), /page gave no answer/);
});

// The page's half of a wait tool, on a document that knows only "[[" to be wrong.
function pageWait(tool) {
  const source = new RegExp(`^async function ${tool}[\\s\\S]*?^}`, "m").exec(swSrc)[0];
  const start = source.indexOf("sliceMs) => {");
  const text = source.slice(source.lastIndexOf("(", start), source.indexOf("\n    },", start) + 6);
  const document = {
    querySelector(selector) { if (selector === "[[") throw new SyntaxError("'[[' is not a valid selector."); return { checkVisibility: () => true }; },
    get body() { return { innerText: "some text" }; },
  };
  return vm.runInNewContext(`(${text})`, { document });
}

test("the page says itself what went wrong in a wait", () => {
  assert.deepEqual(plain(pageWait("toolWaitForElement")("[[", "visible", 1000)), { threw: "'[[' is not a valid selector." });
  assert.equal(pageWait("toolWaitForElement")("#a", "visible", 1000), true);
  assert.equal(pageWait("toolWaitForText")("some", false, 1000), true);
});

test("a broken selector ends the wait at the first answer, however long that takes", async () => {
  for (const delay of [0, 400]) {
    let calls = 0;
    const sw = await ready({});
    sw.chrome.scripting.executeScript = async () => (calls++, await new Promise((r) => setTimeout(r, delay)), [{ result: { threw: "'[[' is not a valid selector." } }]);
    const { result } = await sw.tool("wait_for_element", { selector: "[[", timeout: 5000 });
    assert.equal(result.error, "'[[' is not a valid selector.");
    assert.equal(calls, 1);
  }
});

test("navigations never end a wait, however many and however fast", async () => {
  // Chromium answers null when one cuts a wait short, Firefox rejects.
  for (const cut of [() => [{ result: null }], () => { throw new Error("The frame was removed."); }]) {
    let calls = 0;
    const sw = await ready({});
    sw.chrome.scripting.executeScript = async () => (++calls < 8 ? cut() : [{ result: true }]);
    const { result } = await sw.tool("wait_for_element", { selector: "#a", timeout: 5000 });
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(calls, 8);
  }
});
