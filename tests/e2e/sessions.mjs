// Several conversations on one browser: does each keep its own tabs, held
// actions and results? Real server, extension and pages, as in run.mjs.
//
//   node tests/e2e/sessions.mjs [--browser chrome|firefox] [--case <name>]
//
// One JSON line per case: {case, expected, actual, ok}. Exits 1 if any case is
// not ok. Each case has its own browser; CHROME_BIN or FIREFOX_BIN chooses it.
import "../helpers/isolate.cjs"; // first: own home, temp and data folders
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import * as chrome from "./chrome.mjs";
import { buildExtensions, copyForPort } from "./extension.mjs";
import * as firefox from "./firefox.mjs";
import { freePort, McpClient, readResult } from "./mcp-client.mjs";
import { removeDir, tempDir, track } from "./processes.mjs";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "server");
const AT_ONCE = 3;
const CASE_MS = 90000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── the pages ───────────────────────────────────────────────────────────

const page = (title, body) => `<!doctype html><meta charset="utf-8"><title>${title}</title><body>${body}</body>`;
const REPORT = "REPORT 42: 17 failed";
// One background colour per marker, so a screenshot says which page it shows.
const COLOURS = { "MARKER-alpha": [200, 0, 0], "MARKER-bravo": [0, 160, 0], "MARKER-charlie": [0, 0, 200] };

// A button that says how often it was clicked.
const COUNTER = `<button id=go onclick="window.clicks=(window.clicks||0)+1">Go</button>`;

