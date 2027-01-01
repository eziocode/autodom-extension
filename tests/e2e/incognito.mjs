// What a real browser does with an extension around private windows: the facts the
// incognito support rests on. It reports, one JSON line per point, and judges nothing, but
// for the probes `scenarios`, `works`, `marker` and `held`, which check AutoDOM itself: a line has `ok`,
// and the run exits 1. `marker` and `held` record every write while it happens. With
// --plant <name> a leak is put into the test's copy first (LEAKS): they must notice it.
//
//   node tests/e2e/incognito.mjs [--browser chrome|firefox] [--probe a,b] [--headed]
//
// Each probe has its own browser and server, as in sessions.mjs. CHROME_BIN and
// FIREFOX_BIN choose the browsers.
import "../helpers/isolate.cjs"; // first: own home, temp and data folders
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import * as chrome from "./chrome.mjs";
import { buildExtensions, copyForPort } from "./extension.mjs";
import * as firefox from "./firefox.mjs";
import { freePort, McpClient } from "./mcp-client.mjs";
import { removeDir, tempDir, track } from "./processes.mjs";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "server");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { values: options } = parseArgs({
  options: { browser: { type: "string", default: "chrome" }, probe: { type: "string" }, headed: { type: "boolean", default: false }, plant: { type: "string" } },
});
const isChrome = options.browser === "chrome";

