// iframe_interact and shadow_interact in the real worker: what is typed, and what they
// answer when a value is missing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ready } from "./helpers/sw-harness.mjs";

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
