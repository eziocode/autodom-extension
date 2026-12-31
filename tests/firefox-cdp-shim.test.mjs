// Firefox has no chrome.debugger. firefox/cdp-shim.js answers the same commands,
// firefox/page-domain.js the ones about the page. These run both on their own and
// under the real service worker, with the page functions run in a small fake page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { event, plain, ready } from "./helpers/sw-harness.mjs";

const EXT = join(dirname(fileURLToPath(import.meta.url)), "..", "extension");
const FILES = ["background/browser-adapter.js", "firefox/adapter.js", "firefox/cdp-shim.js", "firefox/page-domain.js"];
const b64 = (text) => Buffer.from(text).toString("base64");
const PNG = "data:image/png;base64,UE5H"; // "PNG"

// A page with file inputs. input(id, { multiple, type }) adds one.
function fakePage({ dpr = 1 } = {}) {
  const inputs = new Map();
  class DataTransfer {
    files = [];
    items = { add: (file) => this.files.push(file) };
  }
  const document = {
    querySelector(selector) {
      const ref = /^\[data-autodom-ref="(.+)"\]$/.exec(selector)?.[1];
      if (ref) return [...inputs.values()].find((el) => el.ref === ref) || null;
      if (selector.startsWith("[__bmcp_uid=")) return [...inputs.values()].find((el) => `[__bmcp_uid=${JSON.stringify(el.uid)}]` === selector) || null;
      if (!selector.startsWith("#")) throw new Error(`invalid selector ${selector}`);
      return inputs.get(selector.slice(1)) || null;
    },
  };
  const page = vm.createContext({ document, DataTransfer, File, Event, innerWidth: 1000, innerHeight: 500, devicePixelRatio: dpr, scrollX: 0, scrollY: 40 });
  vm.runInContext("Uint8Array", page).fromBase64 ??= (text) => new Uint8Array(Buffer.from(text, "base64"));
  return {
    documentId: "doc-1",
    input(id, props = {}) {
      const el = { tagName: "INPUT", type: "file", multiple: false, files: [], events: [], ...props };
      el.dispatchEvent = (e) => el.events.push(e.type);
      inputs.set(id, el);
      return el;
    },
    remove: (id) => inputs.delete(id),
    // As scripting.executeScript does: the source and a copy of the arguments.
    run: ({ func, args = [] }) => vm.runInContext(`(${func})`, page)(...structuredClone(args)),
  };
}

const PAGE_FUNCTIONS = ["_pageGeometry", "_pageFileInput"];

// chrome.* for a Firefox with tab 1 in front and the given page in it.
function addFirefoxApis(chrome, page, { zoom = 1, captureTab } = {}) {
  const captured = [];
  const moved = [];
  chrome.tabs.captureTab = async (tabId, options) => {
    captured.push(plain({ tabId, ...options }));
    return captureTab ? captureTab(options) : options.format === "png" ? PNG : `data:image/jpeg;base64,${b64("JPG")}`;
  };
  chrome.tabs.getZoom = async () => zoom;
  for (const name of ["update", "captureVisibleTab", "highlight"]) chrome.tabs[name] = async (...args) => void moved.push([name, ...args]);
  const before = chrome.scripting?.executeScript;
  chrome.scripting ??= {};
  chrome.scripting.executeScript = async (spec) => {
    if (!PAGE_FUNCTIONS.includes(spec.func.name)) return before(spec);
    const { documentIds } = spec.target;
    if (documentIds && !documentIds.includes(page.documentId)) throw new Error("Invalid documentId");
    return [{ frameId: 0, documentId: page.documentId, result: page.run(spec) }];
  };
  return { captured, moved };
}

// The image classes of the event page, drawing nothing but keeping sizes.
function imageApis({ width = 10, height = 20 } = {}) {
  const drawn = [];
  return {
    drawn,
    fetch: async () => ({ blob: async () => ({}) }),
    createImageBitmap: async () => ({ width, height, close() {} }),
    OffscreenCanvas: class {
      constructor(w, h) {
        Object.assign(this, { width: w, height: h });
      }
      getContext() {
        return { drawImage: (bitmap) => drawn.push([bitmap.width, bitmap.height]) };
      }
      async convertToBlob({ type, quality }) {
        return { type, arrayBuffer: async () => new TextEncoder().encode(`${type} ${quality}`).buffer };
      }
    },
  };
}