// The page sets a cookie of its own, so each cookie store can be told by its value.
// On a host that begins with "xyzzy" title and text do too. /recorded takes what the browser wrote.
async function startSite() {
  const seen = [];
  const recorded = [];
  const server = createServer((q, r) => {
    const url = new URL(q.url, "http://site");
    if (url.pathname === "/recorded") {
      let body = "";
      q.on("data", (part) => (body += part)).on("end", () => (recorded.push(body), r.end()));
      return;
    }
    if (q.headers.host.startsWith("xyzzy")) {
      seen.push({ path: url.pathname, cookie: q.headers.cookie || "" });
      const page = () => r.setHeader("content-type", "text/html").end(`<!doctype html><title>xyzzytitle page</title><h1>xyzzytext</h1><button id=go>go</button><input id=field>`);
      return url.pathname === "/slow" ? void setTimeout(page, 6000) : page();
    }
    seen.push({ path: url.pathname + url.search, cookie: q.headers.cookie || "" });
    const who = url.searchParams.get("who");
    r.setHeader("content-type", "text/html");
    if (who) r.setHeader("set-cookie", `who=${who}; path=/; max-age=3600`);
    if (url.pathname === "/file") return r.setHeader("content-disposition", 'attachment; filename="probe.txt"').end("x");
    r.end(`<!doctype html><title>${who || "page"}</title><h1>${who || "page"}</h1><a id=blank target=_blank href="/child">child</a>
      <button id=pop onclick="open('/popup','','width=320,height=240')">pop</button><a id=file href="/file">file</a>
      <input id=text><input id=up type=file><button id=save onclick="fetch('/saved?' + (document.cookie || 'nobody'))">save</button>
      <button id=busy onclick="setTimeout(() => { const end = Date.now() + 9000; while (Date.now() < end); }, 300)">busy</button>`);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${server.address().port}`, seen, recorded, close: () => server.close() };
}

// change: edits the test copy's manifest.
async function openWorld(source, site, { incognito = false, change, args, prefs, record = false, env } = {}) {
  const dir = tempDir("autodom-incognito-");
  const home = join(dir, "home");
  mkdirSync(join(home, "tmp"), { recursive: true });
  const port = await freePort();
  const extensionDir = copyForPort(source, join(dir, "extension"), port);
  const manifestFile = join(extensionDir, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  if (change) {
    change(manifest);
    writeFileSync(manifestFile, JSON.stringify(manifest));
  }
  const log = join(dir, "server.log");
  let server;
  if (options.plant) server = plant(options.plant, dir, extensionDir);
  if (record) {
    recordExtension(extensionDir, manifest, site.base);
    env = { ...env, RECORD_WRITES: join(dir, "writes.jsonl"), NODE_OPTIONS: `--require ${JSON.stringify(join(dirname(fileURLToPath(import.meta.url)), "record-writes.cjs"))}` };
  }
  const startServer = () => new McpClient({ port, home, log, onSpawn: track, env, ...(server && { server }) });
  let mcp = startServer();
  let driver;
  const close = async () => {
    await driver?.close().catch(() => {});
    await mcp.close().catch(() => {});
    removeDir(dir);
  };
  try {
    await mcp.init();
    driver = isChrome
      ? await chrome.launch({ extensionDir, incognito, helper: { serverDir: SERVER_DIR, home, tmp: join(home, "tmp") }, headed: options.headed, args })
      : await firefox.launch({ extensionDir, incognito, prefs, addonId: manifest.browser_specific_settings.gecko.id, home, headed: options.headed });
    await driver.allowPopups(site.base);
    await mcp.waitForExtension();
  } catch (error) {
    await close();
    throw error;
  }
  const world = {
    base: site.base, seen: site.seen, home, driver, mcp, close, log: () => readFileSync(log, "utf8"),
    recorded: site.recorded,
    fileWrites: () => (existsSync(env.RECORD_WRITES) ? readFileSync(env.RECORD_WRITES, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []),
    async restartServer() {
      await mcp.close();
      world.mcp = mcp = startServer();
      await mcp.init();
      await mcp.waitForExtension();
    },
  };
  return world;
}

// Sends every change of the extension's storage, by any of its pages, and every notification
// to the site, while it happens: a worker that is stopped later has sent them.
function recordExtension(dir, manifest, base) {
  const code = `(() => {
  const send = (what, value) => void fetch("${base}/recorded", { method: "POST", mode: "no-cors", keepalive: true, body: what + " " + JSON.stringify(value) }).catch(() => {});
  chrome.storage.onChanged.addListener((changes, area) => { for (const [key, { newValue }] of Object.entries(changes)) if (newValue !== undefined) send("storage." + area + " " + key, newValue); });
  const { send: toServer } = WebSocket.prototype; // the pictures of steps
  WebSocket.prototype.send = function (text) { if (/"type":"STEP_FRAME"/.test(text)) send("a picture for the server", String(text).replace(/"data":"[^"]*"/, "")); return toServer.call(this, text); };
  const create = chrome.notifications.create.bind(chrome.notifications);
  chrome.notifications.create = (...args) => { send("notification", args.filter((x) => typeof x !== "function")); return create(...args); };
})();
`;
  if (manifest.background.scripts) {
    writeFileSync(join(dir, "e2e-record.js"), code);
    manifest.background.scripts.unshift("e2e-record.js");
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  } else {
    const worker = join(dir, manifest.background.service_worker);
    writeFileSync(worker, code + readFileSync(worker, "utf8"));
  }
}

// Faults that `marker` and `held` have to find. [file, what is there, what is there instead]
const LEAKS = {
  "session-ignored": ["background/tab-isolation.js", "    if (isPrivateSession(clientId)) return false;\n    if (tabId !== null ? !isNormalTab(tabId) : !isKnownClient(clientId)) return false;", ""],
  "step-pictures": ["background/service-worker.js", "  if (!_mayStore({ tabId, clientId: ctx.clientId })) return; // no pictures of incognito pages", ""],
  approvals: ["background/approvals.js", ".filter(mayStore)", ""],
  "server-writes": ["server/index.js", "const _mayWrite = (about) => _whyNotWrite(about) === null;", "const _mayWrite = () => true;"],
};
function plant(name, dir, extensionDir) {
  if (!LEAKS[name]) throw new Error(`no leak "${name}"; one of: ${Object.keys(LEAKS).join(", ")}`);
  const [path, there, instead] = LEAKS[name];
  let root = extensionDir;
  let server;
  if (path.startsWith("server/")) {
    root = dir;
    cpSync(SERVER_DIR, join(dir, "server"), { recursive: true, filter: (from) => !from.includes("node_modules") });
    symlinkSync(join(SERVER_DIR, "node_modules"), join(dir, "server", "node_modules"));
    server = join(dir, "server", "index.js");
  }
  const file = join(root, path);
  const before = readFileSync(file, "utf8");
  if (before.split(there).length !== 2) throw new Error(`the leak "${name}" has no place in ${path}`);
  writeFileSync(file, before.replace(there, () => instead));
  return server;
}

// A function run where chrome.* works: in Chrome's worker itself, as any other page is a tab
// more; in Firefox in a page of the extension. `soft` turns an error into its text.
const HELPERS = `const soft = async (f) => { try { return (await f()) ?? null; } catch (e) { return "ERROR " + (e?.message || e); } };
  const brief = (t) => t && ({ id: t.id, windowId: t.windowId, incognito: t.incognito, url: t.url || t.pendingUrl, groupId: t.groupId, store: t.cookieStoreId, active: t.active });
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));`;
const inExtension = (w, fn, ...args) => {
  const js = `(async () => { ${HELPERS} return (${fn})(...${JSON.stringify(args)}); })()`;
  return isChrome ? w.driver.worker(js) : w.driver.extension(js);
};

// What AutoDOM can see and do. Used in each state of the switch.
const look = (w, tabId) =>
  inExtension(
    w,
    async (tabId) => ({
      allowed: await soft(() => chrome.extension.isAllowedIncognitoAccess()),
      windows: (await chrome.windows.getAll()).map((x) => ({ id: x.id, incognito: x.incognito, focused: x.focused })),
      lastFocused: await soft(async () => (({ id, incognito, focused }) => ({ id, incognito, focused }))(await chrome.windows.getLastFocused())),
      tabs: (await chrome.tabs.query({})).map(brief),
      tabsGet: await soft(async () => brief(await chrome.tabs.get(tabId))),
      script: await soft(async () => (await chrome.scripting.executeScript({ target: { tabId }, func: () => document.title }))[0].result),
      stores: await soft(() => chrome.cookies.getAllCookieStores()),
      update: await soft(async () => brief(await chrome.tabs.update(tabId, {}))),
    }),
    tabId,
  );

// Marks what a restart of the background page would wipe, and what it would not.
const mark = (w) =>
  inExtension(w, async () => {
    const page = chrome.extension.getBackgroundPage?.() ?? globalThis;
    page.__probe = "alive";
    await chrome.storage.session.set({ __probe: "kept" });
    await chrome.storage.local.set({ __probe: "kept" });
    return { sessions: Object.keys((await chrome.storage.local.get("__autodom_sessions")).__autodom_sessions?.sessions || {}) };
  });
const marks = (w) =>
  inExtension(w, async () => {
    const page = chrome.extension.getBackgroundPage?.() ?? globalThis;
    const { __autodom_sessions: s, __probe: local } = await chrome.storage.local.get(["__autodom_sessions", "__probe"]);
    return { memory: page.__probe ?? "gone", session: (await chrome.storage.session.get("__probe")).__probe ?? "gone", local: local ?? "gone", sessions: Object.keys(s?.sessions || {}), ended: s?.ended };
  });

// For `marker` and `held`: what has been written up to now of private pages, and of the id of
// a private tab, since the last look. It must be nothing.
function searcher(w, probe) {
  let [stored, files] = [w.recorded.length, 0];
  const ids = new Set();
  const check = (point, ok, saw) => {
    if (!ok) process.exitCode = 1;
    console.log(JSON.stringify({ probe, point, ok: !!ok, ...(!ok && { saw }) }));
  };
  const look = async (point) => {
    for (const id of await inExtension(w, async () => (await chrome.tabs.query({})).filter((t) => t.incognito).map((t) => t.id)).catch(() => [])) ids.add(id);
    await sleep(900);
    const named = [...ids].map((id) => `"(?:tabId|id|pin|tab)":${id}\\b|"${id}":|\\[${id},|\\b[Tt]abs? ${id}\\b`);
    const marks = new RegExp(["xyzzy", ...named].join("|"));
    const writes = [...w.recorded.slice(stored), ...w.fileWrites().slice(files).map(({ path, text }) => `${path.replace(w.home, "")} ${/\.jpe?g$/.test(path) ? "xyzzy: a picture" : text}`)];
    [stored, files] = [w.recorded.length, w.fileWrites().length];
    const found = writes.filter((text) => marks.test(text)).map((text) => `${text.slice(0, 60)} … ${text.slice(Math.max(0, text.search(marks) - 80), text.search(marks) + 60)}`);
    check(point, !found.length, found.slice(0, 6));
    return writes;
  };
  return { check, look };
}

const PROBES = {
  // Is anything written, at any moment, that tells of a private page? By situations.
  async marker(w, say) {
    const secret = w.base.replace("127.0.0.1", "xyzzy.localhost");
    const why = { incognito: true, incognitoReason: "user asked" };
    const { check, look } = searcher(w, "marker");
    const agent = (task) => {
      let session;
      return async (tool, args = {}) => {
        const { raw } = await w.mcp.call(tool, { ...args, ...(session ? { session } : { task }) }, { timeout: 60000 });
        const text = raw.content?.map((c) => c.text ?? "").join("\n") ?? "";
        session ??= /^session: (ses_[0-9a-f]{16})/m.exec(text)?.[1];
        let json = {};
        try { json = JSON.parse(raw.content.find((c) => c.type === "text").text); } catch {}
        return { text, json, error: json.error ?? (raw.isError ? text : undefined) };
      };
    };

    // The recorder itself: what a normal session does is seen in all three places.
    const plain = agent("plainwork");
    await plain("navigate", { url: `${w.base}/?plainpage` });
    await plain("click", { selector: "#plainmissing" });
    const { json: script } = await plain("script_save", { name: "runs there", code: `const o = { url: "http://xy" + "zzy.localhost:${new URL(w.base).port}/scheduled", incognitoReason: "user asked" }; o["incog" + "nito"] = true; await autodom.navigate(o); throw new Error((await autodom.get_page_info({})).title);` });
    const scriptId = script.script?.id ?? script.id;
    const { json: plan } = await plain("schedule_create", { scriptId, every: 600, name: "plan", notifyOn: "always" });
    const writes = await look("a normal session");
    check("the recorder sees storage", writes.some((x) => x.startsWith("storage.local __autodom_sessions") && x.includes("plainwork")), writes.map((x) => x.slice(0, 60)));
    check("the recorder sees pictures", writes.some((x) => x.startsWith("a picture")), writes.map((x) => x.slice(0, 60)));
    check("the recorder sees files", writes.some((x) => /audit/.test(x) && x.includes("plainmissing")), writes.map((x) => x.slice(0, 60)));

    const own = await w.driver.openPrivate(`${secret}/own`);
    await sleep(500);

    // A first call that nobody answers, while the user is in the incognito window.
    const lost = agent("xyzzytask lost");
    const waiting = lost("navigate", { url: `${secret}/slow` }).catch((error) => ({ error: error.message }));
    await sleep(1500);
    await w.driver.stopWorker();
    say("the call without an answer", JSON.stringify(await waiting).slice(0, 300));
    await w.mcp.waitForExtension();
    await look("a first call without an answer");

    // A session in incognito does everything that leaves something in normal windows.
    const ours = agent("xyzzytask ours");
    const opened = await ours("navigate", { url: `${secret}/ours`, ...why });
    check("it works there", opened.json.incognito === true, opened.text.slice(0, 200));
    const nobody = JSON.stringify(await w.mcp.request("tools/call", { name: "type_text", arguments: { selector: "#field", text: "xyzzytyped" } }));
    check("a call without its session id is refused", /SESSION_REQUIRED/.test(nobody), nobody.slice(0, 200));
    await look("a call without its session id");
    for (const [tool, args] of [
      ["click", { selector: "#go" }],
      ["click", { selector: "#xyzzymissing" }],
      ["type_text", { selector: "#field", text: "xyzzytyped" }],
      ["set_cookie", { name: "xyzzycookie", value: "1" }],
      ["run_code", { code: `await autodom.click({ selector: "#go" }); return (await autodom.extract_text({})).text;` }],
      ["take_screenshot", {}],
      ["set_viewport", { width: 500, height: 600 }],
      ["har_start", {}],
      ["navigate", { url: `${secret}/next` }],
      ["har_stop", {}],
      ["performance_start_trace", {}],
      ["performance_stop_trace", {}],
      ["workflow_record_start", {}],
      ["click", { selector: "#go" }],
      ["workflow_record_stop", { save: true, name: "xyzzyflow" }],
      ["workflow_save", { workflow: { name: "xyzzyflow", steps: [{ action: "navigate", url: `${secret}/` }] } }],
      ["script_save", { name: "xyzzyscript", code: "return 1" }],
      ["site_notes", { action: "write", text: "xyzzynote", origin: secret }],
      ["schedule_create", { prompt: `look at ${secret}`, every: 60, name: "xyzzyplan" }],
      ["schedule_update", { id: plan.schedule?.id, name: "xyzzyplan" }],
      ["schedule_update", { id: plan.schedule?.id, variables: { url: `${secret}/scheduled` } }],
      ["pin_tab", { tabId: own.tabId }],
      ["take_snapshot", {}],
    ]) await ours(tool, args).catch(() => {});
    await look("a session in incognito");

    // A saved script that goes to incognito by itself, and fails with the page's title.
    const run = await plain("schedule_update", { id: plan.schedule?.id, runNow: true });
    say("the scheduled run", run.json.runNow ?? run.text);
    check("the scheduled run was there", w.seen.some((x) => x.path === "/scheduled"), run.text.slice(0, 300));
    await look("a scheduled run that works in incognito");

    // A normal session that was shown the user's tabs, then a worker that starts again.
    const busy = await plain("list_tabs", { all: true });
    say("in use by another session", busy.json.tabs?.find((t) => t.id === own.tabId));
    await plain("switch_tab", { tabId: own.tabId }).catch(() => {});
    await look("a normal session names a tab that another one works in");
    await ours("finish_session");
    const listed = await plain("list_tabs", { all: true });
    check("they are listed", listed.text.includes("xyzzytitle") && /"incognito":\s*true/.test(listed.text), listed.text.slice(0, 200));
    const saves = [
      ["workflow_save", { workflow: { name: "xyzzytitle page", steps: [{ action: "navigate", url: `${secret}/own` }] } }],
      ["schedule_create", { prompt: `look at ${secret}/own`, every: 60 }],
      ["script_save", { name: "reads", code: `return "${secret}/own"` }],
      ["click", { text: "xyzzytitle page" }],
      ["switch_tab", { tabId: own.tabId }],
    ];
    for (const [tool, args] of saves) await plain(tool, args).catch(() => {});
    await look("a normal session that was shown them");
    await w.driver.stopWorker();
    await w.mcp.waitForExtension();
    const after = [];
    for (const [tool, args] of saves) after.push(`${tool}: ${String((await plain(tool, args).catch((e) => ({ error: e.message }))).error).slice(0, 60)}`);
    say("after the worker's restart", after);
    await look("the same after the worker has started again");

    // The server starts again and knows no session; the session goes on.
    const goes = agent("xyzzytask goes on");
    await goes("navigate", { url: `${secret}/goes`, ...why });
    await w.restartServer();
    await goes("click", { selector: "#xyzzymissing" }).catch(() => {});
    await goes("navigate", { url: `${secret}/on` }).catch(() => {});
    await goes("finish_session").catch(() => {});
    await look("the same after the server has started again");

    // AutoDOM's own chat: the permission log and the question to the user, from a normal tab.
    if (isChrome) {
      const asked = await inExtension(w, async (url) => {
        AutoDOMActionGate.setSettings?.({ enabled: true });
        const normal = (await chrome.tabs.query({})).find((t) => !t.incognito);
        const ctx = _makeCallContext({ origin: "agent", tabId: normal.id, windowId: normal.windowId });
        const call = executeAgentTool("navigate", { url, waitUntil: "none", incognito: true, incognitoReason: "user asked" }, ctx);
        for (let i = 0; i < 30 && !(await _approvals.count()); i++) await pause(100);
        const panel = { id: chrome.runtime.id, url: chrome.runtime.getURL("sidepanel/index.html") };
        const { approvals } = await _approvals.list(panel);
        for (const r of approvals) await _approvals.decide({ clientId: r.clientId, confirmId: r.confirmId, approved: true }, panel);
        return { questions: approvals.length, reply: JSON.stringify(await call).slice(0, 200) };
      }, `${secret}/chat`);
      say("the chat", asked);
      await look("the chat goes to incognito from a normal tab");
    }
  },

  // Calls that wait for the user's answer.
  async held(w, say) {
    const secret = w.base.replace("127.0.0.1", "xyzzy.localhost");
    const { check, look } = searcher(w, "held");
    const call = async (args) => (await w.mcp.request("tools/call", { name: "navigate", arguments: args })).content.map((c) => c.text).join("\n");
    say("normal", (await call({ url: `${w.base}/?plainpage`, task: "plainwork" })).slice(0, 160));
    const writes = await look("a held call in a normal window");
    check("the recorder sees the question", writes.some((x) => /autodom\.approvals/.test(x)) || writes.some((x) => x.startsWith("notification")), writes.map((x) => x.slice(0, 80)));
    say("asks for incognito", (await call({ url: `${secret}/asked`, task: "xyzzytask", incognito: true, incognitoReason: "user asked" })).slice(0, 160));
    await look("a held first call that asks for incognito");
    await w.driver.openPrivate(`${secret}/own`);
    await sleep(500);
    say("the user is there", (await call({ url: `${secret}/there`, task: "xyzzytask" })).slice(0, 160));
    await look("a held first call while the user is in incognito");
  },

  // Access off, on, off again while the user has a private window open and AutoDOM a session.
  async access(w, say) {
    const opened = await w.mcp.call("navigate", { url: `${w.base}/?who=normal` });
    say("a session in a normal window", { error: opened.error, tab: opened.json?.tabId });
    const own = await w.driver.openPrivate(`${w.base}/?who=private`);
    await sleep(500);
    say("the user's private window", own);
    say("off: what AutoDOM sees", await look(w, own.tabId));
    for (const url of [undefined, `${w.base}/?off`]) {
      say(`off: windows.create({incognito:true${url ? ", url" : ""}})`, await inExtension(w, (url) => soft(async () => { const x = await chrome.windows.create({ incognito: true, focused: false, ...(url && { url }) }); return x && { id: x.id, incognito: x.incognito, tabs: x.tabs?.map(brief) }; }), url));
    }
    if (isChrome) say("off: the windows there are now", await w.driver.asUser(`chrome.windows.getAll({ populate: true }).then((all) => all.map((x) => ({ id: x.id, incognito: x.incognito, tabs: x.tabs.map((t) => t.url) })))`));
    say("off: tabs.create in the private window", await inExtension(w, (windowId) => soft(async () => brief(await chrome.tabs.create({ windowId, url: "about:blank", active: false }))), own.windowId));
    say("off: a new session's tab, private window used last", await openedBy(w, own));
    say("before switching on", await mark(w));
    await switchTo(w, true, say);
    say("on: what survived", await marks(w));
    say("on: what AutoDOM sees", await look(w, own.tabId));
    say("on: the session of before", (await w.mcp.call("extract_text")).text.slice(0, 200));
    say("before switching off", await mark(w));
    await switchTo(w, false, say);
    say("off again: what survived", await marks(w));
    say("off again: what AutoDOM sees", await look(w, own.tabId));
    say("off again: the session of before", (await w.mcp.call("extract_text")).text.slice(0, 200));
  },

  // A session works in a private tab as access is withdrawn.
  async withdrawn(w, say) {
    const own = await w.driver.openPrivate(`${w.base}/?who=private`);
    await sleep(500);
    const first = await w.mcp.call("navigate", { url: `${w.base}/?who=session` });
    say("new session, private window in front", first.error ?? first.json);
    say("pin_tab on the user's private tab", (await w.mcp.call("pin_tab", { tabId: own.tabId })).text.slice(0, 300));
    say("extract_text", (await w.mcp.call("extract_text")).text.slice(0, 200));
    say("groups", await inExtension(w, async () => (await chrome.tabs.query({})).map(brief)));
    say("stored", await inExtension(w, async () => (await chrome.storage.local.get("__autodom_sessions")).__autodom_sessions));
    await mark(w);
    await switchTo(w, false, say);
    say("what survived", await marks(w));
    say("extract_text", (await w.mcp.call("extract_text")).text.slice(0, 400));
    say("the private tab is still there", await w.driver.page("who=private").exists());
    await switchTo(w, true, say);
    say("on again: tabs", await inExtension(w, async () => (await chrome.tabs.query({})).map(brief)));
    say("on again: extract_text", (await w.mcp.call("extract_text")).text.slice(0, 400));
  },

  // The browser's APIs in a private window, with access.
  async apis(w, say) {
    say("normal tab", (await w.mcp.call("navigate", { url: `${w.base}/?who=normal` })).error ?? "ok");
    const made = await inExtension(w, async (url) => {
      const x = await chrome.windows.create({ incognito: true, focused: false, url });
      await pause(800);
      return { id: x.id, incognito: x.incognito, focused: (await chrome.windows.get(x.id)).focused, tab: brief((await chrome.tabs.query({ windowId: x.id }))[0]) };
    }, `${w.base}/?who=private`);
    say("windows.create({incognito, focused:false})", made);
    const [win, tab] = [made.id, made.tab.id];
    say("tabs.create there", await inExtension(w, (windowId, url) => soft(async () => brief(await chrome.tabs.create({ windowId, url, active: false }))), win, `${w.base}/second`));
    say("a page of the extension there", await inExtension(w, (windowId) => soft(async () => { const t = await chrome.tabs.create({ windowId, url: chrome.runtime.getURL("e2e-blank.html"), active: false }); await pause(500); return brief(await chrome.tabs.get(t.id)); }), win));
    say("tab group there", await inExtension(w, (windowId, id) => soft(async () => { const g = await chrome.tabs.group({ tabIds: [id], createProperties: { windowId } }); await chrome.tabGroups.update(g, { title: "work", color: "blue" }); return { group: await chrome.tabGroups.get(g), tab: brief(await chrome.tabs.get(id)) }; }), win, tab));
    say("group without a windowId", await inExtension(w, (id) => soft(async () => { await chrome.tabs.ungroup([id]); const g = await chrome.tabs.group({ tabIds: [id] }); return { group: await chrome.tabGroups.get(g), tab: brief(await chrome.tabs.get(id)) }; }), tab));
    const normal = (await inExtension(w, async () => (await chrome.tabs.query({})).map(brief))).find((t) => t.url.includes("who=normal"));
    say("private tab into a normal group", await inExtension(w, (id, groupId) => soft(async () => { await chrome.tabs.group({ groupId, tabIds: [id] }); return brief(await chrome.tabs.get(id)); }), tab, normal.groupId));
    say("private tab moved to the normal window", await inExtension(w, (id, windowId) => soft(async () => { const r = await chrome.tabs.move(id, { windowId, index: -1 }); return { reply: brief(Array.isArray(r) ? r[0] : r), now: brief(await chrome.tabs.get(id)) }; }), tab, normal.windowId));
    say("normal tab moved to the private window", await inExtension(w, (id, windowId) => soft(async () => { const r = await chrome.tabs.move(id, { windowId, index: -1 }); return { reply: brief(Array.isArray(r) ? r[0] : r), now: brief(await chrome.tabs.get(id)) }; }), normal.id, win));
    say("normal tab into a new private window", await inExtension(w, (tabId) => soft(async () => { const x = await chrome.windows.create({ tabId, incognito: true }); return { id: x?.id, now: brief(await chrome.tabs.get(tabId)) }; }), normal.id));
    say("private tab into a new window, incognito left out", await inExtension(w, (tabId, windowId) => soft(async () => {
      const x = await chrome.windows.create({ tabId, focused: false, type: "popup" });
      const now = brief(await chrome.tabs.get(tabId));
      const back = await soft(() => chrome.tabs.move(tabId, { windowId, index: 0 }));
      return { incognito: x.incognito, now, back: typeof back === "string" ? back : brief(await chrome.tabs.get(tabId)) };
    }), tab, win));
    say("cookie stores", await inExtension(w, () => soft(() => chrome.cookies.getAllCookieStores())));
    say("cookies.getAll, no store", await inExtension(w, (url) => soft(async () => (await chrome.cookies.getAll({ url })).map((c) => [c.name, c.value, c.storeId])), w.base));
    say("cookies.getAll per store", await inExtension(w, async (url) => Object.fromEntries(await Promise.all((await chrome.cookies.getAllCookieStores()).map(async ({ id }) => [id, await soft(async () => (await chrome.cookies.getAll({ url, storeId: id })).map((c) => [c.name, c.value]))]))), w.base));
    say("scripting", await inExtension(w, (tabId) => soft(async () => (await chrome.scripting.executeScript({ target: { tabId }, func: () => [document.title, document.cookie] }))[0].result), tab));
    say("content script runs there", await inExtension(w, (tabId) => soft(async () => (await chrome.scripting.executeScript({ target: { tabId }, func: () => chrome.extension?.inIncognitoContext ?? null }))[0].result), tab));
    say("captureVisibleTab, unfocused", await inExtension(w, (windowId) => soft(async () => (await chrome.tabs.captureVisibleTab(windowId)).length), win));
    if (isChrome) {
      say("debugger: attach, evaluate, screenshot, let go", await inExtension(w, (tabId) => soft(async () => {
        await chrome.debugger.attach({ tabId }, "1.3");
        const { result } = await chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", { expression: "document.title" });
        const { data } = await chrome.debugger.sendCommand({ tabId }, "Page.captureScreenshot", {});
        await chrome.debugger.detach({ tabId });
        return { title: result.value, screenshot: data.length };
      }), tab));
    } else {
      say("tabs.captureTab", await inExtension(w, (id) => soft(async () => (await browser.tabs.captureTab(id)).length), tab));
    }
    say("webRequest and webNavigation for that tab", await inExtension(w, async (tabId, url) => {
      const events = [];
      const onRequest = (d) => { if (d.tabId === tabId) events.push(["webRequest", d.url, d.incognito ?? null, d.cookieStoreId ?? null]); };
      const onNav = (d) => { if (d.tabId === tabId) events.push(["webNavigation", d.url]); };
      chrome.webRequest.onBeforeRequest.addListener(onRequest, { urls: ["<all_urls>"] });
      chrome.webNavigation.onCommitted.addListener(onNav);
      await chrome.tabs.update(tabId, { url });
      await pause(1200);
      chrome.webRequest.onBeforeRequest.removeListener(onRequest);
      chrome.webNavigation.onCommitted.removeListener(onNav);
      return events;
    }, tab, `${w.base}/again`));
    for (const id of ["blank", "pop"]) {
      await inExtension(w, (path) => {
        const page = chrome.extension.getBackgroundPage?.() ?? globalThis;
        page.__opened = [];
        page.chrome.webNavigation.onCreatedNavigationTarget.addListener((d) => page.__opened.push({ from: d.sourceTabId, tab: d.tabId, url: d.url }));
        return path;
      }, id);
      await w.driver.page("/again").userClick(id);
      await sleep(900);
      say(`a page there opens ${id}`, await inExtension(w, async () => {
        const page = chrome.extension.getBackgroundPage?.() ?? globalThis;
        return { told: JSON.parse(JSON.stringify(page.__opened)), tabs: (await chrome.tabs.query({})).filter((t) => /child|popup/.test(t.url)).map((t) => ({ ...brief(t), opener: t.openerTabId })) };
      }));
    }
    const download = (extra) => inExtension(w, (url, extra) => soft(async () => {
      const id = await chrome.downloads.download({ url, ...extra });
      await pause(900);
      const [item] = await chrome.downloads.search({ id });
      return item ? { state: item.state, incognito: item.incognito, store: item.cookieStoreId ?? null } : "not in downloads.search";
    }), `${w.base}/file?api`, extra);
    if (isChrome) say("downloads.download", await download({}));
    else {
      say("downloads.download({incognito:true})", await download({ incognito: true }));
      say("downloads.download({cookieStoreId})", await download({ cookieStoreId: "firefox-private" }));
    }
    say("cookies the site got with that download", w.seen.filter((x) => x.path === "/file?api").map((x) => x.cookie));
    await w.driver.allowPrivateDownloads?.("/again");
    await w.driver.page("/again").userClick("file");
    await sleep(1200);
    say("a download the page starts", await inExtension(w, async () => (await chrome.downloads.search({})).map((d) => ({ url: d.url, incognito: d.incognito, state: d.state, error: d.error, to: d.filename.split("/").slice(-2).join("/") }))));
    say("fetch from the background with cookies", await inExtension(w, (url) => soft(async () => (await fetch(url, { credentials: "include" })).status), `${w.base}/fetched`));
    say("cookies the site got with that fetch", w.seen.filter((x) => x.path === "/fetched").map((x) => x.cookie));
    say("fetch from a script in the private page", await inExtension(w, (tabId, url) => soft(async () => (await chrome.scripting.executeScript({ target: { tabId }, args: [url], func: async (url) => (await fetch(url, { credentials: "include" })).status }))[0].result), tab, `${w.base}/in-page`));
    say("cookies the site got with that fetch", w.seen.filter((x) => x.path === "/in-page").map((x) => x.cookie));
    say("discard", await inExtension(w, async (windowId) => { const t = (await chrome.tabs.query({ windowId })).find((x) => !x.active); return soft(async () => brief(await chrome.tabs.discard(t.id)) ?? "ok"); }, win));
    say("closing the last private tab", await inExtension(w, async () => {
      const ids = (await chrome.tabs.query({})).filter((t) => t.incognito).map((t) => t.id);
      await chrome.tabs.remove(ids);
      await pause(500);
      return { closed: ids.length, windows: (await chrome.windows.getAll()).map((x) => x.incognito), stores: await chrome.cookies.getAllCookieStores() };
    }));
    say("the store is empty in a new private window", await inExtension(w, async (url) => {
      await chrome.windows.create({ incognito: true, focused: false });
      const stores = await chrome.cookies.getAllCookieStores();
      return Promise.all(stores.map(async ({ id }) => [id, (await chrome.cookies.getAll({ url, storeId: id })).map((c) => c.value)]));
    }, w.base));
  },

  // Whom the browser names as the opener when a page in the background opens a tab, in both
  // kinds of window, and after the page has been in a window of its own (Firefox, for a size).
  async children(w, say) {
    for (const incognito of [false, true]) {
      const kind = incognito ? "private" : "normal";
      const [, back] = await inExtension(w, async (incognito, base, kind) => {
        const win = (await chrome.windows.create({ incognito, focused: false, url: `${base}/?who=front-${kind}` })).id;
        const t = await chrome.tabs.create({ windowId: win, url: `${base}/back-${kind}`, active: false });
        const page = chrome.extension.getBackgroundPage?.() ?? globalThis;
        page.__opened = [];
        page.chrome.webNavigation.onCreatedNavigationTarget.addListener((d) => page.__opened.push([d.sourceTabId, d.url]));
        await pause(900);
        return [win, t.id];
      }, incognito, w.base, kind);
      const opened = async () => {
        await w.driver.page(`/back-${kind}`).userClick("blank");
        await sleep(900);
        return inExtension(w, async () => (chrome.extension.getBackgroundPage?.() ?? globalThis).__opened.splice(0).map(([from]) => from));
      };
      say(`${kind}: opened by tab ${back}, in the background`, await opened());
      const moved = await inExtension(w, (tabId) => soft(async () => {
        const { windowId } = await chrome.tabs.get(tabId);
        await chrome.windows.create({ tabId, focused: false, type: "popup" });
        await chrome.tabs.move(tabId, { windowId, index: 1 });
        await pause(500);
        return brief(await chrome.tabs.get(tabId));
      }), back);
      say(`${kind}: after a stay in another window`, { moved, openers: await opened() });
    }
  },

  // A new session while only a private window is open.
  async onlyPrivate(w, say) {
    const own = await w.driver.openPrivate(`${w.base}/?who=private`);
    await sleep(500);
    if (isChrome) await inExtension(w, async () => { for (const x of await chrome.windows.getAll()) if (!x.incognito) await chrome.windows.remove(x.id); });
    else await w.driver.privileged(`const { PrivateBrowsingUtils } = ChromeUtils.importESModule("resource://gre/modules/PrivateBrowsingUtils.sys.mjs");
      for (const win of [...Services.wm.getEnumerator("navigator:browser")]) if (!PrivateBrowsingUtils.isWindowPrivate(win)) win.close();`);
    await sleep(500);
    say("a new session that wants a normal window", await openedBy(w, own, { incognito: false }));
    say("windows", await inExtension(w, async () => (await chrome.windows.getAll({ populate: true })).map((x) => ({ incognito: x.incognito, focused: x.focused, tabs: x.tabs.map((t) => t.url) }))));
    say("finish_session", (await w.mcp.call("finish_session", { session: w.another })).text.slice(0, 200));
    say("windows", await inExtension(w, async () => (await chrome.windows.getAll({ populate: true })).map((x) => ({ incognito: x.incognito, tabs: x.tabs.map((t) => t.url) }))));
  },

  // AutoDOM's own behaviour. Each agent is a session of its own.
  // The ten scenarios the owner asked for; the tenth is run.mjs --incognito. "I ask" and "the model
  // chooses" are the parameters an agent passes: what a model picks is not checked here.
  async scenarios(w, say) {
    const row = (scenario, expected, ok, actual) => {
      if (!ok) process.exitCode = 1;
      console.log(JSON.stringify({ probe: "scenarios", scenario, expected, actual: String(actual).slice(0, 400), ok: !!ok }));
    };
    const agent = (task) => {
      const me = async (tool, args = {}) => {
        const { raw } = await w.mcp.call(tool, { ...args, ...(me.id ? { session: me.id } : { task }) }, { timeout: 60000 });
        const text = raw.content?.map((c) => c.text ?? "").join("\n") ?? "";
        me.id ??= /^session: (ses_[0-9a-f]{16})/m.exec(text)?.[1];
        let json = {};
        try { json = JSON.parse(raw.content.find((c) => c.type === "text").text); } catch {}
        return { text, json, error: json.error ?? (raw.isError ? text : undefined) };
      };
      return me;
    };
    const tabs = () => inExtension(w, async () => (await chrome.tabs.query({})).filter((t) => !t.url.includes("e2e-blank")).map((t) => ({ ...brief(t), title: t.title })));
    const at = async (part) => (await tabs()).find((t) => t.url?.includes(part));
    const page = (who) => ({ url: `${w.base}/?who=${who}` });
    const asked = { incognito: true, incognitoReason: "user asked" };
    const kind = (tab) => (tab ? `${tab.incognito ? "incognito" : "normal"} window` : "no tab");
    const normalWindow = (await tabs()).find((t) => !t.incognito).windowId;

    const a = agent("asked");
    let r = await a("navigate", { ...page("s1"), ...asked });
    const typed = await a("type_text", { selector: "#text", text: "one" });
    await a("click", { selector: "#save" });
    await sleep(300);
    row(1, "access on, I ask for incognito: opens and works there", (await at("s1"))?.incognito && r.json.incognito === true && !typed.error && w.seen.some((x) => x.path === "/saved?who=s1"), `${kind(await at("s1"))}, typed: ${typed.error ?? "yes"}, clicked: ${w.seen.some((x) => x.path === "/saved?who=s1")}`);

    // An incognito window is open now, behind the normal one.
    await w.driver.focusWindow(normalWindow);
    const n = agent("nothing said");
    r = await n("navigate", page("s4"));
    row(4, "normal tab active, nothing said: normal window, with an incognito one behind", (await at("s4"))?.incognito === false && r.json.incognito === undefined, kind(await at("s4")));

    const m = agent("own choice");
    r = await m("navigate", { ...page("s6"), incognito: true, incognitoReason: "the login page must show no account" });
    row(6, "the model chooses incognito: the result has its reason", r.json.incognitoReason === "the login page must show no account" && (await at("s6"))?.incognito, `${kind(await at("s6"))}, incognitoReason: ${r.json.incognitoReason}`);
    await m("finish_session");

    // a works in incognito, n in the normal window, both at once.
    const [before, them] = [await tabs(), { a: (await at("s1")).id, n: (await at("s4")).id }];
    const same = [];
    for (let i = 0; i < 5; i++) {
      const [x, y] = await Promise.all([a("execute_code", { code: "return document.cookie" }), n("execute_code", { code: "return document.cookie" })]);
      const [p, q] = await Promise.all([a("extract_text", { selector: "h1" }), n("extract_text", { selector: "h1" })]);
      // The other incognito session set who=s6 for all of them: they share their logins.
      same.push(/who=s6/.test(x.text) && !/s4/.test(x.text) && /who=s4/.test(y.text) && !/s1|s6/.test(y.text) && /s1/.test(p.text) && /s4/.test(q.text));
    }
    const taken = [await n("switch_tab", { tabId: them.a }), await a("switch_tab", { tabId: them.n }), await n("pin_tab", { tabId: them.a }), await n("close_tab", { tabId: them.a })];
    const place = (list) => JSON.stringify(list.map(({ id, windowId, url, groupId, incognito }) => [id, windowId, url, groupId, incognito]));
    row(7, "a normal and an incognito session at once: neither reads or changes the other's", same.every(Boolean) && taken.every((x) => /TAB_IN_USE/.test(x.error)) && place(await tabs()) === place(before), `own cookies and text ${same.filter(Boolean).length} of 5 times; the other's tab: ${taken.map((x) => /^[A-Z_]+/.exec(x.error ?? "taken")?.[0])}; tabs unchanged: ${place(await tabs()) === place(before)}`);

    // The user goes to an incognito window of theirs.
    const own = await w.driver.openPrivate(`${w.base}/?who=users`);
    await sleep(500);
    const inFront = agent("this tab");
    r = await inFront("pin_tab", { tabId: own.tabId });
    const read = await inFront("click", { selector: "#save" });
    const on = await inFront("navigate", page("s3"));
    const now = (await tabs()).find((t) => t.id === own.tabId);
    const fresh = agent("work there");
    const there = await fresh("navigate", page("t3"));
    row(3, "incognito tab active, I ask for work in it: it stays there", !read.error && now?.url.includes("s3") && now.incognito && (await at("t3"))?.incognito && there.json.incognito === true, `its tab: ${kind(now)}, ${on.error ?? "went on in it"}; new work: ${kind(await at("t3"))}, said: ${there.json.incognitoReason}`);
    await inFront("finish_session");

    const wants = agent("the normal one");
    r = await wants("navigate", { ...page("s5"), incognito: false });
    row(5, "incognito tab active, I ask for the normal window: normal", (await at("s5"))?.incognito === false && r.json.incognito === false, kind(await at("s5")));

    const ids = async () => (await tabs()).map((t) => t.id);
    const mine = (await at("s1")).id;
    await a("open_new_tab", { url: `${w.base}/child` });
    const child = (await at("/child")).id;
    const kept = (await ids()).filter((id) => id !== mine && id !== child);
    await a("finish_session");
    await sleep(300);
    const left = await ids();
    row(8, "finish_session closes only its own incognito tabs", !left.includes(mine) && !left.includes(child) && kept.every((id) => left.includes(id)), `its 2 tabs: ${[mine, child].filter((id) => left.includes(id)).length} left; ${kept.length} others: ${kept.filter((id) => left.includes(id)).length} left, the user's and another session's in incognito among them`);

    // Access is withdrawn while calls run: one waits, a script is between steps, an upload hangs in
    // a page that is busy. And one session is idle.
    const [waits, scripts, uploads, idle] = ["waits", "scripts", "uploads", "idle"].map(agent);
    for (const [who, work] of Object.entries({ waits, scripts, uploads, idle })) await work("navigate", { ...page(`${who}9`), ...asked });
    const file = join(w.home, "Documents", "up.txt");
    mkdirSync(dirname(file), { recursive: true });
    await inExtension(w, () => chrome.storage.local.set({ "autodom.approvalRules": [{ match: "*", tier: "any", policy: "allow", tools: ["upload_file"] }] }).then(() => 1));
    writeFileSync(file, "x");
    const settled = (call) => { const from = Date.now(); return call.catch((e) => ({ error: `no answer: ${e.message}` })).then((x) => ({ ms: Date.now() - from, error: typeof x.error === "string" ? x.error : x.text, text: x.text })); };
    await w.driver.page("uploads9").eval(`document.getElementById("busy").click()`);
    const running = {
      wait: settled(waits("wait_for_element", { selector: "#never", timeout: 25000 })),
      run_code: settled(scripts("run_code", { timeoutMs: 40000, code: `for (let i = 0; i < 20; i++) { await sleep(500); await autodom.click({ selector: "#save" }); } await autodom.navigate({ url: "${w.base}/?who=after9" }); return "finished";` })),
      upload: sleep(1600).then(() => settled(uploads("upload_file", { selector: "#up", filePath: file }))),
    };
    await sleep(2500);
    const normalBefore = (await tabs()).filter((t) => !t.incognito);
    await switchTo(w, false, () => {});
    const [asOff, requests] = [Date.now(), w.seen.length];
    const got = {};
    for (const [name, call] of Object.entries(running)) got[name] = await call;
    await sleep(1500);
    const next = {};
    for (const [name, work] of Object.entries({ waits, scripts, uploads, idle })) next[name] = (await work("navigate", page(`next9-${name}`))).text;
    const normalAfter = (await tabs()).filter((t) => !t.incognito);
    const asBefore = normalBefore.every((t) => normalAfter.some((x) => x.id === t.id && x.url === t.url)) && normalAfter.length === normalBefore.length;
    const late = w.seen.slice(requests).map((x) => x.path);
    for (const [name, { ms, error }] of Object.entries(got)) say(`9: the running ${name}`, { ms, error: String(error).slice(0, 700) });
    say("9: the next call of each", next);
    // The second: a script's step that comes while the extension starts again.
    const clear = /INCOGNITO_OFF|not linked to AutoDOM right now. Nothing was done/;
    row("9, running", "access withdrawn while calls run: each gets an error, nothing is done in a normal tab", Object.values(got).every((x) => clear.test(x.error)) && asBefore && !late.some((p) => /after9/.test(p)), `${Object.entries(got).map(([name, x]) => `${name}: ${clear.exec(x.error)?.[0] ?? String(x.error).slice(0, 60)}`).join("; ")}; normal tabs unchanged: ${asBefore}; requests after it: ${late.join(" ") || "none"}`);
    row(9, "access withdrawn: the next call gets a clear error, no fallback", Object.values(next).every((t) => /INCOGNITO_OFF/.test(t)) && !(await at("next9")), `${Object.values(next).filter((t) => /INCOGNITO_OFF/.test(t)).length} of 4 say INCOGNITO_OFF and the setting; a tab: ${kind(await at("next9"))}`);

    const count = (await tabs()).length;
    const off = agent("asked, off");
    r = await off("navigate", { ...page("s2"), ...asked });
    row(2, "access off: a clear error, and no normal tab", /INCOGNITO_OFF/.test(r.error) && /Allow in Incognito|Run in Private Windows/.test(r.error) && (await tabs()).length === count, `${String(r.error).slice(0, 200)}; new tabs: ${(await tabs()).length - count}`);
  },

  // Firefox: the sidebar in a private window, with no other window there. Does it open, does it show
  // a question about the page, and does the user's click answer it? SIDEBAR_PICTURE: a file for a picture.
  async sidebar(w, say) {
    if (isChrome) return say("not here", "Chrome's side panel is not part of a window that a test can click in");
    const { check, look } = searcher(w, "sidebar");
    const secret = w.base.replace("127.0.0.1", "xyzzy.localhost");
    await w.driver.openPrivate(`${secret}/own`);
    await w.driver.closeNormalWindows();
    await inExtension(w, () => chrome.storage.local.set({ "autodom.approvalRules": [{ match: "*", tier: "any", policy: "ask", tools: ["click"] }] }).then(() => 1));
    const opened = await w.mcp.call("navigate", { url: `${secret}/ours`, incognito: true, incognitoReason: "user asked" });
    check("it works there", opened.json?.incognito === true, opened.text.slice(0, 300));
    await w.driver.clickBrowser("#autodom_eziocode_github_io-BAP");
    for (let i = 0; i < 40 && !(await w.driver.sidebar.isOpen()); i++) await sleep(100);
    check("the toolbar icon opens the sidebar in the private window", await w.driver.sidebar.isOpen());
    const area = () => w.driver.sidebar.eval(`document.getElementById("approvalArea").textContent`);
    for (const [label, expected] of [["Reject", /rejected/], ["Approve", /"success":\s*true/]]) {
      const held = await w.mcp.call("click", { selector: "#go" });
      for (let i = 0; i < 40 && !/xyzzy/.test(await area()); i++) await sleep(100);
      check(`the open sidebar shows the question and names the site (${label})`, /xyzzy/.test(await area()), await area());
      if (label === "Approve" && process.env.SIDEBAR_PICTURE) writeFileSync(process.env.SIDEBAR_PICTURE, Buffer.from(await w.driver.windowPicture(), "base64"));
      await w.driver.sidebar.click(`[...document.querySelectorAll("#approvalArea button")].find((b) => b.textContent === "${label}")`);
      const answer = await w.mcp.call("confirm_action", { confirmId: held.json?.confirmId });
      check(`the user's click on ${label} is the answer`, expected.test(answer.text), answer.text.slice(0, 300));
    }
    await look("nothing of it is stored");
  },

  async works(w, say) {
    const check = (point, ok, saw) => {
      if (!ok) process.exitCode = 1;
      console.log(JSON.stringify({ probe: "works", point, ok: !!ok, ...(!ok && { saw }) }));
    };
    const agent = (task) => {
      let session;
      return async (tool, args = {}) => {
        const { raw } = await w.mcp.call(tool, { ...args, ...(session ? { session } : { task }) });
        const text = raw.content?.map((c) => c.text ?? "").join("\n") ?? "";
        session ??= /^session: (ses_[0-9a-f]{16})/m.exec(text)?.[1];
        let json = {};
        try { json = JSON.parse(raw.content.find((c) => c.type === "text").text); } catch {}
        return { text, json, error: json.error ?? (raw.isError ? text : undefined) };
      };
    };
    const tabs = () => inExtension(w, async () => (await chrome.tabs.query({})).filter((t) => !t.url.includes("e2e-blank")).map((t) => ({ ...brief(t), title: t.title })));
    const at = async (part) => (await tabs()).find((t) => t.url?.includes(part));
    const windows = () => inExtension(w, async () => (await chrome.windows.getAll()).map((x) => ({ id: x.id, incognito: x.incognito, focused: x.focused })));
    const why = { incognito: true, incognitoReason: "a clean state" };

    const a = agent("asks for incognito");
    let r = await a("navigate", { url: `${w.base}/?who=one`, incognito: true });
    check("incognito without a reason: refused, no tab", /INCOGNITO_REASON/.test(r.error) && !(await at("who=one")), r.text);
    r = await a("navigate", { url: `${w.base}/?who=one`, ...why });
    const one = await at("who=one");
    check("incognito with a reason: an incognito tab, and the reply says why", r.json.incognito === true && r.json.incognitoReason === "a clean state" && one?.incognito, r.text);
    check("its window is behind the user's", !(await windows()).find((x) => x.id === one.windowId)?.focused, await windows());
    r = await a("open_new_tab", { url: `${w.base}/?who=two` });
    const two = await at("who=two");
    check("the next tab, without a word: the same window and group", two?.windowId === one.windowId && two.groupId === (await at("who=one")).groupId && two.groupId !== -1, two);
    await a("click", { selector: "#blank" });
    await sleep(700);
    const child = await at("/child");
    check("a page's own new tab is the session's, in the same window", child?.incognito && child.groupId === (await at("who=one")).groupId && child.groupId !== -1, child);
    await a("switch_tab", { tabId: two.id });
    r = await a("run_code", { code: "return (await autodom.extract_text({})).text;" });
    check("run_code works there", /two/.test(r.text), r.text);

    const b = agent("normal work");
    r = await b("navigate", { url: `${w.base}/?who=plain` });
    const plain = await at("who=plain");
    check("another session, nothing said: a normal window", plain && !plain.incognito && r.json.incognito === undefined, r.text);
    r = await b("get_cookies");
    check("its cookies are the normal ones", /"count":1/.test(r.text), r.text);
    r = await b("switch_tab", { tabId: two.id });
    check("it cannot take the other's tab", /TAB_IN_USE/.test(r.error), r.text);
    r = await b("navigate", { url: `${w.base}/?who=moved`, incognito: true });
    check("a change midway without a reason: refused", /INCOGNITO_REASON/.test(r.error) && !(await at("who=moved")), r.text);

    // The user's own private tab, seen by a normal session.
    const user = await w.driver.openPrivate(`${w.base}/qqsecret?who=qqtitle`);
    await sleep(500);
    for (const [tool, args] of [["list_tabs", { all: true }], ["list_popups", {}], ["autodom_diagnostics", {}]]) {
      r = await b(tool, args);
      check(`${tool}: a normal session sees it, marked`, /qqsecret/.test(r.text) && /"incognito":true/.test(r.text) && !/__private/.test(r.text), r.text.slice(0, 600));
    }
    const kept = agent("a script that lists");
    await kept("navigate", { url: `${w.base}/?who=script` });
    r = await kept("run_code", { code: `const { tabs } = await autodom.list_tabs({ all: true }); await autodom.type_text({ selector: "#nothing", text: tabs.find((t) => t.incognito && t.url.includes("qqsecret")).title }).catch(() => {}); return tabs.map((t) => [...t.url].reverse().join(""));` });
    check("run_code can read it", /tercesqq/.test(r.text), r.text.slice(0, 300));
    await b("click", { selector: "#none", text: "qqtitle" });
    await b("set_storage", { key: "note", value: `${w.base}/qqsecret?who=qqtitle` });
    await b("workflow_save", { workflow: { name: "qqtitle", steps: [{ action: "navigate", url: `${w.base}/qqsecret?who=qqtitle` }] } }).then((r) => check("a workflow with its address is not saved", /INCOGNITO_NOT_SAVED/.test(r.text), r.text));
    r = await agent("starts in front")("navigate", { url: `${w.base}/?who=front` });
    check("an incognito window in front, nothing said: incognito, and the reply says so", r.json.incognito === true && /used last/.test(r.json.incognitoReason) && (await at("who=front"))?.incognito, r.text);
    r = await agent("wants normal")("navigate", { url: `${w.base}/?who=wants`, incognito: false });
    check("the same with incognito:false: normal", r.json.incognito === false && (await at("who=wants"))?.incognito === false, r.text);
    const p = agent("the user's tab");
    r = await p("pin_tab", { tabId: user.tabId });
    check("pin_tab takes the user's incognito tab", r.json.incognito === true, r.text);
    await p("finish_session");
    check("and gives it back", (await at("qqsecret"))?.groupId === -1, await at("qqsecret"));
    r = await b("navigate", { url: `${w.base}/?who=changed`, incognito: true, incognitoReason: "user asked" });
    check("a change midway with a reason: a new incognito tab; the old one stays", r.json.incognito === true && (await at("who=changed"))?.incognito && !!(await at("who=plain")), r.text);

    r = await a("finish_session");
    const left = await tabs();
    check("finish_session closes its own incognito tabs only", !left.some((t) => /who=(one|two)|child/.test(t.url)) && left.some((t) => t.url.includes("qqsecret")), left);
    await b("finish_session");

    await sleep(1500);
    // Where a word of the user's private tab, or an address of a session's, is written.
    const words = ["qqsecret", "qqtitle", "tercesqq", "who=one", "who=two"];
    const stored = await inExtension(w, async (words) => {
      const found = [];
      for (const area of ["local", "session"]) for (const [key, value] of Object.entries(await chrome.storage[area].get(null))) for (const word of words) if (JSON.stringify(value)?.includes(word)) found.push([area, key, word]);
      return found;
    }, words);
    check("nothing of it in the extension's storage", !stored.length, stored);
    const files = readdirSync(w.home, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name));
    const written = files.flatMap((f) => words.filter((word) => readFileSync(f).includes(word)).map((word) => [f.slice(w.home.length), word]));
    check("nor in a file of the server", !written.length, written);
    const audit = files.filter((f) => /audit/.test(f)).map((f) => readFileSync(f, "utf8")).join("");
    check("the audit log has the tool and the word", /"tool":"click","incognito":true}/.test(audit), audit.slice(-600));

    // Access is withdrawn while a session works.
    const c = agent("works on");
    await c("navigate", { url: `${w.base}/?who=late`, incognito: true, incognitoReason: "user asked" });
    await switchTo(w, false, say);
    const before = (await tabs()).length;
    r = await c("extract_text");
    check("access off: the session is told, with the setting", /SESSION_UNKNOWN.*INCOGNITO_OFF.*(Allow in Incognito|Run in Private Windows)/s.test(r.text), r.text);
    r = await agent("asks again")("navigate", { url: `${w.base}/?who=off`, incognito: true, incognitoReason: "user asked" });
    check("access off: INCOGNITO_OFF, and no tab anywhere", /INCOGNITO_OFF/.test(r.error) && (await tabs()).length === before && !(await w.driver.page("who=off").exists()), r.text);
  },

  // Where a word of a private page ends up: the extension's storage and the server's files.
  async leaks(w, say) {
    const word = "xyzzyprivate";
    const own = await w.driver.openPrivate(`${w.base}/${word}?who=${word}`);
    await sleep(500);
    const call = async (tool, args = {}) => {
      const r = await w.mcp.call(tool, args).catch((error) => ({ error: error.message }));
      say(`(${tool})`, String(r.error ?? "ok").slice(0, 160));
      return r;
    };
    await call("pin_tab", { tabId: own.tabId });
    await call("workflow_record_start");
    await call("click", { selector: "h1" });
    await call("set_cookie", { name: word, value: "1" });
    await call("workflow_record_stop");
    await call("click", { selector: `#${word}` }); // fails
    await call("run_code", { code: `await autodom.set_attribute({ selector: "h1", attribute: "title", value: "${word}" }); return (await autodom.extract_text({})).text;` });
    await call("har_start");
    await call("navigate", { url: `${w.base}/${word}/2?who=${word}` });
    await call("har_stop");
    await call("set_viewport", { width: 500, height: 600 });
    await call("take_screenshot");
    await sleep(1500);
    say("extension storage", await inExtension(w, async (word) => {
      const found = {};
      for (const area of ["local", "session"]) for (const [key, value] of Object.entries(await chrome.storage[area].get(null))) {
        const text = JSON.stringify(value) ?? "";
        const at = text.indexOf(word);
        if (at >= 0) found[`${area}: ${key}`] = text.slice(Math.max(0, at - 60), at + 40);
      }
      return found;
    }, word));
    say("extension storage that names the tab's id", await inExtension(w, async (id) => {
      const found = [];
      for (const area of ["local", "session"]) for (const [key, value] of Object.entries(await chrome.storage[area].get(null))) if (new RegExp(`\\b${id}\\b`).test(JSON.stringify(value))) found.push(`${area}: ${key}`);
      return found;
    }, own.tabId));
    const files = readdirSync(w.home, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name));
    say("files of the server", files.filter((f) => readFileSync(f).includes(word)).map((f) => f.slice(w.home.length)));
    say("pictures of steps", files.filter((f) => /\.jpe?g$/.test(f)).map((f) => f.slice(w.home.length)));
  },

  // AutoDOM's own cookie and fetch tools on a private tab: whose cookies do they touch?
  async cookies(w, say) {
    await w.mcp.call("navigate", { url: `${w.base}/?who=normal` });
    const own = await w.driver.openPrivate(`${w.base}/?who=private`);
    await sleep(500);
    await w.mcp.call("pin_tab", { tabId: own.tabId });
    const stores = () => inExtension(w, async (url) => Object.fromEntries(await Promise.all((await chrome.cookies.getAllCookieStores()).map(async ({ id }) => [id, (await chrome.cookies.getAll({ url, storeId: id })).map((c) => `${c.name}=${c.value}`).sort()]))), w.base);
    say("before", await stores());
    for (const [tool, args] of [["get_cookies", {}], ["set_cookie", { name: "made", value: "1" }], ["delete_cookie", { name: "who" }], ["clear_cookies", {}]]) {
      const { json, error } = await w.mcp.call(tool, args);
      say(tool, { reply: error ?? { count: json.count, cleared: json.cleared, success: json.success }, stores: await stores() });
    }
    for (const args of [{}, { credentials: "include" }]) {
      const { json, error } = await w.mcp.call("fetch_page_source", { url: `${w.base}/fetched?${args.credentials ?? ""}`, ...args });
      say(`fetch_page_source ${JSON.stringify(args)}`, error ?? json?.note);
    }
    say("cookies the site got with these", w.seen.filter((x) => x.path.startsWith("/fetched")).map((x) => x.cookie));
  },

  // The window used last: which one does the browser name, and what does a new tab get?
  async focus(w, say) {
    const last = () => inExtension(w, async () => {
      const of = async (o) => soft(async () => (({ id, incognito, focused, type }) => ({ id, incognito, focused, type }))(await chrome.windows.getLastFocused(o)));
      const t = await chrome.tabs.create({ url: "about:blank", active: false });
      await chrome.tabs.remove(t.id);
      return { last: await of(), normalType: await of({ windowTypes: ["normal"] }), active: (await chrome.tabs.query({ active: true, lastFocusedWindow: true })).map(brief), tabsCreateGoesTo: { windowId: t.windowId, incognito: t.incognito } };
    });
    say("only a normal window", await last());
    const own = await w.driver.openPrivate(`${w.base}/?who=private`);
    await sleep(500);
    say("private in front", await last());
    const normal = (await inExtension(w, async () => (await chrome.windows.getAll()).filter((x) => !x.incognito).map((x) => x.id)))[0];
    await w.driver.focusWindow(normal);
    await sleep(500);
    say("normal in front again", await last());
    // Headless Chrome calls every window focused, so the one there does not come forward again.
    if (isChrome) {
      await w.driver.asUser(`chrome.windows.update(${own.windowId}, { state: "minimized" })`);
      await w.driver.focusWindow(normal);
      await sleep(500);
      say("private minimized, normal in front", await last());
      await w.driver.asUser(`chrome.windows.create({ focused: true, url: "about:blank" }).then(() => 1)`);
      await sleep(500);
      say("a new normal window in front", await last());
    }
    await w.driver.focusWindow(own.windowId);
    await sleep(500);
    say("a new session, private in front", await openedBy(w, own));
  },
};

