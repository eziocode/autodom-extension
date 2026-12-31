// Does a tab keep its real size, whatever AutoDOM does with it?
//
//   node tests/e2e/size.mjs [--only <check>] [--shard 1/3] [--headed] [--extension-dir <dir>]
//
// Prints `tool | size before | size after | result` rows; exits 1 when a tab
// did not come back to its real size. Checks: every-tool, screenshots,
// slow-clicks, slow-full-page, interrupted, windows, two-sessions,
// two-sessions-one-server, adopted-viewport, worker-stopped, cost. Without
// --only it runs all but `cost`, one by one; each can run by itself, in
// parallel with others.
//
// A size is what the page says (inner and outer size, density, visual viewport
// scale), the tab's zoom, the window's size and state, and `painted`: the
// pixel size of the visible tab. `painted` is the point of this file: a tab
// that Chrome repainted small still reports its normal size to the page.
import "../helpers/isolate.cjs"; // first: own home, temp and data folders
import { mkdirSync } from "node:fs";
import http from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import * as chrome from "./chrome.mjs";
import { copyForPort } from "./extension.mjs";
import { freePort, McpClient } from "./mcp-client.mjs";
import { removeDir, tempDir, track } from "./processes.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const { values: options } = parseArgs({
  options: {
    only: { type: "string" },
    shard: { type: "string", default: "1/1" },
    headed: { type: "boolean", default: false },
    "extension-dir": { type: "string", default: join(ROOT, "extension") },
  },
});

const DENSITY = 2;
const BAR = 56; // CSS px Chrome's debugger bar takes from every tab at 100% zoom
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── The page ────────────────────────────────────────────────
// ?slow blocks for 700 ms of every 800 ms: a page that cannot paint in time is
// what made captures overlap. The marker is where the screenshots check looks.
const MARKER = { x: 300, y: 260, size: 40 };
const page = (slow) => `<!doctype html><title>Size</title><style>body{margin:0;height:2400px;background:#fff;font:16px sans-serif}
#marker{position:absolute;left:${MARKER.x}px;top:${MARKER.y}px;width:${MARKER.size}px;height:${MARKER.size}px;background:#f00}</style>
<h1 id=heading>Size</h1><button id=go onclick="this.dataset.n=1+Number(this.dataset.n||0)">Go</button><input id=name><input id=file type=file>
<select id=colour><option value=r>Red<option value=b>Blue</select><a id=next href="/next">Next</a><div id=drag draggable=true>drag</div><div id=drop>drop</div>
<div id=marker onclick="this.dataset.n=1+Number(this.dataset.n||0)"></div><iframe id=frame srcdoc="<button id=in>In</button>"></iframe><div id=host></div>
<script>host.attachShadow({mode:"open"}).innerHTML="<button id=deep>Deep</button>";
${slow ? "setInterval(()=>{const end=performance.now()+700;while(performance.now()<end);},800);" : ""}</script>`;

async function startSite() {
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(page(req.url.includes("slow")));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: (path) => `http://127.0.0.1:${server.address().port}/${path}`, close: () => server.close() };
}