// Only the Firefox files.
function shim({ page = fakePage(), images = {}, ...apis } = {}) {
  const chrome = { runtime: {}, tabs: { onRemoved: event(), get: async (id) => (id === 9 ? Promise.reject(new Error("Invalid tab ID: 9")) : { id }) } };
  const seen = addFirefoxApis(chrome, page, apis);
  const ctx = vm.createContext({ chrome, navigator: {}, console: { error() {} }, setInterval, clearInterval, btoa, ...images });
  ctx.globalThis = ctx;
  vm.runInContext("Uint8Array", ctx).prototype.toBase64 ??= function () {
    return Buffer.from(this).toString("base64");
  };
  for (const file of FILES) vm.runInContext(readFileSync(join(EXT, file), "utf8"), ctx, { filename: file });
  const cdp = ctx.AutoDOMBrowser.cdp;
  return { cdp, chrome, page, ...seen, send: async (method, params) => plain(await cdp.sendCommand({ tabId: 1 }, method, params)) };
}
const attached = async (options) => {
  const s = shim(options);
  await s.cdp.attach({ tabId: 1 }, "1.3");
  return s;
};

// ─── The stand-in itself ─────────────────────────────────────

test("attach then detach fires onDetach, and so does closing the tab", async () => {
  const { cdp, chrome } = shim();
  const gone = [];
  cdp.onDetach.addListener((source, reason) => gone.push([source.tabId, reason]));
  await cdp.attach({ tabId: 1 }, "1.3");
  await cdp.detach({ tabId: 1 });
  assert.deepEqual(gone, [[1, "detached"]]);
  await cdp.attach({ tabId: 1 }, "1.3");
  await cdp.attach({ tabId: 2 }, "1.3");
  chrome.tabs.onRemoved.fire(1);
  assert.deepEqual(gone, [[1, "detached"], [1, "target_closed"]]);
  chrome.tabs.onRemoved.fire(3);
  assert.equal(gone.length, 2, "a tab that was not attached");
  await cdp.detach({ tabId: 2 });
  assert.equal(gone.length, 3, "the other tab was still attached");
});

test("like chrome.debugger, it refuses a second attach, a tab that is gone and a tab not attached", async () => {
  const { cdp } = shim();
  await assert.rejects(cdp.sendCommand({ tabId: 1 }, "Page.captureScreenshot"), /not attached to the tab with id: 1/);
  await assert.rejects(cdp.detach({ tabId: 1 }), /not attached/);
  await assert.rejects(cdp.attach({ tabId: 9 }), /Invalid tab ID/);
  await cdp.attach({ tabId: 1 });
  await assert.rejects(cdp.attach({ tabId: 1 }), /Already attached/); // the words ensureDebugger looks for
});

test("registered commands get the tab and the options; events reach listeners of attached tabs only", async () => {
  const { cdp, send } = await attached();
  cdp.registerDomain("Demo", { twice: async (tabId, { n }) => ({ tabId, n: n * 2 }), nothing: async () => {} });
  cdp.registerDomain("Demo", { later: () => ({ ok: true }) });
  assert.deepEqual(await send("Demo.twice", { n: 4 }), { tabId: 1, n: 8 });
  assert.deepEqual(await send("Demo.nothing"), {});
  assert.deepEqual(await send("Demo.later"), { ok: true });
  assert.equal(cdp.whyNot("Demo.later"), null);

  const seen = [];
  cdp.onEvent.addListener(() => {
    throw new Error("one bad listener");
  });
  const listener = (source, method, params) => seen.push(plain([source, method, params]));
  cdp.onEvent.addListener(listener);
  cdp.emit(1, "Demo.happened", { a: 1 });
  cdp.emit(2, "Demo.happened", { a: 2 });
  assert.deepEqual(seen, [[{ tabId: 1 }, "Demo.happened", { a: 1 }]]);
  cdp.onEvent.removeListener(listener);
  cdp.emit(1, "Demo.happened");
  assert.equal(seen.length, 1);
});