if (isChrome) {
  // The offscreen page and the tab recorder. tabCapture is given here as the user would give it.
  PROBES.recording = Object.assign(
    async (w, say) => {
      const fromPanel = (tool, tabId) => w.driver.panel({ type: "CHAT_TOOL_CALL", tool, params: {}, requestId: "e2e", ...(tabId && { tabId }) }).catch((error) => error.message);
      const record = async (tabId) => {
        const id = await inExtension(w, (targetTabId) => soft(async () => (await chrome.tabCapture.getMediaStreamId({ targetTabId })).length), tabId);
        const start = await fromPanel("tab_recording_start", tabId);
        await sleep(1500);
        const stop = await fromPanel("tab_recording_stop", tabId);
        return { streamId: id, start, stop: { ...stop, base64: undefined, dataUrl: undefined, data: undefined, size: JSON.stringify(stop).length } };
      };
      const [normal] = await inExtension(w, async (url) => [(await chrome.tabs.create({ url })).id], `${w.base}/?who=normal`);
      await sleep(500);
      say("record a normal tab", await record(normal));
      const own = await w.driver.openPrivate(`${w.base}/?who=private`);
      await sleep(500);
      say("record a private tab", await record(own.tabId));
      say("offscreen pages", (await w.driver.targets()).filter((t) => t.url.includes("offscreen")).length);
    },
    { world: { change: (m) => { m.permissions.push("tabCapture"); delete m.optional_permissions; }, args: ["--allowlisted-extension-id=kpjdffgogiajnkajnjneiboaincnaokf"] } },
  );
  // Two copies of the background: does each link to the server?
  PROBES.split = Object.assign(
    async (w, say) => {
      const workers = async () => (await w.driver.targets()).filter((t) => t.type === "service_worker" && t.url.includes("service-worker.js")).map((t) => t.browserContextId);
      say("workers before", (await workers()).length);
      await w.driver.openPrivate(`${w.base}/?who=private`);
      await sleep(4000);
      say("workers with a private window", (await workers()).length);
      say("diagnostics", (await w.mcp.call("autodom_diagnostics")).text.slice(0, 1500));
      say("server log", w.log().split("\n").filter((l) => /extension|browser|link|connect/i.test(l)).slice(-12));
    },
    { world: { change: (m) => { m.incognito = "split"; } } },
  );
} else {
  PROBES.containers = async (w, say) => {
    say("contextualIdentities", await inExtension(w, () => soft(() => browser.contextualIdentities.query({}))));
    const own = await w.driver.openPrivate(`${w.base}/?who=private`);
    for (const cookieStoreId of ["firefox-container-1", "firefox-private", "firefox-default"]) {
      for (const windowId of [own.windowId, null]) {
        say(`tabs.create({cookieStoreId:"${cookieStoreId}"}) in ${windowId ? "the private" : "a normal"} window`, await inExtension(w, async (cookieStoreId, windowId) => {
          windowId ??= (await chrome.windows.getAll()).find((x) => !x.incognito).id;
          return soft(async () => brief(await chrome.tabs.create({ windowId, cookieStoreId, url: "about:blank", active: false })));
        }, cookieStoreId, windowId));
      }
    }
    say("getBackgroundPage in a private window's extension page", await inExtension(w, async (windowId) => soft(async () => {
      const t = await chrome.tabs.create({ windowId, url: chrome.runtime.getURL("e2e-blank.html"), active: false });
      await pause(700);
      return brief(await chrome.tabs.get(t.id));
    }), own.windowId));
  };
  // "Never remember history": every window is a private one.
  PROBES.alwaysPrivate = Object.assign(
    async (w, say) => {
      say("diagnostics", (await w.mcp.call("autodom_diagnostics")).json?.extension?.error ?? "linked");
      say("a new session", (await w.mcp.call("navigate", { url: `${w.base}/?who=normal` })).text.slice(0, 300));
      say("windows", await w.driver.privileged(`return [...Services.wm.getEnumerator("navigator:browser")].map((x) => x.gBrowser.tabs.map((t) => t.linkedBrowser.currentURI.spec))`));
    },
    { world: { incognito: true, prefs: { "browser.privatebrowsing.autostart": true } } },
  );
  // set_viewport moves the tab to a window of its own.
  PROBES.size = async (w, say) => {
    const own = await w.driver.openPrivate(`${w.base}/?who=private`);
    await sleep(500);
    say("pin_tab", (await w.mcp.call("pin_tab", { tabId: own.tabId })).text.slice(0, 160));
    say("set_viewport", (await w.mcp.call("set_viewport", { width: 420, height: 640 })).text.slice(0, 400));
    say("the page", await w.driver.page("who=private").eval("[innerWidth, innerHeight, document.cookie]"));
    say("windows", await inExtension(w, async () => (await chrome.windows.getAll({ populate: true })).map((x) => ({ id: x.id, type: x.type, incognito: x.incognito, tabs: x.tabs.map(brief) }))));
    say("finish_session", (await w.mcp.call("finish_session")).text.slice(0, 300));
    say("windows", await inExtension(w, async () => (await chrome.windows.getAll({ populate: true })).map((x) => ({ id: x.id, type: x.type, incognito: x.incognito, tabs: x.tabs.map(brief) }))));
  };
}
for (const name of ["marker", "held", "sidebar"]) PROBES[name].world = { incognito: true, record: true, env: { AUTODOM_AUDIT: "all", ...(name === "held" && { AUTODOM_CONFIRM_MODE: "true" }) } };
PROBES.withdrawn.world = PROBES.scenarios.world = PROBES.works.world = PROBES.leaks.world = PROBES.onlyPrivate.world = PROBES.cookies.world = PROBES.children.world = PROBES.apis.world = PROBES.focus.world = { incognito: true };
if (!isChrome) PROBES.containers.world = PROBES.size.world = { incognito: true };
if (isChrome) for (const name of ["recording", "split"]) PROBES[name].world.incognito = true;

