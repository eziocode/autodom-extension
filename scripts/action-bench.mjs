// Wall-clock cost of action tools, measured in a real browser against local
// pages. Runs the extension's own handler wrapper (_runToolHandler), so the
// page_changes observer and settle wait are included; the bridge and server
// are not.
//
//   node scripts/action-bench.mjs [--extension <dir>] [--runs 30] [--label x] [--write]
//
// CHROME_BIN selects a Chromium that still accepts --load-extension (Chrome
// for Testing, Chromium). PLAYWRIGHT_PATH selects an existing Playwright or
// playwright-core install outside the project's Node resolution path.
// Compare two builds by running once per --extension dir (e.g. a worktree of
// main) and reading the two tables; --write stores the run in
// docs/action-bench.json under its label.
import "../tests/helpers/isolate.cjs"; // first: own home, temp and data folders
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const arg = (name, fallback) => {
  const i = process.argv.indexOf("--" + name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const RUNS = Math.max(3, Number(arg("runs", 30)));
const label = arg("label", "current");
const extension = resolve(arg("extension", fileURLToPath(new URL("../extension", import.meta.url))));
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH || "playwright");

const PAGE = `<!doctype html><title>Action bench</title>
<button id="noop">Nothing</button>
<input id="name" aria-label="Name">
<button id="save">Save</button>
<button id="late-trigger">Add later</button>
<div id="out"></div>
<script>
  // A click that asks the server, then opens a dialog: the settle wait must see it.
  document.getElementById("save").onclick = async () => {
    await fetch("/save");
    const d = document.createElement("div");
    d.setAttribute("role", "dialog");
    d.setAttribute("aria-label", "Saved");
    d.innerHTML = '<p>Saved.</p><button class="ok">OK</button>';
    d.querySelector(".ok").onclick = () => d.remove();
    document.body.append(d);
  };
  // A button that exists only 300 ms after its trigger.
  document.getElementById("late-trigger").onclick = () => {
    document.getElementById("late")?.remove();
    setTimeout(() => {
      const b = document.createElement("button");
      b.id = "late";
      b.textContent = "Late";
      document.body.append(b);
    }, 300);
  };
</script>`;

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
const stats = (ms) => {
  const s = ms.slice().sort((a, b) => a - b);
  return { p50: Math.round(pct(s, 50)), p95: Math.round(pct(s, 95)), min: Math.round(s[0]) };
};

const work = await mkdtemp(join(tmpdir(), "autodom-action-bench-"));
let browser;
let site;
try {
  site = createServer((req, res) => {
    if (req.url === "/save") return setTimeout(() => res.end("ok"), 40);
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(PAGE);
  });
  await new Promise((done) => site.listen(0, "127.0.0.1", done));
  browser = await chromium.launchPersistentContext(join(work, "profile"), {
    executablePath: process.env.CHROME_BIN, headless: true, channel: "chromium",
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension],
  });
  const isAutoDOM = (w) => w.url().endsWith("/background/service-worker.js");
  const worker = browser.serviceWorkers().find(isAutoDOM) ||
    (await browser.waitForEvent("serviceworker", { predicate: isAutoDOM, timeout: 15000 }));
  const page = browser.pages()[0] || (await browser.newPage());
  const url = "http://127.0.0.1:" + site.address().port + "/";
  await page.goto(url);
  const tabId = await worker.evaluate(async (u) => (await chrome.tabs.query({ url: u }))[0].id, url);

  // One tool call through the same wrapper a bridge call uses; returns the
  // result and the time the worker spent on it.
  const call = (tool, params) => worker.evaluate(async ({ tool, params, tabId }) => {
    const ctx = _makeCallContext({ tabId, clientId: "action-bench" });
    const t0 = performance.now();
    const result = await _runToolHandler(tool, TOOL_HANDLERS.get(tool), params, ctx);
    return { ms: performance.now() - t0, result };
  }, { tool, params, tabId });

  const scenarios = {
    // Nothing happens on the page: the floor every action pays.
    "click, quiet page (selector)": async () => call("click", { selector: "#noop" }),
    "type_text, quiet page": async () => call("type_text", { selector: "#name", text: "Ann", clearFirst: true }),
    // The page fetches, then opens a dialog.
    "click → request → dialog": async () => {
      const r = await call("click", { selector: "#save" });
      const opened = !!r.result?.page_changes?.overlays?.length;
      await page.evaluate(() => document.querySelector('[role="dialog"]')?.remove());
      return { ...r, ok: opened };
    },
    // First action on a new document: the page library is not there yet.
    "click, first action after load": async () => {
      await page.goto(url);
      return call("click", { selector: "#noop" });
    },
    // The target renders 300 ms after the previous action. Counted as the
    // whole exchange an agent needs: one click when the tool waits, else
    // click (miss) + wait_for_element + click.
    "click an element that renders 300 ms later": async () => {
      await call("click", { selector: "#late-trigger", observe: false });
      let total = 0;
      let calls = 1;
      let r = await call("click", { selector: "#late" });
      total += r.ms;
      if (r.result?.error) {
        const w = await call("wait_for_element", { selector: "#late", timeout: 5000 });
        r = await call("click", { selector: "#late" });
        total += w.ms + r.ms;
        calls = 3;
      }
      return { ms: total, result: r.result, calls };
    },
  };

  const out = {};
  for (const [name, run] of Object.entries(scenarios)) {
    for (let i = 0; i < 3; i++) await run(); // warm up
    const ms = [];
    let failed = 0;
    let calls = 1;
    for (let i = 0; i < RUNS; i++) {
      const r = await run();
      if (r.result?.error || r.ok === false) failed++;
      if (r.calls) calls = Math.max(calls, r.calls);
      ms.push(r.ms);
    }
    out[name] = { ...stats(ms), runs: RUNS, failed, toolCalls: calls };
  }
  const costs = await worker.evaluate(() => (typeof _swCostSnapshot === "function" ? _swCostSnapshot() : null));
  const version = (await browser.browser()?.version?.()) || "";
  console.log(`\n${label} — ${extension}\n${version}, ${RUNS} runs each (worker-side ms)\n`);
  console.table(out);
  if (costs) console.log("worker cost counters:", JSON.stringify(costs));
  if (process.argv.includes("--write")) {
    const file = fileURLToPath(new URL("../docs/action-bench.json", import.meta.url));
    let doc = {};
    try { doc = JSON.parse(await readFile(file, "utf8")); } catch (_) {}
    doc[label] = { browser: version, runs: RUNS, scenarios: out, costs };
    await writeFile(file, JSON.stringify(doc, null, 2) + "\n");
    console.log("wrote", file);
  }
} finally {
  await browser?.close().catch(() => {});
  site?.close();
  await rm(work, { recursive: true, force: true }).catch(() => {});
}