test("a command it does not know is refused with the reason", async () => {
  const { cdp, send } = await attached();
  const reasons = {
    "Input.dispatchMouseEvent": /trusted input/,
    "Accessibility.getFullAXTree": /accessibility tree/,
    "Page.printToPDF": /save dialog/,
    "Tracing.start": /tracing API/,
    "Emulation.setTimezoneOverride": /only one tab/,
    "Emulation.setEmulatedMedia": /only one tab/,
    "Page.enable": /DevTools protocol/,
    "Network.enable": /DevTools protocol/,
  };
  for (const [method, reason] of Object.entries(reasons)) {
    const error = await send(method).then(() => assert.fail(method), (err) => err.message);
    assert.ok(error.startsWith(`${method} is not possible in Firefox: `), error);
    assert.match(error, reason);
    assert.ok(error.endsWith(cdp.whyNot(method)));
  }
});

// ─── Pictures ────────────────────────────────────────────────

test("a clip is captured as that rectangle, without touching any tab", async () => {
  const { send, captured, moved } = await attached();
  const clip = { x: 0, y: 0, width: 1200, height: 4000, scale: 1 };
  const shot = await send("Page.captureScreenshot", { format: "jpeg", quality: 70, fromSurface: true, captureBeyondViewport: true, clip });
  assert.deepEqual(captured, [{ tabId: 1, format: "jpeg", quality: 70, rect: { x: 0, y: 0, width: 1200, height: 4000 }, scale: 1 }]);
  assert.deepEqual(shot, { data: b64("JPG") });
  assert.deepEqual(moved, []);
});

test("without a clip it is the part in view, as the screen shows it", async () => {
  const { send, captured } = await attached();
  assert.deepEqual(await send("Page.captureScreenshot", { format: "png", fromSurface: true, captureBeyondViewport: false }), { data: "UE5H" });
  assert.deepEqual(captured, [{ tabId: 1, format: "png" }]);
});

// Firefox multiplies captureTab's scale by the page zoom; devicePixelRatio contains it too.
test("scale counts device pixels, also on a zoomed page", async () => {
  const clip = { x: 1, y: 2, width: 100, height: 50, scale: 0.5 };
  for (const [dpr, zoom, scale] of [[2, 1, 1], [2, 2, 0.5], [3, 1.5, 1]]) {
    const { send, captured } = await attached({ page: fakePage({ dpr }), zoom });
    await send("Page.captureScreenshot", { format: "png", clip });
    assert.equal(captured[0].scale, scale, `dpr ${dpr}, zoom ${zoom}`);
  }
});

test("a full-page screenshot of a zoomed page covers the page, one image pixel per CSS px", async () => {
  const viewport = { changed: 0, doc: { width: 1000, height: 4000 }, clip: null, viewport: { width: 1000, height: 500, dpr: 3, scrollX: 0, scrollY: 40 } };
  const { sw, captured } = await firefox({ active: false, page: fakePage({ dpr: 3 }), zoom: 1.5 });
  const { executeScript } = sw.chrome.scripting;
  sw.chrome.scripting.executeScript = async (spec) => (PAGE_FUNCTIONS.includes(spec.func.name) ? executeScript(spec) : [{ result: viewport }]);
  const { result } = await sw.tool("take_screenshot", { fullPage: true });
  assert.equal(result.error, undefined);
  const [{ rect, scale }] = captured;
  assert.deepEqual(rect, { x: 0, y: 0, width: 1000, height: 4000 });
  assert.ok(Math.abs(scale * 1.5 - 1) < 0.001, `the page zoom is multiplied in by Firefox (${scale})`);
});

test("webp is made from a png, and refused when it is over the format's limit", async () => {
  const images = imageApis();
  const { send, captured } = await attached({ images });
  const { data } = await send("Page.captureScreenshot", { format: "webp", quality: 60 });
  assert.equal(Buffer.from(data, "base64").toString(), "image/webp 0.6");
  assert.deepEqual(captured, [{ tabId: 1, format: "png" }]);
  assert.deepEqual(images.drawn, [[10, 20]]);
  const tall = await attached({ images: imageApis({ height: 16384 }) });
  await assert.rejects(tall.send("Page.captureScreenshot", { format: "webp" }), /at most 16383 px.*10×16384.*png or jpeg/);
});