// Where a second agent's first tab lands.
async function openedBy(w, own, args = {}) {
  const marker = `/?new=${Date.now()}`;
  const { raw } = await w.mcp.call("navigate", { url: w.base + marker, task: "another", ...args });
  const text = raw.content?.map((c) => c.text).join(" ") ?? "";
  w.another = /ses_[0-9a-f]{16}/.exec(text)?.[0];
  const tabs = await inExtension(w, async () => (await chrome.tabs.query({})).map(brief));
  return { reply: text.slice(0, 160), tab: tabs.find((t) => t.url?.includes(marker)) ?? "not seen", usersWindow: own.windowId };
}

// Turns access on or off, and waits until AutoDOM is linked again.
async function switchTo(w, on, say) {
  const links = () => w.log().split("\n").filter((l) => /extension (connected|linked|disconnected)|browser linked/i.test(l)).length;
  const [before, started] = [links(), Date.now()];
  await w.driver.allowIncognito(on);
  await sleep(700);
  for (let i = 0; i < 60; i++) {
    const reply = await w.mcp.call("autodom_diagnostics").catch((error) => ({ error: error.message }));
    if (reply.json?.extension && !reply.json.extension.error) break;
    await sleep(250);
  }
  // Chrome's worker target is new after a reload.
  for (let i = 0; i < 40 && (await inExtension(w, () => 1).catch(() => 0)) !== 1; i++) await sleep(250);
  say(`access ${on ? "on" : "off"}: linked again`, { afterMs: Date.now() - started, linkLinesInTheLog: links() - before });
}

const names = options.probe?.split(",") ?? Object.keys(PROBES);
for (const name of names) if (!PROBES[name]) throw new Error(`no probe "${name}"; one of: ${Object.keys(PROBES).join(", ")}`);
const work = tempDir("autodom-incognito-build-");
const source = buildExtensions(work)[options.browser];
const site = await startSite();
for (const name of names) {
  const say = (point, saw) => console.log(JSON.stringify({ probe: name, point, saw }));
  let world;
  try {
    world = await openWorld(source, site, PROBES[name].world);
    say("browser", world.driver.version);
    await PROBES[name](world, say);
  } catch (error) {
    say("the probe stopped", String(error?.stack || error).slice(0, 600));
    process.exitCode = 1;
  } finally {
    await world?.close();
  }
}
site.close();
removeDir(work);
process.exit();
