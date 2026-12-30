// Chromium refuses an injection with an undefined argument, so a tool whose optional
// parameters were left out must not pass them on. The harness refuses them too.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { plain, ready } from "./helpers/sw-harness.mjs";

const lastArgs = (sw) => plain(sw.calls.findLast((c) => c.name === "").args);

test("canvas_interact needs only its action", async () => {
  for (const action of ["get_size", "get_image_data", "read_pixel", "click", "draw_path"]) {
    const sw = await ready({});
    assert.deepEqual(plain((await sw.tool("canvas_interact", { action })).result), { ok: true }, action);
    assert.deepEqual(lastArgs(sw), [action, "canvas", null, null, null, null, null, null, null]);
  }
});

test("canvas_interact in the page: a point or a path left out is named", async () => {
  const swSrc = readFileSync(new URL("../extension/background/service-worker.js", import.meta.url), "utf8");
  const tool = /^async function toolCanvasInteract[\s\S]*?^}/m.exec(swSrc)[0];
  const sandbox = vm.createContext({ document: { querySelector: () => ({ tagName: "CANVAS", width: 10, height: 10, getContext: () => ({ getImageData: () => ({ data: [1, 2, 3, 4] }) }) }) } });
  const page = vm.runInContext(`(${tool.slice(tool.indexOf("(action, canvasSel"), tool.lastIndexOf("    [action"))}`.trim().replace(/,$/, ")"), sandbox);
  const call = (action, x = null, y = null) => page(action, "canvas", x, y, null, null, null, null, null);
  assert.match(call("read_pixel").error, /x and y required/);
  assert.match(call("click", 1).error, /x and y required/);
  assert.match(call("draw_path").error, /pathCommands/);
  assert.equal(call("read_pixel", 0, 0).hex, "#010203");
});

test("set_storage: clear alone, and a key without a value", async () => {
  const sw = await ready({});
  assert.deepEqual(plain((await sw.tool("set_storage", { clear: true })).result), { ok: true });
  assert.deepEqual(lastArgs(sw), ["local", null, null, true]);
  await sw.tool("set_storage", { key: "a", value: null });
  assert.deepEqual(lastArgs(sw), ["local", "a", null, false]);
  sw.calls.length = 0;
  assert.match((await sw.tool("set_storage", { key: "a" })).result.error, /value.*null/);
  assert.match((await sw.tool("set_storage", {})).result.error, /key\/value or set clear/);
  assert.equal(sw.calls.filter((c) => c.name === "").length, 0, "nothing may be removed by mistake");
});

test("set_attribute without a value removes it", async () => {
  const sw = await ready({});
  assert.deepEqual(plain((await sw.tool("set_attribute", { selector: "#a", attribute: "hidden" })).result), { ok: true });
  assert.deepEqual(lastArgs(sw), ["#a", "hidden", null]);
});