test("a picture Firefox cannot make whole is an error that says how large it was", async () => {
  const captureTab = async () => {
    throw new Error("An unexpected error occurred");
  };
  const { send } = await attached({ captureTab, page: fakePage({ dpr: 2 }) });
  const clip = { x: 0, y: 0, width: 1000, height: 40000, scale: 1 };
  await assert.rejects(send("Page.captureScreenshot", { format: "png", clip }), /could not make a picture of 2000×80000 px: An unexpected/);
  // No area: only the part in view would come back, and look like the whole page.
  await assert.rejects(send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true }), /cannot be captured whole/);
});

test("an option it does not have is refused by name", async () => {
  const { send, captured } = await attached();
  await assert.rejects(send("Page.captureScreenshot", { fromSurface: false }), /^Error: Page\.captureScreenshot fromSurface:false is not possible in Firefox: \S/);
  await assert.rejects(send("Page.captureScreenshot", { newOption: 1 }), /Page\.captureScreenshot newOption is not possible in Firefox: \S/);
  await assert.rejects(send("Page.captureScreenshot", { format: "gif" }), /unknown format "gif"/);
  assert.equal(captured.length, 0);
  await send("Page.captureScreenshot", { optimizeForSpeed: true });
});

test("no other code is run in the page", async () => {
  const { send } = await attached();
  await assert.rejects(send("Runtime.evaluate", { expression: "document.cookie" }), /^Error: Runtime\.evaluate is not possible in Firefox: \S/);
  await assert.rejects(send("Runtime.evaluate", { expression: `document.querySelector('[data-autodom-ref="e1"]').click()` }), /Runtime\.evaluate/);
  await assert.rejects(send("Runtime.callFunctionOn", { objectId: `{"ref":"e1"}`, functionDeclaration: "function () { this.click(); }" }), /Runtime\.callFunctionOn is not possible/);
});

// ─── Under the real worker ───────────────────────────────────

// The bridge's side of an upload: answer(request) is its reply, or null for none yet.
async function firefox({ page = fakePage(), active = true, globals, local, ...apis } = {}) {
  let seen;
  const sw = await ready({
    gecko: true,
    tab: { active },
    globals,
    local,
    setup: (chrome) => (seen = addFirefoxApis(chrome, page, apis)),
  });
  const { ws } = sw;
  const asked = [];
  const bridge = { answer: () => null };
  const deliver = (message) => {
    sw.ctx.__contents = { type: "UPLOAD_CONTENTS", ...message };
    sw.run("_onWsConn_UPLOAD_CONTENTS(__contents)");
  };
  const { send } = ws;
  ws.send = (data) => {
    send.call(ws, data);
    const message = JSON.parse(data);
    if (message.type !== "GET_UPLOAD_CONTENTS") return;
    asked.push(message);
    const reply = bridge.answer(message);
    if (reply) setTimeout(deliver, 0, { id: message.id, ...reply });
  };
  // Each upload asks the user first: approved, unless the test says otherwise.
  const upload = async (params, fileData, { confirmed = true } = {}) => {
    if (fileData) bridge.answer = () => ({ fileData });
    return (await sw.tool("upload_file", params, { confirmed, approvedFor: { site: "crm.test", tabId: 1 } })).result;
  };
  return { sw, page, upload, asked, bridge, deliver, ...seen };
}
const file = (name, text, type = "text/plain") => ({ name, type, base64: b64(text) });

test("upload_file: two files into a multiple input, one change event", async () => {
  const { page, upload } = await firefox();
  const many = page.input("many", { multiple: true, ref: "e4" });
  const result = await upload({ ref: "@e4", files: ["/x/a.txt", "/x/b.csv"] }, [file("a.txt", "hello ✓"), file("b.csv", "1,2", "text/csv")]);
  assert.deepEqual(result, { success: true, files: 2, target: "@e4", ...(result.step && { step: result.step }) });
  assert.deepEqual(many.files.map((f) => [f.name, f.type, f.size]), [["a.txt", "text/plain", 9], ["b.csv", "text/csv", 3]]);
  assert.equal(await many.files[0].text(), "hello ✓");
  assert.deepEqual(many.events, ["input", "change"]);
});