async function startSite() {
  const server = createServer((q, r) => {
    const url = new URL(q.url, "http://site");
    r.setHeader("content-type", "text/html");
    if (url.pathname === "/dashboard") r.end(page("Dashboard", `<h1>DASHBOARD</h1>${COUNTER}`));
    else if (url.pathname === "/slow") setTimeout(() => r.end(page("Slow", "<h1>ANSWERED</h1>")), 4500);
    else if (url.pathname === "/login") r.writeHead(302, { location: "/slow?login" }).end();
    else if (url.pathname === "/flows")
      r.end(page("Flows", `<h1>FLOWS</h1><form method=post action=/slow><button id=post>Post</button></form>
        <button id=login onclick="setTimeout(()=>location.href='/login',4000)">Log in</button>
        <button id=login8 onclick="setTimeout(()=>location.href='/login',8000)">Log in slowly</button>
        <button id=spa onclick="fetch('/slow').then(()=>{history.pushState({},'','/flows/spa');v.textContent='SPA'})">Route</button>
        <a id=link href="/dashboard">Dashboard</a> <button id=route onclick="history.pushState({},'','/flows/routed')">Go to</button>
        <button id=push onclick="setTimeout(()=>{history.pushState({},'','/flows/later');v.textContent='PUSHED'},4000)">Push</button><p id=v></p>`));
    else if (url.pathname === "/reports")
      r.end(page("Reports", `<h1>REPORTS</h1><div id=v></div><script>window.hashes=[];
        const draw=()=>v.textContent=location.hash==="#/report/42"?"${REPORT}":"(empty: no such route "+location.hash+")";
        addEventListener("hashchange",()=>{hashes.push(location.hash);draw()});draw()</script>`));
    else if (url.pathname === "/p")
      r.end(page("P", `<h1 id=h>PAGE-P ${url.search}</h1><a id=link href="/dashboard?user">Dashboard</a><br>
        <a id=blank target=_blank href="/p?child">Child</a><br>
        <button id=pop onclick="open('/dashboard?user','','width=320,height=240')">Pop</button>
        <button id=late onclick="setTimeout(()=>location.href='/dashboard?user',1500)">Late</button>
        <button id=repl onclick="location.replace('/dashboard?user')">Repl</button>
        <button id=hop onclick="setTimeout(()=>location.href='/hop',4000)">Hop</button>
        <button id=crawl onclick="setTimeout(()=>location.href='/slow?crawl',4000)">Crawl</button>`));
    else if (url.pathname === "/spaload") r.end(page("Spa", `<h1>SPALOAD</h1><script>setTimeout(()=>history.replaceState({},"","/spaload?t="+Date.now()),200)</script>`));
    else if (url.pathname === "/hop") r.end(`<!doctype html><title>Hop</title><script>location.href="/dashboard?hopped"</script>`);
    else if (url.pathname === "/hang") setTimeout(() => r.end(page("Hang", "<h1>HANG</h1>")), 9000);
    else if (url.pathname === "/framed")
      r.end(page("Framed", `<h1>FRAMED</h1><iframe id=frame style="border:0" width=300 height=100 src="http://localhost:${server.address().port}/inner"></iframe>`));
    else if (url.pathname === "/inner")
      r.end(`<a style="display:block;height:100px" target=_top href="http://127.0.0.1:${server.address().port}/dashboard?framed">Out</a>`);
    else if (url.pathname === "/meta") r.end(page("Meta", `<meta http-equiv=refresh content="5;url=/dashboard?meta"><h1>META</h1>`));
    else if (url.pathname === "/poll")
      r.end(page("Poll", `<h1>POLL</h1><script>let n=0;setInterval(async()=>{await fetch("/dashboard");if(++n===5)location.href="/dashboard?poll"},1000)</script>`));
    else if (url.pathname === "/marker") {
      const marker = url.searchParams.get("m");
      r.end(page(marker, `<style>body{background:rgb(${COLOURS[marker]});color:#fff}</style><h1>${marker}</h1>`));
    } else if (url.pathname === "/ask")
      r.end(page("Ask", `<h1>ASK</h1><button id=touch>Touch</button><script>addEventListener("beforeunload",(e)=>e.preventDefault())</script>`));
    else if (url.pathname === "/opens")
      r.end(page("Opens", `<h1>OPENS</h1><button id=script onclick="window.open('/opened?script-' + new URLSearchParams(location.search).get('by') + '-' + (window.n = (window.n || 0) + 1))">Open</button>
        <a id=blank target=_blank onclick="this.href='/opened?blank-' + new URLSearchParams(location.search).get('by') + '-' + (window.n = (window.n || 0) + 1)" href="/opened">Blank</a>`));
    else if (url.pathname === "/opened") r.end(page("Opened", `<h1>OPENED ${url.search}</h1>`));
    else if (url.pathname === "/opener")
      r.end(page("Opener", `<h1>OPENER</h1><button id=open onclick="open('/marker?m=MARKER-charlie','','width=320,height=240')">Open</button>`));
    else if (url.pathname === "/files") {
      const m = url.searchParams.get("m");
      r.end(page("Files", `<h1>FILES ${m}</h1>
        <a id=sent href="/file?m=${m}-sent">Sent as a file</a>
        <a id=marked href="/file?m=${m}-marked&plain" download="${m}-marked.csv">Marked as a file</a>
        <a id=apart href="/file?m=${m}-apart" target=_blank>In a tab of its own</a>
        <button id=made onclick="const a=document.createElement('a');a.href=window.URL.createObjectURL(new Blob(['x']));a.download='${m}-made.csv';a.click()">Made by the page</button>`));
    } else if (url.pathname === "/file") {
      r.setHeader("content-type", "text/csv");
      if (!url.searchParams.has("plain")) r.setHeader("content-disposition", `attachment; filename="${url.searchParams.get("m")}.csv"`);
      r.end("a,b\n1,2\n");
    } else r.end(page("Elsewhere", `<h1>ELSEWHERE</h1>${COUNTER}`));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

// ── one agent conversation ──────────────────────────────────────────────

// A server that does not know `task` says it dropped it, after the reply.
const DROPPED_NOTE = /^\[autodom\] arguments adjusted:/;
const SESSION_LINE = /\n?session: (ses_[0-9a-f]{16}) \(pass session:"ses_[^"]*" on every later call\)/g;

// What the server gives an agent to hold on to: the first call names the work,
// later calls pass the session id read from its reply. A server that issues no
// id gets none back.
class Conversation {
  session = null;
  #started = false;

  constructor(client, task) {
    this.client = client;
    this.task = task;
  }

  async call(name, args = {}, opts) {
    const own = this.session ? { session: this.session } : this.#started ? {} : { task: this.task };
    this.#started = true;
    const { raw } = await this.client.call(name, { ...args, ...own }, opts);
    // The session line and that note are taken off before the rest is read as JSON.
    const content = (raw.content || []).flatMap((c) => {
      if (c.type !== "text") return [c];
      if (DROPPED_NOTE.test(c.text)) return [];
      const text = c.text.replace(SESSION_LINE, (_, id) => {
        assert.ok(!this.session || this.session === id, `${this.task}: ${name} answered for ${id}, not ${this.session}`);
        this.session = id;
        return "";
      });
      return text ? [{ ...c, text }] : [];
    });
    return readResult({ ...raw, content });
  }

  // A call the case cannot go on without.
  async must(name, args, opts) {
    const result = await this.call(name, args, opts);
    assert.equal(result.error, undefined, `${this.task}: ${name}: ${brief(result.error)}`);
    return result;
  }

  // Returns the tab this conversation is on after opening `url`.
  async open(url) {
    const reply = await this.must("navigate", { url });
    // A navigate that reused a tab does not name it.
    const tabId = reply.json?.tabId ?? (await this.must("get_pinned_tab")).json?.tabId;
    assert.ok(Number.isInteger(tabId), `${this.task}: no tab after navigate: ${brief(reply.text)}`);
    return (this.tabId = tabId);
  }

  // Still on its own tab, showing `marker`. An error reply quotes the page's URL,
  // marker and all, so the read has to succeed.
  async assertStillOn(marker, when) {
    const { text } = await this.must("extract_text");
    assert.ok(text.includes(marker), `${this.task} ${when}: ${brief(text)}`);
    const { json } = await this.must("get_pinned_tab");
    assert.equal(json?.tabId, this.tabId, `${this.task} ${when}: on another tab`);
  }
}

const brief = (value) => String(typeof value === "string" ? value : JSON.stringify(value)).replace(/\s+/g, " ").trim().slice(0, 220);

// A call awaited only later: if the case fails first, closing the server rejects
// it, and that must not end the run.
const background = (promise) => (promise.catch(() => {}), promise);

// A run_code script that only reads and waits, `rounds` times. It logs what it
// reads: a script that is stopped returns nothing.
const reading = (rounds) =>
  `const seen=[]; for (let i=0;i<${rounds};i++){ const { text } = await autodom.extract_text({}); seen.push(text); console.log("read: " + text); await autodom.wait_for_text({text:"__never__",timeout:400}).catch(()=>{}); } return seen;`;

const HASH_SCRIPT = `for (let i=1;i<=5;i++){ await page.eval((i)=>{location.hash="#/dash/step"+i}, i); await autodom.wait_for_text({text:"__never__",timeout:400}).catch(()=>{}); } return await page.eval(()=>location.href);`;

// ── a case's browser and servers ────────────────────────────────────────

async function openWorld(extensionSource, site) {
  const dir = tempDir("autodom-sessions-");
  const home = join(dir, "home");
  mkdirSync(join(home, "tmp"), { recursive: true });
  const port = await freePort();
  const extensionDir = copyForPort(extensionSource, join(dir, "extension"), port);
  const clients = [];
  let driver;
  let closed = false;
  // One AutoDOM server process; the first one holds the bridge port.
  const server = async (env) => {
    assert.ok(!closed, "the case is over");
    const client = new McpClient({ port, home, log: join(dir, "server.log"), env, onSpawn: track, carrySession: false });
    clients.push(client);
    await client.init();
    return client;
  };
  return {
    base: site.base,
    get driver() {
      return driver;
    },
    // What the user runs, as this world's user.
    revoke() {
      const env = { PATH: process.env.PATH, HOME: home, TMPDIR: join(home, "tmp"), AUTODOM_TEST_ROOT: home };
      return execFileSync(process.execPath, [join(SERVER_DIR, "setup", "cli.js"), "--revoke"], { env, encoding: "utf8" });
    },
    front: (tabId) => driver.extension(`chrome.tabs.update(${tabId}, { active: true }).then(() => 1)`),
    // The first server and the browser whose extension links to it.
    async start(env = {}) {
      const client = await server(env);
      const { browser_specific_settings: settings } = JSON.parse(readFileSync(join(extensionDir, "manifest.json"), "utf8"));
      driver = options.browser === "firefox"
        ? await firefox.launch({ extensionDir, addonId: settings.gecko.id, home })
        : await chrome.launch({ extensionDir, helper: { serverDir: SERVER_DIR, home, tmp: join(home, "tmp") } });
      await driver.allowPopups(site.base); // Firefox blocks what a click by script opens
      await client.waitForExtension();
      return client;
    },
    // Another server process on the same port.
    async connect(env = {}) {
      const client = await server(env);
      await client.waitForExtension();
      return client;
    },
    async close() {
      closed = true;
      await driver?.close().catch(() => {});
      // Last started first: a proxy before the server it goes through.
      for (const client of clients.reverse()) await client.close().catch(() => {});
      removeDir(dir);
    },
  };
}

// ── the cases ───────────────────────────────────────────────────────────

// Two conversations work side by side; A's script keeps changing its own page.
async function sideBySide(w, A, B) {
  await A.open(`${w.base}/dashboard`);
  await B.open(`${w.base}/reports#/report/42`);
  assert.notEqual(A.tabId, B.tabId, "both conversations were given the same tab");
  const running = background(A.call("run_code", { code: HASH_SCRIPT }, { timeout: 30000 }));
  const bReads = [];
  for (let i = 0; i < 4; i++) {
    await sleep(500);
    bReads.push((await B.call("extract_text")).text);
  }
  const run = await running;
  assert.deepEqual(await w.driver.page("/reports").eval("hashes"), [], "A's script changed B's page");
  assert.ok(bReads.every((t) => t.includes(REPORT)), `B read: ${brief(bReads.find((t) => !t.includes(REPORT)))}`);
  assert.equal(run.error, undefined, `A's script: ${brief(run.error)}`);
  assert.ok(run.text.includes("/dashboard#/dash/step5"), `A's script ended on: ${brief(run.text)}`);
  await B.must("finish_session");
  const after = await A.call("extract_text");
  assert.ok(after.text.includes("DASHBOARD"), `A after B finished: ${brief(after.text)}`);
}

// Another actor changes A's tab while A's script and B's script both run.
async function interfered(w, { code, act, after }) {
  const app = await w.start();
  const A = new Conversation(app, "dashboard");
  const B = new Conversation(app, "report 42");
  await A.open(`${w.base}/dashboard`);
  await B.open(`${w.base}/reports#/report/42`);
  assert.notEqual(A.tabId, B.tabId, "both conversations were given the same tab");
  // Long enough that the change cannot be taken for the result of A's navigate.
  await sleep(3500);
  const a = background(A.call("run_code", { code: reading(6) }, { timeout: 30000 }));
  const b = background(B.call("run_code", { code: reading(6) }, { timeout: 30000 }));
  await sleep(900);
  await w.driver.extension(act(A.tabId));
  const [ra, rb] = await Promise.all([a, b]);
  assert.ok(ra.text.includes(code), `A's script did not stop with ${code}: ${brief(ra.text)}`);
  const reads = ra.text.split("read: DASHBOARD").length - 1;
  assert.ok(reads >= 1 && reads < 6, `A's script logged ${reads} reads of its page: ${brief(ra.text)}`);
  assert.ok(!ra.text.includes("ELSEWHERE"), `A's script read the other page: ${brief(ra.text)}`);
  assert.equal(ra.text.split("read: ").length - 1, reads, `A's script read something else: ${brief(ra.text)}`);
  assert.equal(rb.error, undefined, `B's script: ${brief(rb.error)}`);
  const report = rb.json?.result;
  assert.ok(report?.length === 6 && report.every((text) => text.includes(REPORT)), `B's script read: ${brief(rb.text)}`);
  await after?.(A);
  return `A stopped with ${code} after ${reads} reads of its own page, B read its report 6 times`;
}

// Runs each flow in a tab of the session's that is in front: [page, what the
// session clicks, what it waits for]. Was the move taken for the user's?
async function inFront(w, A, flows) {
  const taken = {};
  for (const [name, [path, id, text]] of Object.entries(flows)) {
    await A.call("extract_text"); // what the last flow left untold
    const tabId = await A.open(`${w.base}${path}`);
    await w.driver.extension(`chrome.tabs.update(${tabId}, { active: true }).then(() => 1)`);
    const click = id ? `await autodom.click({selector:"#${id}"});` : "";
    const run = await A.call("run_code", { code: `${click} await autodom.wait_for_text({text:"${text}",timeout:16000}); return (await autodom.extract_text({})).text;` }, { timeout: 30000 });
    taken[name] = /TAB_NAVIGATED/.test(run.text);
    assert.ok(taken[name] || run.json?.result?.includes(text), `${name}: ${brief(run.text)}`);
  }
  return taken;
}

// What the middle of a screenshot looks like, decoded in the extension page.
async function colourOf(w, image) {
  const rgb = await w.driver.extension(`(async () => {
    const bytes = Uint8Array.from(atob(${JSON.stringify(image.data)}), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: ${JSON.stringify(image.mimeType)} }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d");
    context.drawImage(bitmap, 0, 0);
    return [...context.getImageData(bitmap.width >> 1, bitmap.height >> 1, 1, 1).data].slice(0, 3);
  })()`);
  // JPEG is not exact.
  return Object.keys(COLOURS).find((m) => COLOURS[m].every((v, i) => Math.abs(v - rgb[i]) < 40)) ?? `rgb(${rgb})`;
}

// The user opens a page from or in a tab of the session's that is in front, with
// real input. finish_session must leave that page open.
const usersPage = (expected, act, { wait = 1500 } = {}) => ({
  expected: `${expected}: finish_session leaves the page the user opened`,
  async run(w) {
    const A = new Conversation(await w.start(), "users page");
    await A.open(`${w.base}/p`);
    await A.must("extract_text");
    await w.front(A.tabId);
    await sleep(3400);
    await act(w, A);
    await sleep(wait);
    // A hidden tab's timers run late, on a busy machine later still.
    for (let i = 0; i < 80 && !(await w.driver.page("/dashboard?user").exists()); i++) await sleep(100);
    assert.equal(await w.driver.page("/dashboard?user").exists(), true, "the user's page did not open");
    const { text } = await A.call("finish_session");
    assert.equal(await w.driver.page("/dashboard?user").exists(), true, `finish_session closed it: ${brief(text)}`);
  },
});

const CASES = {
  "user-link": usersPage("a click on a link", (w) => w.driver.press("/p", "link")),
  "user-new-window": usersPage("a shift-click, into a new window", (w) => w.driver.press("/p", "link", { modifiers: 8 })),
  "user-new-tab": usersPage("a click with the command key, into a new tab", (w) => w.driver.press("/p", "link", { modifiers: process.platform === "darwin" ? 4 : 2 })),
  "user-popup": usersPage("a button that opens a popup", (w) => w.driver.press("/p", "pop")),
  "user-replace": usersPage("a button that calls location.replace()", (w) => w.driver.press("/p", "repl")),
  "user-looks-away": usersPage("a button that moves on after 1.5 s, and another tab in front by then", async (w) => {
    const other = await w.driver.extension(`chrome.tabs.query({}).then((all) => all.find((t) => t.url === "about:blank").id)`);
    await w.driver.press("/p", "late");
    await w.front(other);
  }, { wait: 3000 }),
  "user-in-child": usersPage("a link in a tab the agent's click opened and the agent never looked at", async (w, A) => {
    await A.must("click", { selector: "#blank" });
    await sleep(3600);
    await w.front(await w.driver.extension(`chrome.tabs.query({}).then((all) => all.find((t) => t.url.includes("?child")).id)`));
    await sleep(600);
    await w.driver.press("/p?child", "link");
  }),
  "user-types": usersPage("an address typed while the agent's navigate still loads", async (w, A) => {
    const loading = background(A.call("navigate", { url: `${w.base}/hang` }, { timeout: 30000 }));
    await sleep(1500);
    await w.driver.type("/p", `${w.base}/dashboard?user`);
    assert.ok((await loading).text.includes("TAB_NAVIGATED"), "navigate did not say what happened");
    // It has no tab now, and does not come back to the user's.
    await A.call("extract_text");
  }),
  "user-takeover": usersPage("a link followed after taking the tab over, and another tab in front at the end", async (w, A) => {
    await w.driver.extension(`chrome.scripting.executeScript({ target: { tabId: ${A.tabId} }, func: () => chrome.runtime.sendMessage({ type: "AUTODOM_TAKEOVER", on: true }) }).then(() => 1)`);
    await w.driver.press("/p", "link");
    await sleep(500);
    await w.front(await w.driver.extension(`chrome.tabs.query({}).then((all) => all.find((t) => t.url === "about:blank").id)`));
  }),
  "user-takeover-reload": usersPage("a link followed after taking the tab over, then a reload of the extension", async (w, A) => {
    await w.driver.extension(`chrome.scripting.executeScript({ target: { tabId: ${A.tabId} }, func: () => chrome.runtime.sendMessage({ type: "AUTODOM_TAKEOVER", on: true }) }).then(() => 1)`);
    await w.driver.press("/p", "link");
    await sleep(600);
    await w.driver.reloadExtension();
    await sleep(1500);
    await A.client.waitForExtension(15000);
  }),
  "user-recording-stop": usersPage("a link followed while showing a workflow, then the worker stops", async (w, A) => {
    await A.must("use_tool", { name: "workflow_record_start", args: {} });
    await w.driver.press("/p", "link");
    await sleep(1000);
    await w.driver.stopWorker();
    await w.driver.extension(`chrome.runtime.sendMessage({ type: "GET_STATUS" }).then(() => 1, () => 1)`);
    await sleep(500);
    await A.client.waitForExtension(15000);
  }),
  "user-in-lent-tab": {
    expected: "a link followed in a tab the user lent, while the agent's page script runs: the call is answered at once, finish_session too, and the tab is given back",
    async run(w) {
      const A = new Conversation(await w.start(), "lent");
      await A.open(`${w.base}/flows`);
      const lent = await w.driver.extension(`chrome.tabs.create({ url: ${JSON.stringify(`${w.base}/p?lent`)}, active: true }).then((t) => t.id)`);
      await A.must("pin_tab", { tabId: lent });
      await sleep(3400);
      const began = Date.now();
      const script = background(A.call("use_tool", { name: "execute_async_script", args: { script: "await new Promise((r) => setTimeout(r, 6000)); return 1" } }, { timeout: 60000 }));
      await sleep(1500);
      await w.driver.press("/p?lent", "link");
      const { text } = await script;
      assert.ok(text.includes("TAB_NAVIGATED"), brief(text));
      await A.must("extract_text");
      const { json } = await A.must("finish_session");
      assert.deepEqual(json.restored, [lent]);
      assert.ok(Date.now() - began < 12000, `${Date.now() - began} ms for the two`);
      assert.equal(await w.driver.page("/dashboard?user").exists(), true);
    },
  },
  "user-while-looking": usersPage("a link followed while the agent's click and typing look for what is not there", async (w, A) => {
    const typing = background(A.call("type_text", { selector: "#missing", text: "x" }));
    await sleep(350);
    await w.driver.press("/p", "link");
    const { text } = await typing;
    assert.ok(text.includes("TAB_NAVIGATED"), `type_text did not say what happened: ${brief(text)}`);
  }),
  "user-while-scripting": usersPage("a link followed while the agent's page script runs for 6 s", async (w, A) => {
    const began = Date.now();
    const script = background(A.call("use_tool", { name: "execute_async_script", args: { script: "await new Promise((r) => setTimeout(r, 6000)); return 1" } }, { timeout: 60000 }));
    await sleep(1500);
    await w.driver.press("/p", "link");
    const { text } = await script;
    assert.ok(text.includes("TAB_NAVIGATED"), `the script's call did not say what happened: ${brief(text)}`);
    assert.ok(Date.now() - began < 9000, `answered only after ${Date.now() - began} ms`);
  }),
  "user-while-waiting": usersPage("a click while the agent waits for a new tab", async (w, A) => {
    const waiting = background(A.call("wait_for_new_tab", { timeout: 5000 }, { timeout: 30000 }));
    await sleep(2500);
    await w.driver.press("/p", "link");
    const { text } = await waiting;
    assert.ok(text.includes("TAB_NAVIGATED"), `the wait did not say what happened: ${brief(text)}`);
  }),

  collision: {
    expected: "one process: A and B get different tabs, A's script leaves B's page alone, B finishing leaves A working",
    async run(w) {
      const app = await w.start();
      await sideBySide(w, new Conversation(app, "dashboard"), new Conversation(app, "report 42"));
    },
  },

  control: {
    expected: "one process each: separate tabs, no cross-talk, B finishing leaves A working",
    async run(w) {
      const first = await w.start();
      const second = await w.connect();
      await sideBySide(w, new Conversation(first, "dashboard"), new Conversation(second, "report 42"));
    },
  },

  mixed: {
    expected: "three conversations on one process, all tools at once: every result shows the caller's own page only",
    async run(w) {
      const app = await w.start();
      const all = Object.keys(COLOURS).map((marker) => Object.assign(new Conversation(app, marker.slice(7)), { marker }));
      for (const c of all) await c.open(`${w.base}/marker?m=${c.marker}`);
      assert.equal(new Set(all.map((c) => c.tabId)).size, 3, `the conversations share tabs: ${all.map((c) => c.tabId)}`);
      const slow = { timeout: 30000 };
      await Promise.all(
        all.map(async (c) => {
          const calls = [
            ["run_code", { code: "return (await autodom.extract_text({})).text;" }],
            ["use_tool", { name: "get_page_info", args: {} }],
            ["batch_actions", { actions: [{ tool: "extract_text", params: {} }] }],
            ["take_screenshot", {}],
            ["switch_tab", { tabId: c.tabId }],
            ["list_tabs", {}],
            ["extract_text", {}],
          ];
          const replies = await Promise.all(calls.map(([name, args]) => c.call(name, args, slow)));
          for (const [i, [name]] of calls.entries()) {
            const { text, images, error } = replies[i];
            assert.equal(error, undefined, `${c.task}: ${name}: ${brief(error)}`);
            const other = Object.keys(COLOURS).find((m) => m !== c.marker && text.includes(m));
            assert.equal(other, undefined, `${c.task}: ${name} shows ${other}: ${brief(text)}`);
            if (name === "take_screenshot") {
              assert.equal(images.length, 1, `${c.task}: take_screenshot gave no image: ${brief(text)}`);
              assert.equal(await colourOf(w, images[0]), c.marker, `${c.task}: the screenshot shows another page`);
            } else {
              assert.ok(text.includes(c.marker), `${c.task}: ${name} does not show ${c.marker}: ${brief(text)}`);
            }
          }
        }),
      );
    },
  },

  "same-label": {
    expected: "same URL and same task twice: different tabs in different tab groups",
    async run(w) {
      const app = await w.start();
      const A = new Conversation(app, "report");
      const B = new Conversation(app, "report");
      await A.open(`${w.base}/reports#/report/42`);
      await B.open(`${w.base}/reports#/report/42`);
      assert.notEqual(A.tabId, B.tabId, "both conversations were given the same tab");
      const groups = await w.driver.extension(`Promise.all([${A.tabId}, ${B.tabId}].map(async (id) => (await chrome.tabs.get(id)).groupId))`);
      assert.ok(groups.every((id) => id >= 0) && groups[0] !== groups[1], `tab group ids: ${groups}`);
      return `tabs ${A.tabId} and ${B.tabId} in groups ${groups}`;
    },
  },

  "foreign-tab-id": {
    expected: "A names B's tab in switch_tab, close_tab and pin_tab, also through use_tool and run_code: TAB_IN_USE and nothing about B. A tab of the user's only pin_tab takes, and finish_session leaves it open",
    async run(w) {
      const app = await w.start();
      const A = new Conversation(app, "alpha");
      const B = new Conversation(app, "bravo");
      await A.open(`${w.base}/marker?m=MARKER-alpha`);
      await B.open(`${w.base}/marker?m=MARKER-bravo`);
      const silentAboutB = (text, where) => {
        for (const secret of [B.session, "MARKER-bravo"]) assert.ok(!text.includes(secret), `${where} says ${secret}: ${brief(text)}`);
      };
      const args = { tabId: B.tabId };
      for (const tool of ["switch_tab", "close_tab", "pin_tab"]) {
        for (const [how, name, params] of [
          ["directly", tool, args],
          ["through use_tool", "use_tool", { name: tool, args }],
          ["through run_code", "run_code", { code: `return await autodom.${tool}(${JSON.stringify(args)});` }],
          ["in a caught run_code call", "run_code", { code: `try { return await autodom.${tool}(${JSON.stringify(args)}); } catch (e) { return String(e && e.message || e); }` }],
        ]) {
          const { text } = await A.call(name, params);
          assert.ok(text.includes("TAB_IN_USE"), `${tool} ${how}: ${brief(text)}`);
          silentAboutB(text, `${tool} ${how}`);
        }
      }
      const all = await A.must("list_tabs", { all: true });
      silentAboutB(all.text, "list_tabs {all:true}");
      assert.equal(all.json.inUseByOtherSessions, 1, brief(all.text));
      silentAboutB((await A.must("list_popups")).text, "list_popups");
      await A.assertStillOn("MARKER-alpha", "after naming B's tab");
      await B.assertStillOn("MARKER-bravo", "after A named its tab");

      const user = await w.driver.extension(`chrome.tabs.create({ url: ${JSON.stringify(`${w.base}/elsewhere?user`)}, active: false }).then((t) => t.id)`);
      const refused = await A.call("switch_tab", { tabId: user });
      assert.ok(refused.text.includes(`pin_tab {tabId:${user}}`), `switch_tab to the user's tab: ${brief(refused.text)}`);
      await A.must("pin_tab", { tabId: user });
      assert.ok((await A.must("extract_text")).text.includes("ELSEWHERE"), "pin_tab did not take the user's tab");
      await A.must("finish_session");
      const left = await w.driver.extension(`chrome.tabs.get(${user}).then((t) => ({ url: t.url, groupId: t.groupId }))`);
      assert.deepEqual(left, { url: `${w.base}/elsewhere?user`, groupId: -1 }, "the user's tab after finish_session");
      assert.equal(await w.driver.page("MARKER-alpha").exists(), false, "A's own tab is still open");
      await B.assertStillOn("MARKER-bravo", "after A finished");
    },
  },

  "foreign-nav": {
    expected: "A's tab is navigated from outside: A's script stops with TAB_NAVIGATED, B's completes",
    run: (w) => interfered(w, { code: "TAB_NAVIGATED", act: (id) => `chrome.tabs.update(${id}, { url: ${JSON.stringify(`${w.base}/elsewhere`)} }).then(() => 1)` }),
  },

  "parallel-clicks": {
    expected: "A's script sends many clicks at once and its tab is navigated from outside meanwhile: the script stops, and no click reaches the other page",
    async run(w) {
      const A = new Conversation(await w.start(), "dashboard");
      await A.open(`${w.base}/dashboard`);
      await sleep(3500);
      const clicks = `await Promise.all(Array.from({length:40},()=>autodom.click({selector:"#go"}))).catch(()=>{}); await autodom.click({selector:"#go"}); return "went on";`;
      const running = background(A.call("run_code", { code: clicks }, { timeout: 30000 }));
      for (let i = 0; i < 100 && !(await w.driver.page("/dashboard").eval("window.clicks")); i++) await sleep(20);
      await w.driver.extension(`chrome.tabs.update(${A.tabId}, { url: ${JSON.stringify(`${w.base}/elsewhere`)} }).then(() => 1)`);
      const run = await running;
      assert.ok(run.json?.stopped?.reason.startsWith("TAB_NAVIGATED"), `the script: ${brief(run.text)}`);
      await sleep(1500);
      const reached = (await w.driver.page("/elsewhere").eval("window.clicks")) ?? 0;
      assert.equal(reached, 0, `${reached} clicks reached the other page: ${brief(run.text)}`);
      await A.must("navigate", { url: `${w.base}/dashboard?new` });
      await A.must("click", { selector: "#go" });
      assert.equal((await w.driver.page("/elsewhere").eval("window.clicks")) ?? 0, 0, "it did not go on in a tab of its own");
      return `stopped, no click on the other page`;
    },
  },

  "own-pages": {
    expected: "pages that move on by themselves in the background do not stop a script: a late login redirect, a slow form post, a late pushState, a page that does not load",
    async run(w) {
      const A = new Conversation(await w.start(), "flows");
      await A.open(`${w.base}/flows`);
      const flow = (id, text) => `await autodom.navigate({url:"${w.base}/flows"}); await autodom.click({selector:"#${id}"}); await autodom.wait_for_text({text:"${text}",timeout:14000}); out.push((await autodom.extract_text({})).text);`;
      for (const [id, text] of [["login", "ANSWERED"], ["post", "ANSWERED"], ["push", "PUSHED"]]) {
        const run = await A.call("run_code", { code: `const out=[]; ${flow(id, text)} await autodom.extract_text({}); return out;` }, { timeout: 30000 });
        assert.ok(run.json?.ok && run.json.result[0].includes(text), `${id}: ${brief(run.text)}`);
      }
      // A page that does not load is the session's too when it asked for it.
      const dead = `http://127.0.0.1:${await freePort()}/dead`;
      for (const go of [`autodom.navigate({url:"${dead}",timeout:3000})`, `(async()=>{await autodom.navigate({url:"${w.base}/flows"}); await page.eval((url)=>{const a=document.body.appendChild(document.createElement("a"));a.id="dead";a.href=url;a.textContent="Dead"}, "${dead}"); await autodom.click({selector:"#dead"});})()`]) {
        const run = await A.call("run_code", { code: `await ${go}.catch(()=>{}); await sleep(3700); await autodom.get_page_info({}).catch(()=>{}); await autodom.navigate({action:"reload",timeout:2000}).catch(()=>{}); return "went on";` }, { timeout: 30000 });
        assert.equal(run.json?.result, "went on", `${go.slice(0, 40)}: ${brief(run.text)}`);
      }
    },
  },

  "user-page": {
    expected: "the user opens a page in one of two tabs of a session: no call of the agent's changes or closes it, the agent goes on in a new tab, and after finish_session or an idle end only that page is still there, outside the group",
    async run(w) {
      // Sessions of this server end after 3 s without a call, at the next sweep (30 s).
      const app = await w.start({ AUTODOM_ISOLATION_IDLE_MS: "3000" });
      const mine = `${w.base}/elsewhere?mine`;
      const look = (id) => w.driver.extension(`chrome.tabs.get(${id}).then((t) => ({ url: t.url, groupId: t.groupId }), () => null)`);
      const opened = async (c) => {
        await c.open(`${w.base}/dashboard?${c.task}`);
        const other = (await c.must("open_new_tab", { url: `${w.base}/flows?${c.task}` })).json.tabId;
        await c.must("switch_tab", { tabId: c.tabId });
        await c.must("extract_text");
        await sleep(3200); // no longer the result of what the agent did
        await w.driver.extension(`chrome.tabs.update(${c.tabId}, { url: ${JSON.stringify(mine)} }).then(() => 1)`);
        return other;
      };
      const A = new Conversation(app, "alpha");
      const keepAlive = setInterval(() => void A.call("get_pinned_tab").catch(() => {}), 1000);
      try {
        const other = await opened(A);
        await sleep(300);
        assert.deepEqual(await look(A.tabId), { url: mine, groupId: -1 }, "at once, before any call");
        const first = await A.call("navigate", { url: `${w.base}/dashboard?again` });
        assert.ok(first.text.includes("TAB_NAVIGATED") && first.text.includes("the user opened"), `navigate: ${brief(first.text)}`);
        for (const [name, args] of [["close_tab", { tabId: A.tabId, force: true }], ["use_tool", { name: "browser_tabs", args: { action: "close", tabId: A.tabId } }], ["run_code", { code: `try { await autodom.close_tab({tabId:${A.tabId},force:true}) } catch (e) { return e.message }` }]]) {
          assert.ok((await A.call(name, args)).text.includes("TAB_IN_USE"), name);
        }
        assert.ok((await A.call("click", { selector: "#go" })).error, "click had no tab");
        const next = await A.must("navigate", { url: `${w.base}/dashboard?next` });
        assert.notEqual(next.json?.tabId, A.tabId);
        assert.equal(await w.driver.page("/elsewhere?mine").eval("window.clicks ?? 0"), 0);
        await A.must("finish_session");
        assert.deepEqual([await look(A.tabId), await look(other), await look(next.json.tabId)], [{ url: mine, groupId: -1 }, null, null], "after finish_session");
      } finally {
        clearInterval(keepAlive);
      }
      const B = new Conversation(app, "bravo");
      const other = await opened(B);
      for (let i = 0; i < 80 && (await look(other)); i++) await sleep(500);
      assert.deepEqual([await look(B.tabId), await look(other)], [{ url: mine, groupId: -1 }, null], "after the idle end");
    },
  },

  "visible-user": {
    expected: "in a tab in front, a page the user opens with real input is theirs, whatever they use",
    async run(w) {
      const A = new Conversation(await w.start(), "flows");
      const taken = {};
      for (const [name, path, act] of [
        ["clicks a link", "/flows", (p) => w.driver.press(p, "link")],
        ["presses Enter on a link", "/flows", (p) => w.driver.press(p, "link", { key: "Enter" })],
        ["clicks a button of an app", "/flows", (p) => w.driver.press(p, "route")],
        ["logs in, 4 s until it moves on", "/flows", (p) => w.driver.press(p, "login")],
        // The driver of Firefox does not reach into a frame of another process.
        ...(options.browser === "firefox" ? [] : [["clicks in a frame of another site", "/framed", (p) => w.driver.press(p, "frame")]]),
      ]) {
        await A.call("extract_text");
        const tabId = await A.open(`${w.base}${path}`);
        await w.driver.extension(`chrome.tabs.update(${tabId}, { active: true }).then(() => 1)`);
        await sleep(3300);
        await act(path);
        for (let i = 0; i < 24 && !taken[name]; i++) {
          await sleep(500);
          taken[name] = (await w.driver.extension(`chrome.tabs.get(${tabId}).then((t) => t.groupId)`)) === -1;
        }
        // The next flow has a page of the same name.
        await w.driver.extension(`chrome.tabs.update(${tabId}, { url: "about:blank" }).then(() => 1)`);
      }
      assert.deepEqual(Object.values(taken), Object.values(taken).map(() => true), JSON.stringify(taken));
      return JSON.stringify(taken);
    },
  },

  "visible-own": {
    expected: "in a tab in front, what the page does by itself is not taken for the user's",
    async run(w) {
      const A = new Conversation(await w.start(), "flows");
      const taken = await inFront(w, A, {
        "login redirect after 4 s": ["/flows", "login", "ANSWERED"],
        "login redirect after 8 s": ["/flows", "login8", "ANSWERED"],
        "app route after a slow request": ["/flows", "spa", "SPA"],
        "form answered after 4.5 s": ["/flows", "post", "ANSWERED"],
        "meta refresh after 5 s": ["/meta", null, "DASHBOARD"],
        "page polls and moves on": ["/poll", null, "DASHBOARD"],
        "4 s after the click, over a page that hops on at once": ["/p", "hop", "DASHBOARD"],
        "4 s after the click, to a page that takes 4.5 s": ["/p", "crawl", "ANSWERED"],
      });
      assert.deepEqual(Object.values(taken), Object.values(taken).map(() => false), JSON.stringify(taken));
      return JSON.stringify(taken);
    },
  },

  "touched-before": {
    expected: "what the user did on a page before the agent left it, or their reload of it, does not make the agent's next page theirs",
    async run(w) {
      const A = new Conversation(await w.start(), "touched");
      const owns = async (when) => {
        assert.equal((await A.call("extract_text")).error, undefined, when);
        assert.equal((await A.must("get_pinned_tab")).json.tabId, A.tabId, when);
      };
      await A.open(`${w.base}/p`);
      await w.front(A.tabId);
      for (const path of ["/spaload", "/hop"]) {
        await w.driver.press("/p", "h");
        await sleep(1000);
        await A.must("navigate", { url: `${w.base}${path}` });
        await sleep(800);
        await owns(path);
        await A.must("navigate", { url: `${w.base}/p` });
      }
      await A.must("navigate", { url: `${w.base}/spaload` });
      await sleep(3500);
      await w.driver.extension(`chrome.tabs.reload(${A.tabId}).then(() => 1)`);
      await sleep(1500);
      assert.ok((await A.call("extract_text")).text.includes("reloaded"), "the reload was not told");
      await owns("after the user's reload");
      await A.must("finish_session");
      assert.equal(await w.driver.page("/spaload").exists(), false, "its own tab was left open");
    },
  },

  "tab-closed": {
    expected: "A's tab is closed from outside: A's script stops with TAB_CLOSED, B's completes",
    run: (w) => interfered(w, { code: "TAB_CLOSED", act: (id) => `chrome.tabs.remove(${id}).then(() => 1)` }),
  },

  "tab-moved": {
    expected: "A's tab is taken out of its tab group: A's script stops with TAB_MOVED, B's completes, and the tab stays open when A finishes",
    async run(w) {
      let tabId;
      const actual = await interfered(w, { code: "TAB_MOVED", act: (id) => `chrome.tabs.ungroup(${(tabId = id)}).then(() => 1)`, after: (A) => A.must("finish_session") });
      assert.equal(await w.driver.extension(`chrome.tabs.get(${tabId}).then((t) => t.groupId)`), -1, "the tab the user took");
      return actual;
    },
  },

  finish: {
    expected: "finish_session closes only the caller's tab; the others keep their pages and their running script",
    async run(w) {
      const app = await w.start();
      const all = Object.keys(COLOURS).map((marker) => Object.assign(new Conversation(app, marker.slice(7)), { marker }));
      for (const c of all) await c.open(`${w.base}/marker?m=${c.marker}`);
      const [A, B, C] = all;
      assert.equal(new Set(all.map((c) => c.tabId)).size, 3, `the conversations share tabs: ${all.map((c) => c.tabId)}`);
      const running = background(A.call("run_code", { code: reading(4) }, { timeout: 30000 }));
      await sleep(500);
      await B.must("finish_session");
      const run = await running;
      assert.equal(run.error, undefined, `A's script: ${brief(run.error)}`);
      const seen = run.json?.result;
      assert.ok(seen?.length === 4 && seen.every((text) => text.includes(A.marker)), `A's script read: ${brief(run.text)}`);
      assert.equal(await w.driver.page(B.marker).exists(), false, "B's tab is still open");
      for (const c of [A, C]) await c.assertStillOn(c.marker, "after B finished");
    },
  },

  "finish-popup": {
    expected: "finish_session with an open popup closes the popup and leaves the user the tabs they had",
    async run(w) {
      const app = await w.start();
      const A = new Conversation(app, "alpha");
      // Not the page this very question is asked from.
      const openTabs = () => w.driver.extension(`chrome.tabs.query({}).then((all) => all.filter((t) => !(t.pendingUrl || t.url).includes("-extension://")).map((t) => t.id))`);
      const before = await openTabs();
      await A.open(`${w.base}/opener`);
      await w.driver.page("/opener").userClick("open");
      for (let i = 0; i < 40 && !(await w.driver.page("MARKER-charlie").exists()); i++) await sleep(100);
      const { json } = await A.must("list_popups", { popupsOnly: true });
      assert.equal(json.popupCount, 1, `no popup of its own: ${brief(json)}`);
      await A.must("finish_session");
      assert.equal(await w.driver.page("MARKER-charlie").exists(), false, "the popup is still open");
      assert.deepEqual(await openTabs(), before, "the user's tabs");
    },
  },

  "asks-to-leave": {
    browsers: ["chrome"], // in Firefox only the user can answer that question; see finish_session in cases.mjs
    expected: "A's page asks before it is left: finish_session closes A's other tab, leaves this one to the user with its question open and no debugger, and B finishes at once",
    async run(w) {
      const app = await w.start();
      const A = new Conversation(app, "alpha");
      const B = new Conversation(app, "bravo");
      const asking = await A.open(`${w.base}/ask`);
      await w.driver.page("/ask").userClick("touch");
      await A.must("click", { selector: "#touch" });
      // While the session goes on, the agent answers.
      const refused = await A.call("close_tab", { tabId: asking });
      assert.match(String(refused.error), /asks before it is left/);
      await A.must("handle_dialog", { action: "dismiss" });
      await A.assertStillOn("ASK", "after staying");
      await A.must("open_new_tab", { url: `${w.base}/marker?m=MARKER-alpha` });
      await B.open(`${w.base}/marker?m=MARKER-bravo`);
      const a = background(A.call("finish_session", {}, { timeout: 15000 }));
      await sleep(300);
      const from = Date.now();
      await B.must("finish_session", {}, { timeout: 15000 });
      const waited = Date.now() - from;
      assert.ok(waited < 6000, `B waited ${waited} ms`);
      const ended = await a;
      assert.match(String(ended.error), /^The session has ended\. Tab \d+ is still open and was left to the user/);
      assert.deepEqual(ended.json.left, [asking]);
      for (const marker of ["MARKER-alpha", "MARKER-bravo"]) assert.equal(await w.driver.page(marker).exists(), false, `${marker} is still open`);
      const now = await w.driver.extension(`Promise.all([chrome.tabs.get(${asking}), chrome.debugger.getTargets()]).then(([t, all]) => ({ url: t.url, groupId: t.groupId, attached: all.some((x) => x.tabId === t.id && x.attached) }))`);
      assert.deepEqual(now, { url: `${w.base}/ask`, groupId: -1, attached: false }, "the tab that asks");
      // Nobody answered: a page behind an open question runs nothing.
      await assert.rejects(w.driver.page("/ask").eval("1", { timeout: 1500 }), /no answer/, "the question is gone");
      const later = await A.call("list_tabs");
      assert.ok(later.text.includes("SESSION_UNKNOWN"), `A's session goes on: ${brief(later.text)}`);
      return `B waited ${waited} ms`;
    },
  },

  "ext-reload": {
    expected: "extension reloaded: both sessions go on with the same id, on the same tabs",
    async run(w) {
      const app = await w.start();
      const A = new Conversation(app, "alpha");
      const B = new Conversation(app, "bravo");
      await A.open(`${w.base}/marker?m=MARKER-alpha`);
      await B.open(`${w.base}/marker?m=MARKER-bravo`);
      await w.driver.reloadExtension();
      await sleep(1500);
      await app.waitForExtension(15000);
      for (const c of [A, B]) await c.assertStillOn(`MARKER-${c.task}`, "after the reload");
      await A.must("finish_session");
      assert.equal(await w.driver.page("MARKER-alpha").exists(), false, "A's tab is still open");
      await B.assertStillOn("MARKER-bravo", "after A finished");
    },
  },

  revoke: {
    expected: "autodom revoke: every link closes, and both sessions go on with the same id, on the same tabs",
    async run(w) {
      const app = await w.start();
      const other = await w.connect();
      const A = new Conversation(app, "alpha");
      const B = new Conversation(other, "bravo");
      await A.open(`${w.base}/marker?m=MARKER-alpha`);
      await B.open(`${w.base}/marker?m=MARKER-bravo`);
      const said = w.revoke();
      assert.match(said, /1 browser and 1 program/);
      for (const c of [A, B]) await c.assertStillOn(`MARKER-${c.task}`, "after the revoke");
    },
  },

  "worker-stop": {
    expected: "the extension's worker stopped: both sessions go on with the same id, on the same tabs",
    async run(w) {
      const app = await w.start();
      const A = new Conversation(app, "alpha");
      const B = new Conversation(app, "bravo");
      await A.open(`${w.base}/marker?m=MARKER-alpha`);
      await B.open(`${w.base}/marker?m=MARKER-bravo`);
      await w.driver.stopWorker();
      await w.driver.extension("chrome.runtime.sendMessage({ type: 'GET_STATUS' }).then(() => 1, () => 1)"); // wakes it
      await sleep(500);
      await app.waitForExtension(15000);
      for (const c of [A, B]) await c.assertStillOn(`MARKER-${c.task}`, "after the worker stopped");
    },
  },

  "browser-start": {
    expected: "browser started again: the old session is over and says why, a new one works",
    async run(w) {
      const app = await w.start();
      const A = new Conversation(app, "alpha");
      await A.open(`${w.base}/marker?m=MARKER-alpha`);
      await w.driver.restart();
      await app.waitForExtension(20000);
      const { text } = await A.call("extract_text");
      assert.ok(/SESSION_UNKNOWN|browser_closed|the session is over/.test(text), `the old id: ${brief(text)}`);
      const again = new Conversation(app, "bravo");
      await again.open(`${w.base}/marker?m=MARKER-bravo`);
      await again.assertStillOn("MARKER-bravo", "in the new browser");
      return brief(text);
    },
  },

  "server-exit": {
    expected: "server process restarted: a new process takes the old session id and finds the same tab",
    async run(w) {
      await w.start(); // holds the port while the conversation's process is replaced
      const before = await w.connect();
      const A = new Conversation(before, "alpha");
      await A.open(`${w.base}/marker?m=MARKER-alpha`);
      await before.close();
      await sleep(1500);
      assert.equal(await w.driver.page("MARKER-alpha").exists(), true, "the tab was closed when its server exited");
      A.client = await w.connect();
      await A.assertStillOn("MARKER-alpha", "after the restart");
    },
  },

  downloads: {
    expected: "each session is told of the files its own pages gave, however they were made; of the others only how many",
    async run(w) {
      const app = await w.start();
      const A = new Conversation(app, "alpha");
      const B = new Conversation(app, "bravo");
      await A.open(`${w.base}/files?m=alpha`);
      // Two pages of one origin: nobody can say whose a file is that a page made itself.
      await B.open(`${w.base}/files?m=bravo`);
      const names = (json) => json.downloads.map((d) => d.filename.split("/").at(-1)).sort();
      for (const c of [A, B]) {
        for (const id of ["sent", "marked", "apart"]) {
          const waiting = background(c.call("wait_for_download", { waitForComplete: true, timeout: 8000 }));
          await sleep(300);
          await w.driver.page(`/files?m=${c.task}`).userClick(id);
          const { json } = await waiting;
          assert.ok(json?.filename?.endsWith(`${c.task}-${id}.csv`), `${c.task} ${id}: ${brief(json)}`);
        }
      }
      for (const [c, others] of [[A, 3], [B, 3]]) {
        const { json } = await c.must("list_downloads");
        assert.deepEqual(names(json), ["apart", "marked", "sent"].map((id) => `${c.task}-${id}.csv`));
        assert.equal(json.otherDownloads, others);
      }
      await B.must("finish_session");
      await w.driver.page("/files?m=alpha").userClick("made");
      await sleep(1000);
      const { json } = await A.must("list_downloads");
      assert.ok(names(json).includes("alpha-made.csv"), `the file A's page made: ${brief(json)}`);
    },
  },

  confirm: {
    expected: "confirm mode: B can neither cancel nor confirm A's held call; A can, once the user approved it in the side panel",
    async run(w) {
      const app = await w.start({ AUTODOM_CONFIRM_MODE: "true" });
      const A = new Conversation(app, "dashboard");
      const B = new Conversation(app, "report 42");
      const held = await A.call("navigate", { url: `${w.base}/dashboard?held` });
      const confirmId = held.json?.confirmId;
      assert.ok(confirmId !== undefined, `A's navigate was not held: ${brief(held.text)}`);
      await B.call("list_tabs");
      // Where sessions are issued, B needs one of its own: without any, its
      // attempts below would be turned away for that and prove nothing.
      if (A.session) assert.ok(B.session && B.session !== A.session, `B's session is ${B.session}, A's is ${A.session}`);
      for (const tool of ["cancel_action", "confirm_action"]) {
        const reply = await B.call(tool, { confirmId });
        assert.ok(reply.error !== undefined, `B's ${tool} of A's call was accepted: ${brief(reply.text)}`);
      }
      assert.equal(await w.driver.page("/dashboard?held").exists(), false, "A's held call ran before A confirmed it");
      assert.ok((await A.call("confirm_action", { confirmId }, { timeout: 40000 })).json?.waitingForUser, "A's own confirm_action approved it");
      assert.equal(await w.driver.page("/dashboard?held").exists(), false, "A's held call ran before the user approved it");
      const list = async () => (await w.driver.panel({ type: "APPROVALS_LIST" })).approvals;
      const [request, ...more] = await list();
      assert.deepEqual([request.confirmId, request.label, more.length], [confirmId, A.task, 0], brief(request));
      assert.equal((await w.driver.panel({ type: "APPROVAL_DECIDE", clientId: request.clientId, confirmId, approved: true })).ok, true);
      assert.ok((await B.call("confirm_action", { confirmId })).error !== undefined, "B ran the call the user approved for A");
      await A.must("confirm_action", { confirmId });
      assert.equal(await w.driver.page("/dashboard?held").exists(), true, "A's confirmed call did not run");
    },
  },

  opener: {
    expected: "a page in the background opens tabs while another session's tab, or the user's, is in front: each joins the session whose page opened it, and one of the user's page joins none",
    async run(w) {
      const app = await w.start();
      const [A, B] = [new Conversation(app, "in front"), new Conversation(app, "opens")];
      await A.open(`${w.base}/dashboard?front`);
      await B.open(`${w.base}/opens?by=B`);
      const blank = await w.driver.extension(`chrome.tabs.query({}).then((all) => all.find((t) => t.url === "about:blank").id)`);
      await w.driver.extension(`chrome.tabs.create({ url: ${JSON.stringify(`${w.base}/opens?by=user`)}, active: false }).then(() => 1)`);
      await sleep(3500); // nothing any session did explains what comes now
      const has = async (session, url) => (await session.must("list_tabs")).json.tabs.some((tab) => tab.url.includes(url));
      const wrong = [];
      const n = { B: 0, user: 0 };
      for (const [front, tabId] of [["A's tab", A.tabId], ["the user's tab", blank]]) {
        for (const by of ["B", "user"]) {
          for (const how of ["script", "blank"]) {
            await w.front(tabId);
            await sleep(200);
            await w.driver.page(`/opens?by=${by}`).userClick(how);
            const url = `/opened?${how}-${by}-${++n[by]}`;
            for (let i = 0; i < 30 && !(await w.driver.page(url).exists()); i++) await sleep(100);
            assert.equal(await w.driver.page(url).exists(), true, `${url} did not open`);
            await sleep(700);
            const [a, b] = [await has(A, url), await has(B, url)];
            const [group] = await w.driver.extension(`Promise.all([${JSON.stringify(url)}, "/opens?by=B"].map(async (u) => (await chrome.tabs.query({})).find((t) => t.url.endsWith(u)).groupId)).then(([one, theirs]) => [one === -1 ? "none" : one === theirs ? "B's" : "another's"])`);
            if (group !== (by === "B" ? "B's" : "none")) wrong.push(`${front} in front, ${how} of ${by}: in ${group} tab group`);
            if (a || b !== (by === "B")) wrong.push(`${front} in front, ${how} of ${by}: ${[a && "A", b && "B"].filter(Boolean).join(" and ") || "nobody"} has it`);
          }
        }
      }
      assert.deepEqual(wrong, []);
      await A.must("finish_session");
      await B.must("finish_session");
      for (const url of ["/opened?script-user-1", "/opened?blank-user-2", "/opened?script-user-3", "/opened?blank-user-4"]) assert.equal(await w.driver.page(url).exists(), true, `the user's ${url} was closed`);
      assert.equal(await w.driver.page("/opened?script-B").exists(), false, "B's stayed open");
    },
  },

  "approval-page": {
    expected: "the page of a held call changes before the user's answer is used: nothing runs there, and the user is asked again for the new one",
    async run(w) {
      const A = new Conversation(await w.start({ AUTODOM_CONFIRM_MODE: "true" }), "dashboard");
      const approve = async (confirmId) => {
        const request = (await w.driver.panel({ type: "APPROVALS_LIST" })).approvals.find((r) => r.confirmId === confirmId);
        assert.ok(request, "the side panel shows no such question");
        assert.equal((await w.driver.panel({ type: "APPROVAL_DECIDE", clientId: request.clientId, confirmId, approved: true })).ok, true);
        return request.domain;
      };
      const open = (await A.call("navigate", { url: `${w.base}/dashboard?here` })).json.confirmId;
      await approve(open);
      await A.must("confirm_action", { confirmId: open });
      const mark = { code: "document.title = 'ran on ' + location.hostname; return document.title;" };
      const first = (await A.call("execute_code", mark)).json.confirmId;
      assert.equal(await approve(first), "127.0.0.1");
      const there = `${w.base.replace("127.0.0.1", "localhost")}/dashboard?there`;
      await w.driver.page("/dashboard?here").eval(`void setTimeout(() => { location.href = ${JSON.stringify(there)}; }, 0)`);
      for (let i = 0; i < 50 && !(await w.driver.page("/dashboard?there").exists()); i++) await sleep(100);
      const again = (await A.call("confirm_action", { confirmId: first })).json;
      assert.deepEqual([again.confirmRequired, again.domain, again.confirmId !== first], [true, "localhost", true], brief(again));
      const title = () => w.driver.page("/dashboard?there").eval("document.title");
      assert.doesNotMatch(await title(), /^ran on/);
      assert.equal(await approve(again.confirmId), "localhost");
      await A.must("confirm_action", { confirmId: again.confirmId });
      assert.equal(await title(), "ran on localhost");
    },
  },

  single: {
    expected: "one conversation: open, read, script, screenshot, list, switch and finish all work",
    async run(w) {
      const A = new Conversation(await w.start(), "alpha");
      await A.open(`${w.base}/marker?m=MARKER-alpha`);
      for (const [name, args] of [
        ["extract_text", {}],
        ["run_code", { code: "return (await autodom.extract_text({})).text;" }],
        ["list_tabs", {}],
        ["switch_tab", { tabId: A.tabId }],
      ]) {
        const { text } = await A.must(name, args);
        assert.ok(text.includes("MARKER-alpha"), `${name}: ${brief(text)}`);
      }
      const shot = await A.must("take_screenshot");
      assert.equal(await colourOf(w, shot.images[0]), "MARKER-alpha", "the screenshot shows another page");
      await A.must("finish_session");
      assert.equal(await w.driver.page("MARKER-alpha").exists(), false, "finish_session left the tab open");
    },
  },
};

// ── the run ─────────────────────────────────────────────────────────────

const { values: options } = parseArgs({ options: { browser: { type: "string", default: "chrome" }, case: { type: "string" } } });
if (options.case && !CASES[options.case]) {
  console.error(`no case "${options.case}"; one of: ${Object.keys(CASES).join(", ")}`);
  process.exit(2);
}

const work = tempDir("autodom-sessions-build-");
const extension = buildExtensions(work)[options.browser];
const site = await startSite();

async function runCase(name) {
  const { expected, run } = CASES[name];
  let world;
  let timer;
  try {
    world = await openWorld(extension, site);
    const actual = await Promise.race([
      run(world),
      new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`not finished in ${CASE_MS} ms`)), CASE_MS))),
    ]);
    return { case: name, expected, actual: actual ?? "as expected", ok: true };
  } catch (error) {
    return { case: name, expected, actual: brief(error.message), ok: false };
  } finally {
    clearTimeout(timer);
    await world?.close();
  }
}

const queue = options.case ? [options.case] : Object.keys(CASES).filter((name) => CASES[name].browsers?.includes(options.browser) ?? true);
let failed = 0;
await Promise.all(
  Array.from({ length: AT_ONCE }, async () => {
    for (let name = queue.shift(); name; name = queue.shift()) {
      const result = await runCase(name);
      if (!result.ok) failed++;
      console.log(JSON.stringify(result));
    }
  }),
);
site.close();
removeDir(work);
process.exit(failed ? 1 : 0);
