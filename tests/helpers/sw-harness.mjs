// Loads the real service worker in a vm sandbox with a stub `chrome` and a
// scripted page, so tool handlers can be driven end to end without a browser.
//
// The page is scripted by FUNCTION NAME: chrome.scripting.executeScript gets
// the serialized page function, and `page.scripts[func.name]` answers for it.
// That is why every page function in the service worker is a named top-level
// function. Unscripted functions answer { ok: true }.
//
//   const sw = await ready({ scripts: { _pageDragResolve: (args) => ({...}) } });
//   const { result } = await sw.tool("drag_and_drop", { ... });
//   sw.cdp      -> every chrome.debugger.sendCommand
//   sw.calls    -> every executeScript { name, args, target, world }
//   sw.css      -> insertCSS / removeCSS calls
//   sw.images   -> every image cropped or shrunk in the worker { crop, width, height, quality }
//
// { gecko: true } loads the Firefox build's background scripts in the order its
// manifest lists them, with the chrome.* APIs Firefox does not have removed.
//
// Link tests pass { noSocket, WebSocket, globals, setup(chrome) } to let the
// worker open its own sockets, with their own timers and chrome.* stubs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import vm from "node:vm";
import { toFirefoxManifest } from "../../scripts/firefox-manifest.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const bgDir = resolve(here, "../../extension/background");
const extensionDir = resolve(bgDir, "..");
const swSrc = readFileSync(resolve(bgDir, "service-worker.js"), "utf8");

export function autoStub() {
  const fn = function () {
    const cb = arguments[arguments.length - 1];
    if (typeof cb === "function") setTimeout(() => cb(undefined), 0);
    return Promise.resolve(undefined);
  };
  return new Proxy(fn, {
    get(target, prop) {
      if (prop === "then") return undefined;
      if (prop === "addListener" || prop === "removeListener") return () => {};
      if (prop === "hasListener") return () => false;
      if (!(prop in target)) target[prop] = autoStub();
      return target[prop];
    },
  });
}

export function event() {
  const listeners = [];
  return {
    listeners,
    addListener: (fn) => listeners.push(fn),
    removeListener: (fn) => {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    hasListener: (fn) => listeners.includes(fn),
    fire: (...args) => listeners.slice().forEach((fn) => fn(...args)),
  };
}

export class FakeWebSocket extends EventTarget {
  static OPEN = 1;
  static CONNECTING = 0;
  constructor() {
    super();
    this.readyState = 1;
    this.sent = [];
    this.bufferedAmount = 0;
    this.waiting = new Map(); // id of a TOOL_CALL → fn(its TOOL_RESULT)
  }
  send(data) {
    const message = JSON.parse(data);
    this.sent.push(message);
    if (message.type === "TOOL_RESULT") this.waiting.get(message.id)?.(message);
  }
  close() {}
}

// The smallest JPEG that says its size (a start-of-frame header), and back.
export function jpeg(width, height) {
  return Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, height >> 8, height & 255, width >> 8, width & 255, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xd9]).toString("base64");
}
export function jpegSize(base64) {
  const b = Buffer.from(base64, "base64");
  return { width: b.readUInt16BE(9), height: b.readUInt16BE(7) };
}

// Enough of the worker's image API to crop and shrink: the result is a JPEG
// of the canvas's size.
function imageApi(images) {
  return {
    createImageBitmap: async (_blob, ...rest) => {
      const opts = rest.at(-1);
      return { crop: rest.length > 1 ? rest.slice(0, 4) : null, width: opts?.resizeWidth, height: opts?.resizeHeight, close() {} };
    },
    OffscreenCanvas: class {
      constructor(width, height) {
        Object.assign(this, { width, height });
      }
      getContext() {
        return { drawImage: (bitmap) => (this.crop = bitmap.crop), getImageData: () => ({ data: new Uint8ClampedArray(this.width * this.height * 4) }) };
      }
      async convertToBlob({ type, quality }) {
        images.push({ crop: this.crop, width: this.width, height: this.height, quality });
        return new Blob([Buffer.from(jpeg(this.width, this.height), "base64")], { type });
      }
    },
  };
}

// The side panel, as chrome.runtime.onMessage reports it: the sender that may use the chat
// and the settings (extension/background/senders.js).
// For a scripted socket: a server that proves itself as the real one does. Call opened() at the end
// of open(), took() first in send() (true: it was our proof, not a message to record), and let
// the native helper answer with helper(msg) ?? its usual reply.
export const provenServer = {
  opened: (socket) => socket.deliver({ type: "LINK_CHALLENGE", challenge: "c".repeat(64) }),
  took(socket, message) {
    if (message.type !== "LINK_PROOF") return false;
    queueMicrotask(() => socket.deliver({ type: "LINK_OK", proof: "E" }));
    return true;
  },
  helper: (msg) => (msg?.cmd === "link-token" ? { ok: true, proof: "P", expect: "E" } : undefined),
};

export const panelSender = (chrome) => ({ id: chrome.runtime.id, url: chrome.runtime.getURL("sidepanel/index.html") });