test("upload_file: the input is found by selector and by uid, quotes included", async () => {
  const { page, upload } = await firefox();
  const one = page.input("one");
  const odd = page.input("odd", { uid: `a"b\\c` });
  assert.equal((await upload({ selector: "#one", filePath: "/x/a.txt" }, [file("a.txt", "1")])).success, true);
  assert.equal((await upload({ uid: `a"b\\c`, filePath: "/x/a.txt" }, [file("a.txt", "22")])).success, true);
  assert.deepEqual([one.files[0].size, odd.files[0].size], [1, 2]);
});

test("upload_file refuses what it refuses in Chromium, with the same words", async () => {
  const { page, upload } = await firefox();
  const one = page.input("one");
  page.input("name", { type: "text" });
  const two = [file("a", "1"), file("b", "2")];
  assert.equal((await upload({ selector: "#one", files: ["/a", "/b"] }, two)).error, "Upload failed: This input takes one file; it has no multiple attribute");
  assert.equal((await upload({ selector: "#name", filePath: "/a" }, [two[0]])).error, `Upload failed: #name is not an <input type="file">`);
  assert.equal((await upload({ selector: "#gone", filePath: "/a" }, [two[0]])).error, "Upload failed: File input not found: #gone");
  assert.equal((await upload({ selector: "#one" })).error, "Pass files (absolute paths) or filePath");
  assert.deepEqual([one.files.length, one.events.length], [0, 0]);
});

const RULE = "autodom.approvalRules";
const uploadRule = (policy) => ({ [RULE]: [{ match: "crm.test", tier: "destructive", policy }] });

test("upload_file asks for the contents by the call's own ID, and names no path", async () => {
  const { page, upload, asked } = await firefox();
  page.input("one");
  assert.equal((await upload({ selector: "#one", filePath: "/x/a.txt" }, [file("a.txt", "1")])).success, true);
  assert.equal(asked.length, 1);
  assert.deepEqual(Object.keys(asked[0]), ["type", "id"]);
  assert.match(asked[0].id, /^c\d+$/);
});

test("nothing is asked for a call that a rule refuses or holds, or that has no usable input", async () => {
  const denied = await firefox({ local: uploadRule("deny") });
  denied.page.input("one");
  const refusal = await denied.upload({ selector: "#one", filePath: "/nowhere" });
  assert.match(refusal.error, /approval rule/);
  assert.equal(refusal.blocked, true);
  const held = await firefox({ local: uploadRule("ask") });
  held.page.input("one");
  assert.equal((await held.upload({ selector: "#one", filePath: "/nowhere" }, null, { confirmed: false })).approvalRequired, true);
  const plainPage = await firefox();
  assert.match((await plainPage.upload({ selector: "#gone", filePath: "/nowhere" })).error, /not found/);
  assert.deepEqual([denied.asked, held.asked, plainPage.asked], [[], [], []]);
});

test("the bridge's reason is the tool's error", async () => {
  const { page, upload, bridge } = await firefox();
  const one = page.input("one");
  bridge.answer = () => ({ error: "there is no file at /x" });
  assert.equal((await upload({ selector: "#one", filePath: "/x" })).error, "Upload failed: there is no file at /x");
  assert.equal(one.events.length, 0);
});