// ─── A browser, a server, a site ─────────────────────────────
// env: of the servers after the first.
async function open({ servers = 1, env = {} } = {}) {
  const dir = tempDir("autodom-size-");
  const home = join(dir, "home");
  mkdirSync(join(home, "tmp"), { recursive: true });
  const port = await freePort();
  const extensionDir = copyForPort(resolve(options["extension-dir"]), join(dir, "extension"), port);
  const site = await startSite();
  const clients = [];
  const connect = async (env) => {
    const mcp = new McpClient({ port, home, log: join(dir, "server.log"), env, onSpawn: track });
    await mcp.init();
    clients.push(mcp);
    return mcp;
  };
  await connect();
  const helper = { serverDir: join(ROOT, "server"), home, tmp: join(home, "tmp") };
  const driver = await chrome.launch({ extensionDir, helper, headed: options.headed, args: [`--force-device-scale-factor=${DENSITY}`] });
  await clients[0].waitForExtension();
  while (clients.length < servers) await (await connect(env)).waitForExtension();
  const x = (js) => driver.extension(js);

  // The visible tab as it is now. captureVisibleTab allows two pictures a second.
  const readOnce = (tabId) => x(`(async () => {
    const tab = await chrome.tabs.get(${tabId});
    const win = await chrome.windows.get(tab.windowId);
    const [{ result: p }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => ({ w: innerWidth, h: innerHeight, outer: outerWidth + "x" + outerHeight, dpr: devicePixelRatio, scale: visualViewport.scale }) });
    let shot;
    for (let i = 0; !shot && i < 8; i++) shot = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" }).catch(() => new Promise((r) => setTimeout(r, 300)));
    const image = await createImageBitmap(await (await fetch(shot)).blob());
    return { ...p, zoom: await chrome.tabs.getZoom(tab.id), window: [win.width, win.height, win.state].join(" "), painted: [image.width, image.height] };
  })()`);
  // The debugger bar slides in and out: read until two readings agree.
  const read = async (tabId) => {
    let last = await readOnce(tabId);
    for (let i = 0; i < 6; i++) {
      await sleep(250);
      const next = await readOnce(tabId);
      if (JSON.stringify(next) === JSON.stringify(last)) break;
      last = next;
    }
    return last;
  };
  return {
    mcp: clients[0], clients, driver, site, x, read,
    front: (tabId) => x(`chrome.tabs.update(${tabId}, { active: true }).then(() => 1)`),
    // A tab the user opened themselves, in front.
    async userTab(path) {
      const id = await x(`chrome.tabs.create({ url: ${JSON.stringify(site.url(path))}, active: true }).then((t) => t.id)`);
      await sleep(700);
      return id;
    },
    // A tab AutoDOM opened, brought in front as a user does to watch it work.
    async agentTab(path, mcp = clients[0]) {
      const { json } = await mcp.call("navigate", { url: site.url(path) });
      await x(`chrome.tabs.update(${json.tabId}, { active: true }).then(() => 1)`);
      await sleep(700);
      return json.tabId;
    },
    async close() {
      await driver.close().catch(() => {});
      for (const mcp of clients) await mcp.close().catch(() => {});
      site.close();
      removeDir(dir);
    },
  };
}

// ─── Rows ────────────────────────────────────────────────────
let failures = 0;
const show = (s) => (s ? `${s.w}x${s.h} @${s.dpr} painted ${s.painted.join("x")}` : "-");
// "same", "bar" (only the debugger bar came or went), or what changed.
function compare(before, after) {
  const changed = ["w", "outer", "dpr", "scale", "zoom", "window"].filter((k) => before[k] !== after[k]);
  const height = Math.abs(before.h - after.h) * after.zoom;
  const bar = Math.abs(height - BAR) <= 2;
  if (height > 2 && !bar) changed.push("h");
  const real = [after.w * after.dpr, after.h * after.dpr];
  if (after.painted.some((v, i) => Math.abs(v - real[i]) > 2 * after.dpr)) changed.push("painted");
  return changed.length ? `CHANGED: ${changed.join(", ")}` : bar ? "bar" : "same";
}
function row(tool, before, after, note = "") {
  const result = compare(before, after);
  if (result.startsWith("CHANGED")) failures++;
  console.log(`${tool} | ${show(before)} | ${show(after)} | ${result}${note && ` (${note})`}`);
}
function claim(what, ok, detail = "") {
  if (!ok) failures++;
  console.log(`${what} | - | - | ${ok ? "ok" : "FAILED"}${detail && ` (${detail})`}`);
}