export function loadSw(page = {}) {
  const images = [];
  const tabs = new Map([
    [1, { id: 1, windowId: 1, active: true, url: "https://crm.test/lead/7", title: "Lead", status: "complete", ...(page.tab || {}) }],
  ]);
  const calls = [];
  const css = [];
  // Everything in the order it happened: css inserts/removals, CDP commands
  // and page functions, so a test can assert "X before Y".
  const order = [];
  // storage area; `seed` is what get() finds (keyed by storage key).
  const area = (seed = {}) => ({
    get: (k, cb) => {
      const out = {};
      for (const key of Array.isArray(k) ? k : [k]) if (seed[key] !== undefined) out[key] = structuredClone(seed[key]);
      if (typeof cb === "function") setTimeout(() => cb(out), 0);
      return Promise.resolve(out);
    },
    set: (_o, cb) => {
      if (typeof cb === "function") setTimeout(cb, 0);
      return Promise.resolve();
    },
    remove: () => Promise.resolve(),
  });
  const chrome = autoStub();
  chrome.storage = { local: area(page.local), session: area(page.session), onChanged: event() };
  chrome.extension.isAllowedIncognitoAccess = async () => true;
  chrome.runtime = autoStub();
  chrome.runtime.getManifest = () => ({ version: "8.0.1", manifest_version: 3 });
  chrome.runtime.id = "test";
  chrome.runtime.getURL = (p) => `chrome-extension://${chrome.runtime.id}/${p}`;
  chrome.runtime.lastError = undefined;
  chrome.runtime.onMessage = event();
  chrome.webRequest = { onBeforeRequest: event(), onCompleted: event(), onErrorOccurred: event() };
  chrome.webNavigation.onCreatedNavigationTarget = event();
  // The auto-stubbed chrome has tabGroups; browsers without it (and Firefox)
  // take different code paths, so tests can remove it.
  if (page.noTabGroups) chrome.tabGroups = undefined;
  if (page.gecko) {
    for (const api of ["offscreen", "sidePanel", "tabCapture"]) chrome[api] = undefined;
    chrome.runtime.getPlatformInfo = async () => ({ os: "mac" });
    for (const name of ["onBeforeSendHeaders", "onSendHeaders", "onHeadersReceived", "onBeforeRedirect", "onResponseStarted"]) chrome.webRequest[name] = event();
    // page.siteAccess: false, or the origins the user has left it with
    chrome.permissions = {
      contains: async ({ origins }) => page.siteAccess === undefined || (page.siteAccess || []).some((origin) => origin === "<all_urls>" || origin === origins[0]),
      getAll: async () => ({ permissions: [], origins: page.siteAccess === undefined ? ["<all_urls>"] : page.siteAccess || [] }),
      onAdded: event(),
      onRemoved: event(),
    };
  }
  const cdp = [];
  const detached = [];
  chrome.debugger = {
    onEvent: event(),
    onDetach: event(),
    attach: async () => {
      if (page.attachError) throw new Error(page.attachError);
    },
    detach: async () => {
      detached.push(Date.now());
    },
    sendCommand: async (_target, method, params) => {
      // Another extension's debugger refuses our commands too. With `inherited`
      // the attachment is our own, from before the worker restarted.
      if (page.attachError && !page.inherited) throw new Error("Debugger is not attached to the tab with id: 1.");
      cdp.push({ method, params });
      order.push(`cdp:${method}${params?.type ? ":" + params.type : ""}`);
      if (page.cdp?.[method]) return page.cdp[method](params, chrome, cdp);
      return {};
    },
  };
  if (page.gecko) chrome.debugger = undefined;
  chrome.tabs = autoStub();
  Object.assign(chrome.tabs, {
    onUpdated: event(),
    onActivated: event(),
    onCreated: event(),
    onRemoved: event(),
    async get(id) {
      if (!tabs.has(id)) throw new Error(`No tab with id: ${id}`);
      return { ...tabs.get(id) };
    },
    async query() {
      return [...tabs.values()].map((t) => ({ ...t }));
    },
    sendMessage: async (tabId, message) => void page.tabMessage?.(tabId, message),
  });
  chrome.scripting = {
    async executeScript({ func, args, target, world, files }) {
      if (files) return [{ frameId: 0 }];
      // As Chromium does; Firefox takes it.
      const missing = page.gecko ? -1 : (args || []).findIndex((arg) => arg === undefined);
      if (missing >= 0) throw new Error(`Error at property 'args': Error at index ${missing}: Value is unserializable.`);
      calls.push({ name: func.name, args, target, world });
      order.push(`script:${func.name}`);
      const scripted = page.scripts?.[func.name];
      if (scripted) return [{ result: await scripted(args, { target, world, calls }) }];
      switch (func.name) {
        case "_pageWfObserveAct": {
          // Arm + act in one call: (kind, ...the plain entry's arguments).
          const plain = page.scripts?.[args[0] === "ref" ? "_pageWfActOnRef" : "_pageWfRunAction"];
          const res = plain ? await plain(args.slice(1), { target, world, calls }) : { ok: true };
          return [{ result: res && typeof res === "object" ? { ...res, armed: !!(res.ok || res.needsContext) } : res }];
        }
        case "_pageWfObserveArm":
          return [{ result: { ok: true } }];
        case "_pageWfObserveCollect":
          return [{ result: args[0] ? { ok: true, idleMs: 1000, mutations: 0, changes: {} } : { ok: true, idleMs: 1000, mutations: 0 } }];
        default:
          return [{ result: { ok: true } }];
      }
    },
    async insertCSS(arg) {
      css.push({ op: "insert", ...arg });
      order.push("css:insert");
    },
    async removeCSS(arg) {
      css.push({ op: "remove", ...arg });
      order.push("css:remove");
    },
  };
  const ctx = {
    chrome,
    console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    queueMicrotask,
    AbortController,
    AbortSignal,
    URL,
    TextEncoder,
    TextDecoder,
    structuredClone,
    crypto: globalThis.crypto,
    fetch: (url) => (String(url).startsWith("data:") ? fetch(url) : Promise.reject(new Error("no network in tests"))),
    ...imageApi(images),
    navigator: { userAgent: "node", ...(page.navigator || {}) },
    WebSocket: page.WebSocket || FakeWebSocket,
    Blob,
    btoa,
    atob,
    // Overrides for the sandbox globals, e.g. a fake clock's timers and Date.
    ...(page.globals || {}),
  };
  if (page.gecko) ctx.addEventListener = () => {}; // its background is a page
  if (page.gecko) ctx.location = { origin: "moz-extension://22222222-2222-4222-8222-222222222222" };
  ctx.globalThis = ctx;
  ctx.self = ctx;
  ctx.importScripts = (...files) => {
    for (const f of files) vm.runInContext(readFileSync(resolve(bgDir, f), "utf8"), ctx, { filename: f });
  };
  // Last chance to replace chrome.* stubs before the worker's top level runs.
  if (typeof page.setup === "function") page.setup(chrome, ctx);
  vm.createContext(ctx);
  // Every supported browser has these; Node only from 25 on.
  const Bytes = vm.runInContext("Uint8Array", ctx);
  Bytes.fromBase64 ??= (text) => new Bytes(Buffer.from(text, "base64"));
  Bytes.prototype.toBase64 ??= function () {
    return Buffer.from(this).toString("base64");
  };
  if (page.gecko) {
    delete ctx.importScripts;
    const manifest = JSON.parse(readFileSync(resolve(extensionDir, "manifest.json"), "utf8"));
    for (const f of toFirefoxManifest(manifest).background.scripts) {
      if (f !== "background/service-worker.js") vm.runInContext(readFileSync(resolve(extensionDir, f), "utf8"), ctx, { filename: f });
    }
  }
  vm.runInContext(swSrc, ctx, { filename: "service-worker.js" });
  // page.noSocket: leave the worker to open its own sockets (link tests).
  const ws = new FakeWebSocket();
  if (!page.noSocket) vm.runInContext("ws = __ws; isConnected = true;", Object.assign(ctx, { __ws: ws }));
  let seq = 0;
  // The third argument is a client id, or extra fields of the TOOL_CALL frame.
  // `fields`: more of the frame beside a client id, e.g. { session: { start: true } }.
  const tool = async (name, params, extra = "codex", fields = {}) => {
    const id = `c${++seq}`;
    const frame = typeof extra === "object" && extra ? { clientId: "codex", ...extra } : { clientId: extra };
    const t0 = Date.now();
    // Resolved as the result is sent, so calls end here in the order the worker ends them.
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no TOOL_RESULT for ${name}`)), 8000);
      ws.waiting.set(id, (r) => {
        clearTimeout(timer);
        ws.waiting.delete(id);
        // As the agent gets it: the server takes the mark off (server/incognito.js).
        const { __private: mark, ...rest } = r.result && typeof r.result === "object" && !Array.isArray(r.result) ? r.result : {};
        resolve({ result: mark === undefined ? r.result : rest, mark, ms: Date.now() - t0 });
      });
      vm.runInContext("_onWsConn_TOOL_CALL(__msg)", Object.assign(ctx, { __msg: { type: "TOOL_CALL", id, tool: name, params, ...frame, ...fields } }));
    });
  };
  const run = (code) => vm.runInContext(code, ctx);
  return { chrome, tabs, calls, cdp, css, order, detached, images, ws, tool, run, ctx };
}

// Load, pin tab 1 to the client, and clear the call logs.
export async function ready(page) {
  const sw = loadSw(page);
  await new Promise((r) => setTimeout(r, 20));
  const pinned = await sw.tool("pin_tab", { tabId: 1 });
  assert.equal(pinned.result.pinned, true, JSON.stringify(pinned.result));
  sw.calls.length = 0;
  sw.cdp.length = 0;
  sw.css.length = 0;
  sw.order.length = 0;
  sw.images.length = 0;
  return sw;
}

// vm objects come from another realm; compare as plain JSON.
export const plain = (v) => JSON.parse(JSON.stringify(v));