test("a later call waits on the tab until the upload has its contents, as in Chromium", async () => {
  for (const lanes of [true, false]) {
    const { sw, page, asked, deliver, bridge } = await firefox({ local: { "autodom.features": { toolLanes: lanes } } });
    const one = page.input("one");
    bridge.answer = () => null;
    const done = [];
    const { executeScript } = sw.chrome.scripting;
    let filesAtClick = null;
    sw.chrome.scripting.executeScript = async (call) => {
      if (JSON.stringify(call.args ?? []).includes("#go")) filesAtClick ??= one.files.length;
      return executeScript(call);
    };
    const upload = sw.tool("upload_file", { selector: "#one", filePath: "/x/a.txt" }, { confirmed: true, approvedFor: { site: "crm.test", tabId: 1 } }).then((r) => done.push("upload") && r.result);
    // Both calls can end within one turn of the loop: the contents come from a timer here,
    // not from the test's own waiting, so that they do.
    let turn = () => {};
    const beat = setInterval(() => turn(), 5);
    const click = sw.tool("click", { selector: "#go", observe: false }).then(() => done.push("click"));
    for (let i = 0; i < 100 && !asked.length; i++) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 60));
    const clicked = () => sw.calls.some((c) => JSON.stringify(c.args ?? []).includes("#go"));
    assert.equal(clicked(), false, `lanes ${lanes}: the click ran while the upload was waiting`);
    turn = () => {
      clearInterval(beat);
      deliver({ id: asked[0].id, fileData: [file("a.txt", "1")] });
    };
    assert.equal((await upload).success, true);
    assert.equal(one.files.length, 1);
    await click;
    assert.equal(filesAtClick, 1, `lanes ${lanes}: the click found the file in the form`);
    assert.deepEqual(done, ["upload", "click"]);
  }
});