// ─── Checks ──────────────────────────────────────────────────
const SEL = { selector: "#go" };
const ARGS = {
  type_text: { selector: "#name", text: "a" }, fill_form: { fields: [{ selector: "#name", value: "b" }] }, press_key: { key: "Shift", selector: "#name" },
  scroll: { direction: "down", amount: 50 }, select_option: { selector: "#colour", value: "b" }, wait_for_element: SEL, wait_for_text: { text: "Size" },
  take_screenshot: {}, handle_dialog: { action: "accept" }, confirm_action: { confirmId: 1 }, cancel_action: { confirmId: 1 },
  run_code: { code: "await autodom.click({selector:'#go'}); return await page.eval(() => innerWidth);" }, use_tool: { query: "tab" },
  drag_and_drop: { sourceSelector: "#drag", targetSelector: "#drop" }, open_new_tab: { url: "about:blank" }, upload_file: { selector: "#file", files: [fileURLToPath(import.meta.url)] },
  evaluate_script: { script: "return 1" }, recall: { id: "none" }, click_by_index: { index: 0 }, type_by_index: { index: 1, text: "c" }, query_elements: SEL,
  click_at_coordinates: { x: 20, y: 90, trusted: true }, check_element_state: SEL, get_html: SEL, execute_code: { code: "return 1" }, wait_for_navigation: { timeout: 300 },
  wait_for_network_idle: { timeout: 1500 }, iframe_interact: { iframeSelector: "#frame", action: "click", selector: "#in" }, shadow_interact: { piercingSelector: "#deep", action: "click" },
  key_down: { key: "Shift", selector: "#name" }, key_up: { key: "Shift", selector: "#name" }, script_save: { name: "s", code: "return 1" }, script_get: { id: "s" }, script_delete: { id: "s" },
  wait_for_download: { timeout: 300 }, browser_type: { selector: "#name", text: "d" }, browser_press_key: { key: "Shift" }, browser_select_option: { selector: "#colour", value: "r" },
  browser_drag: { sourceSelector: "#drag", targetSelector: "#drop" }, browser_handle_dialog: { accept: true }, browser_tabs: { action: "list" }, browser_wait_for: { text: "Size" },
  browser_evaluate: { function: "() => 1" }, browser_take_screenshot: { fullPage: true }, batch_actions: { actions: [{ tool: "click", params: SEL }] }, extract_data: { selector: "a", fields: { t: "a" } },
  media_control: { action: "pause", selector: "video" }, media_read_chunk: { verificationId: "none" }, wait_for_request: { urlPattern: "none", timeout: 300 }, wait_for_new_tab: { timeout: 300 }, wait_for_popup: { timeout: 300 },
  set_cookie: { name: "a", value: "b" }, delete_cookie: { name: "a" }, set_storage: { key: "a", value: "b" }, set_attribute: { selector: "#go", attribute: "data-a", value: "1" },
  execute_async_script: { script: "return 1" }, workflow_record_stop: { name: "w" }, workflow_run_many: { runs: [] }, run_undo: { runId: "none" }, webmcp_call_tool: { name: "none" },
  schedule_update: { id: "none" }, emulate: { colorScheme: "dark" }, network_rules: { action: "list" }, respond_to_chat: { requestId: "none", response: "x" }, switch_to_popup: { windowId: 1 }, close_popup: { windowId: 1 },
  deep_query: { selector: "#deep" }, set_geolocation: { latitude: 1, longitude: 1 }, print_to_pdf: {}, emulate_media: { colorScheme: "dark" },
};
for (const tool of ["click", "hover", "double_click", "right_click", "middle_click", "force_click", "get_bounding_box", "get_dom_details", "extract_text", "get_computed_style", "browser_click", "browser_hover"]) ARGS[tool] ??= SEL;
for (const tool of ["workflow_get", "workflow_delete", "workflow_export", "workflow_view", "schedule_delete", "workflow_run"]) ARGS[tool] ??= { id: "none" };
// Explicit sizes and the end of a session have checks of their own.
const ELSEWHERE = ["set_viewport", "browser_resize", "finish_session"];

