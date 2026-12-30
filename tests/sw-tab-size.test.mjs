// The tab keeps its real size: pictures through the real service worker, and
// who may touch a tab's size at all. See extension/background/tab-size.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ready, plain, jpeg } from "./helpers/sw-harness.mjs";

const EXTENSION = resolve(dirname(fileURLToPath(import.meta.url)), "../extension");
const others = readdirSync(EXTENSION, { recursive: true })
  .filter((f) => f.endsWith(".js") && !f.endsWith("tab-size.js"))
  .map((f) => [f, readFileSync(join(EXTENSION, f), "utf8")]);
const naming = (pattern) => others.filter(([, source]) => pattern.test(source)).map(([file]) => file);

test("only tab-size.js captures over CDP", () => {
  assert.deepEqual(naming(/"Page\.captureScreenshot"/), []);
});
test("only tab-size.js sets or clears device metrics", { todo: "Task 3" }, () => {
  assert.deepEqual(naming(/"Emulation\.(set|clear)DeviceMetricsOverride"/), []);
});

// A page at 150% zoom on a density-2 screen: 970x504 CSS px, 2912x1514 pixels.
const VIEW = { width: 970, height: 504, dpr: 3, scrollX: 0, scrollY: 0 };
const zoomed = (state, over = {}) =>
  ready({
    tab: { active: false },
    cdp: { "Page.captureScreenshot": () => ({ data: jpeg(2912, 1514) }) },
    // take_screenshot's page function, which hides AutoDOM's own UI and measures.
    scripts: { func: () => ({ changed: 0, doc: null, clip: null, viewport: VIEW, ...state }) },
    ...over,
  });
const captures = (sw) => sw.cdp.filter((c) => c.method === "Page.captureScreenshot").map((c) => plain(c.params));

test("a background tab's screenshot is taken plain and sized to the page's own pixels", async () => {
  const sw = await zoomed({});
  const { result } = await sw.tool("take_screenshot", {});
  assert.deepEqual([result.width, result.height, result.scale], [970, 504, 1], JSON.stringify(result.error));
  assert.deepEqual(captures(sw), [{ format: "jpeg", quality: 80, fromSurface: true }]);
});

test("an element is cut out of the plain picture, and its middle maps back to the element", async () => {
  // element {x:100,y:50,width:200,height:40} with the 8 px of context around it
  const sw = await zoomed({ clip: { x: 92, y: 42, width: 216, height: 56 } });
  const { result } = await sw.tool("take_screenshot", { selector: "#save" });
  assert.equal(result.error, undefined);
  assert.equal(captures(sw)[0].clip, undefined);
  // 92, 42, 216 and 56 CSS px times 2912/970
  assert.deepEqual(plain(sw.images), [{ crop: [276, 126, 648, 168], width: 216, height: 56, quality: 0.8 }]);
  const end = plain(sw.run(`_dragEndpoint({ sourceX: 108, sourceY: 28, from: "screenshot" }, "source", 1)`));
  assert.deepEqual(end.doc, { x: 200, y: 70 });
});

test("only a full-page screenshot is clipped, and the size is restored after it", async () => {
  const sw = await zoomed({ doc: { width: 970, height: 1940 } });
  const { result } = await sw.tool("take_screenshot", { fullPage: true });
  assert.equal(result.error, undefined);
  const [shot] = captures(sw);
  assert.equal(shot.captureBeyondViewport, true);
  assert.deepEqual([shot.clip.x, shot.clip.y, shot.clip.width, shot.clip.height], [0, 0, 970, 1940]);
  assert.ok(Math.abs(shot.clip.scale - 1 / 3) < 0.001, `one image pixel per CSS pixel (${shot.clip.scale})`);
  assert.equal(sw.cdp.at(-1).method, "Emulation.clearDeviceMetricsOverride");
});