test("waiting for the contents ends with a reason: too late, cancelled, or the link gone", async () => {
  const late = { setTimeout: (fn, ms, ...args) => setTimeout(fn, ms === 15000 ? 30 : ms, ...args) };
  const slow = await firefox({ globals: late });
  slow.page.input("one");
  const { error } = await slow.upload({ selector: "#one", filePath: "/x" });
  assert.match(error, /^Upload failed: the AutoDOM server did not send the file contents in time\. It may be an older version: run `/);

  for (const [end, reason] of [
    [({ sw, asked }) => sw.run(`_onWsConn_TOOL_CANCEL({ id: ${JSON.stringify(asked[0].id)}, reason: "client_cancelled" })`), /^CANCELLED$/],
    [({ sw }) => sw.ws.dispatchEvent(new Event("close")), /^Upload failed: the link to the AutoDOM server closed/],
  ]) {
    const env = await firefox();
    const one = env.page.input("one");
    const result = env.upload({ selector: "#one", filePath: "/x" });
    for (let i = 0; i < 100 && !env.asked.length; i++) await new Promise((r) => setTimeout(r, 5));
    end(env);
    assert.match((await result).error, reason);
    env.deliver({ id: env.asked[0].id, fileData: [file("x", "1")] });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(one.files.length, 0, "contents that come later are dropped");
    assert.equal(env.sw.run("_uploadRequests.size"), 0);
  }
});

test("contents land only in the page the tool checked", async () => {
  for (const [name, change] of [
    ["the input went away", ({ page }) => page.remove("one")],
    ["the input takes no files any more", ({ page }) => page.input("one", { type: "text" })],
    // Another page may have an input of the same name, and no rule was asked about it.
    ["the tab went to another page", ({ page }) => (page.documentId = "doc-2")],
  ]) {
    const env = await firefox();
    env.page.input("one");
    env.bridge.answer = () => {
      change(env);
      return { fileData: [file("a", "1")] };
    };
    const { error } = await env.upload({ selector: "#one", filePath: "/a" });
    assert.match(String(error), /^Upload failed: .*(went away|documentId)/, name);
    assert.equal(env.page.run({ func: "() => document.querySelector('#one')?.files.length ?? 0" }), 0, name);
  }
});

test("upload_file from inside the extension has no bridge call to ask with, and says so", async () => {
  const { sw, page } = await firefox();
  page.input("one");
  const result = plain(await sw.run(`toolUploadFile({ selector: "#one", filePath: "/a" }, _makeCallContext({ origin: "agent", tabId: 1 }))`));
  assert.match(result.error, /^upload_file is not possible in Firefox: \S/);
});

test("a slow picture in Firefox is reported without protocol words", async () => {
  const quick = { setTimeout: (fn, ms, ...args) => setTimeout(fn, ms === 4000 ? 20 : ms, ...args) };
  const { sw } = await firefox({ globals: quick, active: false, captureTab: () => new Promise(() => {}) });
  await assert.rejects(sw.run(`_captureBackgroundTab({ id: 1, windowId: 1 }, {}, null)`), { message: "the browser did not finish the picture in 4 s" });
});

test("the contents of an upload reach no log, recording, side panel or step", async () => {
  const logged = [];
  const log = (...args) => logged.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  const { page, upload, sw } = await firefox({ globals: { console: { log, warn: log, error: log, info: log, debug: log } } });
  const told = [];
  sw.chrome.runtime.sendMessage = async (m) => void told.push(m);
  sw.chrome.tabs.sendMessage = async (...m) => void told.push(m);
  page.input("one");
  await sw.tool("start_recording", {});
  sw.run(`_applyFeatureFlags({ stepCapture: "all" })`);
  const secret = file("a.txt", "the secret contents");
  assert.equal((await upload({ selector: "#one", filePath: "/x/a.txt" }, [secret])).success, true);
  assert.match((await upload({ selector: "#gone", filePath: "/x/a.txt" }, [secret])).error, /not found/);
  await new Promise((r) => setTimeout(r, 60));
  const { result: recording } = await sw.tool("get_recording", {});
  assert.match(JSON.stringify(recording), /upload_file/);
  assert.ok(sw.ws.sent.some((m) => m.type === "STEP_FRAME"));
  assert.equal(JSON.stringify([logged, told, recording, sw.ws.sent]).includes(secret.base64), false);
});

test("take_screenshot of a hidden tab never brings it forward, also when it fails", async () => {
  const viewport = { changed: 0, doc: { width: 1000, height: 4000 }, clip: null, viewport: { width: 1000, height: 500, dpr: 1, scrollX: 0, scrollY: 40 } };
  for (const works of [true, false]) {
    const captureTab = async () => {
      if (!works) throw new Error("no");
      return `data:image/jpeg;base64,${b64("JPG")}`;
    };
    const { sw, captured, moved } = await firefox({ active: false, captureTab });
    const { executeScript } = sw.chrome.scripting;
    sw.chrome.scripting.executeScript = async (spec) => (spec.args?.[1] === "data-autodom-screenshot-hidden" && spec.args[2] ? [{ result: viewport }] : executeScript(spec));
    // Isolation hands the client a hidden tab of its own; the worker's own rule decides that.
    sw.run("_isolatedClientId = () => 'codex'");
    for (const params of [{}, { fullPage: true }]) {
      const { result } = await sw.tool("take_screenshot", params);
      if (works) assert.equal(result.screenshot, `data:image/jpeg;base64,${b64("JPG")}`, JSON.stringify(result));
      else assert.match(result.error, /^Screenshot failed: Firefox could not make a picture of \d+×\d+ px: no/);
    }
    assert.deepEqual(captured.map((c) => c.rect), [{ x: 0, y: 40, width: 1000, height: 500 }, { x: 0, y: 0, width: 1000, height: 4000 }]);
    assert.deepEqual(moved, []);
  }
});

test("an action on Firefox gets its step picture", async () => {
  const { sw, captured } = await firefox({ page: fakePage({ dpr: 2 }), active: false });
  sw.run(`_applyFeatureFlags({ stepCapture: "all" })`);
  await sw.tool("click", { selector: "#save", observe: false });
  for (let i = 0; i < 200 && !sw.ws.sent.some((m) => m.type === "STEP_FRAME"); i++) await new Promise((r) => setTimeout(r, 5));
  const frame = sw.ws.sent.find((m) => m.type === "STEP_FRAME");
  assert.ok(frame, "no STEP_FRAME");
  assert.equal(JSON.stringify(frame).includes(b64("JPG")), true);
  // 480 of the page's 1000 px: smaller by Firefox itself, on a screen with 2 px per CSS px.
  assert.deepEqual(captured[0], { tabId: 1, format: "jpeg", quality: 40, rect: { x: 0, y: 40, width: 1000, height: 500 }, scale: 0.48 });
});

test("the tools' own page expressions are matched whole, with the options they use", async () => {
  // Taken from the tools as they send them.
  const { sw, page, upload } = await firefox();
  const { cdp } = sw.ctx.AutoDOMBrowser;
  const { sendCommand } = cdp;
  const sent = new Map();
  cdp.sendCommand = (target, method, params) => {
    const text = params?.expression ?? params?.functionDeclaration;
    if (text) sent.set(text, { method, params: plain(params) });
    return sendCommand(target, method, params);
  };
  page.input("one", { ref: "e4" });
  await upload({ ref: "@e4", filePath: "/a" }, [file("a", "1")]);
  await upload({ selector: "#one", filePath: "/a" }, [file("a", "1")]);
  await sw.run("_stepSnap(1, { width: 100, quality: 40 })");
  const texts = [...sent.keys()];
  assert.equal(texts.length, 4, texts.join("\n"));
  await cdp.attach({ tabId: 1 }).catch(() => {});
  for (const [text, { method, params }] of sent) {
    const key = params.expression ? "expression" : "functionDeclaration";
    const run = (value, more) => sendCommand({ tabId: 1 }, method, { ...params, [key]: value, ...more });
    await run(text);
    const refused = new RegExp(`^Error: ${method.replace(".", "\\.")}.* is not possible in Firefox`);
    for (let i = 0; i <= text.length; i++) {
      // Another number is another element, not another expression.
      const data = /data-autodom-ref="e\d+/.exec(text);
      if (data && i >= data.index + 18 && i <= data.index + data[0].length) continue;
      if (i < text.length) await assert.rejects(run(text.slice(0, i) + text.slice(i + 1)), refused, `without character ${i} of ${text}`);
      await assert.rejects(run(`${text.slice(0, i)}~${text.slice(i)}`), refused, `one more character at ${i} of ${text}`);
    }
    await assert.rejects(run(text, { userGesture: true }), /userGesture is not possible in Firefox: \S/);
  }
  await assert.rejects(sendCommand({ tabId: 1 }, "DOM.setFileInputFiles", { objectId: "{}", fileData: [], nodeId: 3 }), /DOM\.setFileInputFiles nodeId is not possible in Firefox: \S/);
});

test("commands of a later task: the tool still refuses, by name, before it does anything", async () => {
  const { sw } = await firefox();
  const emulate = {
    userAgent: "x", viewport: { width: 300, height: 300 }, colorScheme: "dark", network: "offline",
    cpuThrottle: 2, locale: "de-DE", timezone: "Asia/Kolkata", touch: true,
  };
  for (const [option, value] of Object.entries(emulate)) {
    const { result } = await sw.tool("emulate", { [option]: value });
    assert.match(String(result.error), new RegExp(`^emulate ${option} is not possible in Firefox: \\S`));
  }
  // It ignores the failure of each command it sends, so this used to look like a success.
  assert.match(String((await sw.tool("emulate", { reset: true })).result.error), /^emulate is not possible in Firefox: \S/);
  for (const action of ["list", "clear"]) {
    assert.match(String((await sw.tool("network_rules", { action })).result.error), /^network_rules is not possible in Firefox: \S/);
  }
  const mixed = await sw.tool("emulate", { userAgent: "x", timezone: "Asia/Kolkata" });
  assert.match(mixed.result.error, /^emulate/);
  assert.equal(sw.run("_debuggerAttached.size"), 0);
  // Once a command is there, only the others are refused.
  const sent = [];
  sw.ctx.AutoDOMFirefoxCdp.registerDomain("Emulation", { setUserAgentOverride: async (_, p) => void sent.push(p.userAgent) });
  assert.deepEqual(plain((await sw.tool("emulate", { userAgent: "x" })).result.applied), ["userAgent"]);
  assert.match((await sw.tool("emulate", { userAgent: "y", timezone: "Asia/Kolkata" })).result.error, /^emulate timezone is not possible/);
  assert.deepEqual(sent, ["x"]);
  assert.equal((await sw.tool("emulate", { reset: true })).result.success, true);
});

test("console and network fall back to what the page itself knows, as before", async () => {
  const { sw } = await firefox();
  const logs = (await sw.tool("get_console_logs", {})).result;
  assert.equal(logs.source, "in-page");
  assert.match(logs.note, /not available in this browser/);
  assert.equal((await sw.tool("get_network_requests", {})).result.source, "performance-api");
  assert.equal(sw.run("_debuggerAttached.size"), 0);
});