const checks = {
  // Every tool on a tab the user already had open, with step frames on.
  async "every-tool"() {
    const s = await open();
    try {
      await s.x(`chrome.storage.local.set({ "autodom.features": { stepCapture: "all" } }).then(() => 1)`);
      const [index, of] = options.shard.split("/").map(Number);
      const names = (await s.mcp.listTools()).map((t) => t.name).filter((n) => !ELSEWHERE.includes(n));
      let tab = await s.userTab("mine");
      const real = await s.read(tab);
      for (const tool of names.filter((_, i) => i % of === index - 1)) {
        if (!(await s.x(`chrome.tabs.get(${tab}).then(() => true, () => false)`))) tab = await s.userTab("mine");
        await s.mcp.call("pin_tab", { tabId: tab });
        const args = { url: s.site.url("mine"), ...(tool.endsWith("navigate") || tool === "browser_navigate_back" ? {} : ARGS[tool]) };
        if (tool === "close_tab") args.tabId = await s.x(`chrome.tabs.create({ url: "about:blank", active: false }).then((t) => t.id)`);
        const reply = await s.mcp.call(tool, ARGS[tool] || /navigate|fetch|artifact|close_tab|har_start/.test(tool) ? args : {}, { timeout: 25000 }).catch((e) => ({ error: e.message }));
        await sleep(150);
        // The tool may have closed the tab, or put another one in front.
        if (!(await s.x(`chrome.tabs.get(${tab}).then(() => true, () => false)`))) tab = await s.userTab("mine");
        await s.front(tab);
        const error = reply.error === undefined ? "" : `returned an error: ${String(typeof reply.error === "string" ? reply.error : JSON.stringify(reply.error)).replace(/\s+/g, " ").slice(0, 70)}`;
        row(tool, real, await s.read(tab), error);
      }
    } finally {
      await s.close();
    }
  },

  // Is the picture right? The red marker must map back to where it is.
  async screenshots() {
    const s = await open();
    try {
      const centre = MARKER.size / 2;
      const find = (image) => s.x(`(async () => {
        const b = await createImageBitmap(await (await fetch("data:${image.mimeType};base64,${image.data}")).blob());
        const g = new OffscreenCanvas(b.width, b.height).getContext("2d"); g.drawImage(b, 0, 0);
        const d = g.getImageData(0, 0, b.width, b.height).data; let n = 0, sx = 0, sy = 0;
        for (let i = 0; i < d.length; i += 4) if (d[i] > 200 && d[i + 1] < 60 && d[i + 2] < 60) { const p = i / 4; n++; sx += p % b.width; sy += Math.floor(p / b.width); }
        return { w: b.width, h: b.height, x: (sx / n + 0.5), y: (sy / n + 0.5) };
      })()`);
      for (const zoom of [1, 1.5]) {
        for (const place of ["visible", "background"]) {
          const tab = await s.agentTab(`shot-${zoom}-${place}`);
          await s.x(`chrome.tabs.setZoom(${tab}, ${zoom}).then(() => 1)`);
          await s.mcp.call("click", SEL);
          await sleep(700);
          const before = await s.read(tab);
          const other = place === "background" ? await s.userTab("other") : null;
          for (const [name, args] of [["viewport", {}], ["element", { selector: "#marker" }], ["full page", { fullPage: true }], ["png", { format: "png" }]]) {
            await sleep(1100); // Chrome allows two pictures of the visible tab a second, and this file takes some
            const reply = await s.mcp.call("take_screenshot", args);
            const label = `take_screenshot ${name}, ${place}, zoom ${zoom * 100}%`;
            if (!reply.images[0]) { claim(label, false, reply.text.slice(0, 120)); continue; }
            const seen = await find(reply.images[0]);
            const wide = name === "element" ? MARKER.size + 16 : before.w;
            // image px -> page px: the element picture has 8 px of context around it
            const k = seen.w / wide;
            const at = { x: seen.x / k + (name === "element" ? MARKER.x - 8 : 0), y: seen.y / k + (name === "element" ? MARKER.y - 8 : 0) };
            const off = Math.max(Math.abs(at.x - MARKER.x - centre), Math.abs(at.y - MARKER.y - centre));
            claim(`${label}: marker`, off <= 1.5, `${seen.w}x${seen.h}, off by ${off.toFixed(2)} px`);
            // Clicking the marker's middle in the picture must hit the marker.
            for (const trusted of [false, true]) {
              const clicks = () => s.driver.page(`shot-${zoom}-${place}`).eval("Number(marker.dataset.n || 0)");
              const n = await clicks();
              await s.mcp.call("click_at_coordinates", { x: seen.x, y: seen.y, from: "screenshot", trusted, observe: false });
              claim(`click_at_coordinates from ${name}, ${trusted ? "trusted" : "synthetic"}, ${place}, zoom ${zoom * 100}%`, (await clicks()) === n + 1);
            }
          }
          if (other) await s.x(`chrome.tabs.remove(${other}).then(() => 1)`);
          await s.front(tab);
          await sleep(400);
          row(`after screenshots, ${place}, zoom ${zoom * 100}%`, before, await s.read(tab));
          await s.x(`chrome.tabs.setZoom(${tab}, 1).then(() => 1)`);
          await s.mcp.call("finish_session");
        }
      }
    } finally {
      await s.close();
    }
  },

  async "slow-clicks"() {
    await slow("8 clicks, slow page", async (mcp) => {
      for (let i = 0; i < 8; i++) await mcp.call("click", { ...SEL, observe: false });
    });
  },
  async "slow-full-page"() {
    await slow("4 clicks and 4 full-page screenshots, slow page", async (mcp) => {
      for (let i = 0; i < 4; i++) {
        await mcp.call("click", { ...SEL, observe: false });
        await mcp.call("take_screenshot", { fullPage: true });
      }
    });
  },

  async interrupted() {
    // The second is one client for good. Its tabs are released two minutes after its process has
    // ended, as a session's are: another process may take it up.
    let s = await open({ servers: 2, env: { AUTODOM_SESSIONS: "single" } });
    // A reloaded extension knows no session.
    const reload = async () => {
      await s.driver.reloadExtension();
      s.mcp.forgetSession();
    };
    const full = { fullPage: true };
    try {
      const tab = await s.agentTab("slow-interrupted");
      const before = await s.read(tab);
      const settle = async (name, note) => {
        await sleep(2500);
        row(name, before, await s.read(tab), note);
      };
      // As `was`, or what it is when the time is up; and how long that took.
      const back = async (id, was, ms) => {
        const from = Date.now();
        let now = await s.read(id);
        while (compare(was, now).startsWith("CHANGED") && Date.now() - from < ms) {
          await sleep(500);
          now = await s.read(id);
        }
        return [now, `${((Date.now() - from) / 1000).toFixed(1)} s to settle`];
      };
      const ended = (reply) => `the screenshot ${reply.error === undefined ? "had already finished" : "was cut off"}`;
      await s.mcp.call("click", { selector: "#nowhere" });
      await settle("click that fails");
      for (let i = 0; i < 3; i++) await s.mcp.call("take_screenshot", full, { timeout: 60 }).catch(() => {});
      await settle("full-page screenshot cancelled after 60 ms, 3 times");
      const cut = s.x(`new Promise((r) => setTimeout(r, 250)).then(() => chrome.debugger.detach({ tabId: ${tab} })).then(() => "detached", (e) => e.message)`);
      await sleep(200);
      const shot = await s.mcp.call("take_screenshot", full, { timeout: 6000 }).catch((e) => ({ error: e.message }));
      const detached = await cut;
      // Chrome itself undoes a capture whose debugger is gone, when the page next
      // gets a turn: allow it a while, and say how long it took.
      const [whole, after] = await back(tab, before, 15000);
      row("debugger detached during a full-page screenshot", before, whole, `${detached}; ${ended(shot)}; ${after}`);
      const reloaded = s.mcp.call("take_screenshot", full, { timeout: 6000 }).catch((e) => ({ error: e.message }));
      await sleep(60);
      await reload();
      await sleep(1000);
      const [now, took] = await back(tab, before, 15000);
      row("extension reloaded during a full-page screenshot", before, now, `${ended(await reloaded)}; ${took}`);
      // A session that dies with its size set, on the user's own tab.
      const mine = await s.userTab("mine");
      const real = await s.read(mine);
      await s.mcp.waitForExtension();
      const [, second] = s.clients;
      await second.call("pin_tab", { tabId: mine });
      await second.call("set_viewport", { width: 800, height: 600 });
      await second.close();
      const [released, wait] = await back(mine, real, 200000);
      row("server killed with set_viewport 800x600 in force", real, released, wait);
      await s.mcp.call("pin_tab", { tabId: mine });
      await s.mcp.call("set_viewport", { width: 800, height: 600 });
      await reload();
      await sleep(1500);
      row("extension reloaded with set_viewport 800x600 in force", real, await s.read(mine));
    } finally {
      await s.close();
    }
  },

  // Chrome stops the worker with a size in force; every way back must still work.
  async "worker-stopped"() {
    const s = await open();
    const born = () => s.mcp.waitForExtension().then((d) => Date.now() - d.extension.timing.swAgeMs);
    try {
      for (const isolation of [true, false]) {
        await s.x(`chrome.storage.local.set({ isolationEnabled: ${isolation} }).then(() => 1)`);
        for (const end of ["finish_session", "emulate reset"]) {
          const tab = await s.userTab("mine");
          const before = await s.read(tab);
          await s.mcp.call("pin_tab", { tabId: tab });
          await s.mcp.call("set_viewport", { width: 800, height: 600 });
          const old = await born();
          await s.driver.stopWorker();
          await sleep(500);
          await s.x(`chrome.runtime.sendMessage({ type: "GET_STATUS" }).then(() => 1, () => 1)`); // wakes it
          const restarted = (await born()) - old > 300;
          const during = await s.read(tab);
          const reply = end === "finish_session" ? await s.mcp.call("finish_session") : await s.mcp.call("pin_tab", { tabId: tab }).then(() => s.mcp.call("emulate", { reset: true }));
          await sleep(400);
          if (!restarted) claim("the worker was stopped", false);
          row(`worker stopped at 800x600, then ${end}, isolation ${isolation ? "on" : "off"}`, before, await s.read(tab), `${during.w} wide after the restart${reply.error ? `; ${String(JSON.stringify(reply.error)).slice(0, 90)}` : ""}`);
          await s.mcp.call("finish_session");
        }
      }
      // Isolation is still off: an action after the size, then the bar must go.
      const tab = await s.userTab("mine");
      await sleep(6500);
      const before = await s.read(tab);
      await s.mcp.call("pin_tab", { tabId: tab });
      await s.mcp.call("set_viewport", { width: 800, height: 600 });
      await s.mcp.call("click", SEL);
      await s.mcp.call("finish_session");
      await sleep(6500);
      const after = await s.read(tab);
      claim("isolation off: size and debugger bar are gone 7 s after the session", after.h === before.h && after.w === before.w, `${before.w}x${before.h} -> ${after.w}x${after.h}`);
    } finally {
      await s.close();
    }
  },

  async windows() {
    const s = await open();
    try {
      for (const state of ["normal", "maximized", "fullscreen"]) {
        for (const zoom of [1, 1.5]) {
          const tab = await s.userTab(`window-${state}-${zoom}`);
          await s.x(`chrome.tabs.get(${tab}).then((t) => chrome.windows.update(t.windowId, { state: "${state}" })).then(() => 1)`);
          await s.x(`chrome.tabs.setZoom(${tab}, ${zoom}).then(() => 1)`);
          await sleep(1200);
          const before = await s.read(tab);
          await s.mcp.call("pin_tab", { tabId: tab });
          for (const [tool, args] of [["click", SEL], ["take_screenshot", {}], ["take_screenshot", { fullPage: true }], ["set_viewport", { width: 800, height: 600 }]]) await s.mcp.call(tool, args);
          const sized = await s.x(`chrome.scripting.executeScript({ target: { tabId: ${tab} }, func: () => innerWidth }).then((r) => r[0].result)`);
          await s.mcp.call("finish_session");
          await sleep(500);
          row(`click, screenshots, set_viewport, finish: ${state}, zoom ${zoom * 100}%`, before, await s.read(tab), `${sized === 800 ? "" : "WRONG: "}${sized} wide while set; window ${before.window}`);
          if (sized !== 800) failures++;
          await s.x(`chrome.tabs.setZoom(${tab}, 1).then(() => 1)`);
        }
      }
      await s.x(`chrome.windows.getLastFocused().then((w) => chrome.windows.update(w.id, { state: "normal" })).then(() => 1)`);
    } finally {
      await s.close();
    }
  },

  async "two-sessions"() {
    const s = await open({ servers: 2 });
    await twoSessions(s, ...s.clients);
  },
  // Two conversations of one app, which runs one server for both.
  async "two-sessions-one-server"() {
    const s = await open();
    await twoSessions(s, conversation(s.mcp, "size a"), conversation(s.mcp, "size b"));
  },

  async "adopted-viewport"() {
    const s = await open();
    try {
      // First, in a window the debugger has not touched yet.
      const tab = await s.userTab("mine");
      const before = await s.read(tab);
      await s.mcp.call("pin_tab", { tabId: tab });
      await s.mcp.call("emulate", { colorScheme: "dark" });
      await sleep(500);
      const during = await s.read(tab);
      await s.mcp.call("finish_session");
      await sleep(7000);
      const after = await s.read(tab);
      claim("Chrome's debugger bar comes and is gone 7 s after the session", before.h - during.h === BAR && after.h === before.h, `${before.h} -> ${during.h} -> ${after.h}`);
      for (const [tool, args] of [["set_viewport", { width: 800, height: 600 }], ["browser_resize", { width: 800, height: 600 }], ["emulate", { viewport: { width: 800, height: 600 } }]]) {
        for (const end of ["finish_session", "emulate reset"]) {
          const tab = await s.userTab("mine");
          const before = await s.read(tab);
          await s.mcp.call("pin_tab", { tabId: tab });
          await s.mcp.call(tool, args);
          await s.mcp.call("click", SEL);
          await s.mcp.call("take_screenshot", { fullPage: true });
          const during = await s.read(tab);
          claim(`${tool} 800x600 works and survives a full-page screenshot`, during.w === 800 && during.h === 600 && during.dpr === DENSITY, `${during.w}x${during.h} @${during.dpr}`);
          await (end === "finish_session" ? s.mcp.call("finish_session") : s.mcp.call("emulate", { reset: true }));
          await sleep(400);
          row(`${tool} 800x600, then ${end}`, before, await s.read(tab));
          await s.mcp.call("finish_session");
        }
      }
    } finally {
      await s.close();
    }
  },

  // Median click, to compare two builds. Prints; never fails.
  async cost() {
    const s = await open();
    try {
      await s.agentTab("cost");
      const times = [];
      for (let i = 0; i < 25; i++) {
        const start = performance.now();
        await s.mcp.call("click", { ...SEL, observe: false });
        times.push(performance.now() - start);
      }
      times.splice(0, 5);
      times.sort((p, q) => p - q);
      const { json } = await s.mcp.call("autodom_diagnostics");
      const kept = (await s.mcp.call("step_trail", { action: "list", last: 100 })).text.match(/click/g)?.length || 0;
      console.log(`cost | - | - | median click ${times[10].toFixed(0)} ms, slowest ${times.at(-1).toFixed(0)} ms, waited for a frame ${json.extension.timing.costs.stepBarrier.avgMs} ms on average, ${kept} frames of 25 clicks`);
    } finally {
      await s.close();
    }
  },
};

// One of several conversations on a server: it names itself first, then passes its id.
function conversation(mcp, task) {
  let session = null;
  return {
    async call(name, args = {}, options) {
      if (!session) {
        const { text } = await mcp.call("list_tabs", { task });
        session = /^session: (ses_[0-9a-f]{16})/m.exec(text)?.[1];
        if (!session) throw new Error(`no session id in: ${text.slice(0, 200)}`);
      }
      const reply = await mcp.call(name, { ...args, session }, options);
      if (name === "finish_session") session = null;
      return reply;
    },
  };
}

async function twoSessions(s, a, b) {
  try {
    const user = await s.userTab("mine");
    const real = await s.read(user);
    const tabB = await s.agentTab("b", b);
    const realB = await s.read(tabB);
    await a.call("navigate", { url: s.site.url("a") });
    await a.call("set_viewport", { width: 800, height: 600 });
    await Promise.all([1, 2, 3].flatMap(() => [a.call("click", SEL), b.call("click", SEL), a.call("take_screenshot", { fullPage: true }), b.call("take_screenshot", {})]));
    const width = async (mcp) => Number((await mcp.call("execute_code", { code: "return innerWidth" })).text.match(/\d{3,4}/)?.[0]);
    claim("session A's own tab is 800 wide", (await width(a)) === 800, `${await width(a)}`);
    row("session B's tab while A is at 800x600", realB, await s.read(tabB));
    await s.front(user);
    row("the user's tab while A is at 800x600", real, await s.read(user));
    await a.call("finish_session");
    await s.front(tabB);
    row("session B's tab after A finished", realB, await s.read(tabB));
    // B's own size is B's, too: A sizing and ending leaves it.
    await b.call("set_viewport", { width: 500, height: 400 });
    await a.call("navigate", { url: s.site.url("a2") });
    await a.call("set_viewport", { width: 900, height: 700 });
    claim("both sizes hold side by side", (await width(a)) === 900 && (await width(b)) === 500, `${await width(a)} and ${await width(b)}`);
    await a.call("finish_session");
    claim("session B keeps its own 500 after A finished", (await width(b)) === 500, `${await width(b)}`);
    await s.front(user);
    await b.call("emulate", { reset: true });
    claim("a hidden tab is at its real size right after a reset", (await width(b)) === realB.w, `${await width(b)}`);
    await s.front(tabB);
    await sleep(400);
    row("session B's tab after its own reset", realB, await s.read(tabB));
    claim("session B still works", (await b.call("extract_text", { selector: "#heading" })).text.includes("Size"));
  } finally {
    await s.close();
  }
}

async function slow(name, act) {
  const s = await open();
  try {
    const tab = await s.agentTab("slow");
    const before = await s.read(tab);
    await act(s.mcp);
    await sleep(2000);
    row(name, before, await s.read(tab));
    await s.mcp.call("navigate", { url: s.site.url("after") });
    await sleep(500);
    row(`${name}, then navigate`, before, await s.read(tab));
  } finally {
    await s.close();
  }
}

const wanted = options.only ? options.only.split(",") : Object.keys(checks).filter((n) => n !== "cost");
for (const name of wanted) {
  if (!checks[name]) throw new Error(`no check "${name}" (${Object.keys(checks).join(", ")})`);
  console.log(`\n== ${name}`);
  try {
    await checks[name]();
  } catch (error) {
    failures++;
    console.log(`${name} | - | - | FAILED (${error.message})`);
  }
}
console.log(`\n${failures ? `${failures} FAILED` : "all passed"}`);
process.exit(failures ? 1 : 0);
