// What AutoDOM leaves on disk and in the extension's storage after some forty ordinary calls in a
// normal window: one JSON object, without what differs from run to run. To compare two versions,
// run it in each one's folder and compare the output.
//
//   node tests/e2e/kept.mjs > kept.json
import "../helpers/isolate.cjs"; // first: own home, temp and data folders
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as chrome from "./chrome.mjs";
import { buildExtensions, copyForPort } from "./extension.mjs";
import { startFixtureServer } from "./fixture-server.mjs";
import { freePort, McpClient } from "./mcp-client.mjs";
import { removeDir, tempDir, track } from "./processes.mjs";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "server");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dir = tempDir("autodom-kept-");
const home = join(dir, "home");
for (const name of ["tmp", "Downloads"]) mkdirSync(join(home, name), { recursive: true });
const port = await freePort();
const site = await startFixtureServer();
const extensionDir = copyForPort(buildExtensions(join(dir, "build")).chrome, join(dir, "extension"), port);
const start = async () => {
  const mcp = new McpClient({ port, home, log: join(dir, "server.log"), onSpawn: track, env: { AUTODOM_AUDIT: "all" } });
  await mcp.init();
  return mcp;
};
let mcp = await start();
const driver = await chrome.launch({ extensionDir, helper: { serverDir: SERVER_DIR, home, tmp: join(home, "tmp") } });
await mcp.waitForExtension();

const replies = [];
let session;
const call = async (tool, args = {}, as = session) => {
  const raw = await mcp.request("tools/call", { name: tool, arguments: { ...args, ...(as ? { session: as } : { task: "ordinary work" }) } }, 60000).catch((e) => ({ content: [{ type: "text", text: e.message }] }));
  const text = raw.content.map((c) => c.text ?? "").join("\n");
  let json = {};
  try { json = JSON.parse(raw.content.find((c) => c.type === "text").text); } catch {}
  replies.push(`${tool}: ${json.error ? (json.error.name ?? String(json.error).slice(0, 60)) : json.confirmRequired ? "held" : "ok"}`);
  return { text, json, id: /^session: (ses_[0-9a-f]{16})/m.exec(text)?.[1] };
};
const inWorker = (js) => driver.worker(js);
const approve = async (confirmId) => {
  for (let i = 0; i < 40; i++) {
    const done = await inWorker(`(async () => { const panel = { id: chrome.runtime.id, url: chrome.runtime.getURL("sidepanel/index.html") }; const { approvals } = await _approvals.list(panel); const r = approvals.find((x) => x.confirmId === ${confirmId}); if (!r) return false; await _approvals.decide({ clientId: r.clientId, confirmId: r.confirmId, approved: true }, panel); return true; })()`);
    if (done) break;
    await sleep(100);
  }
  return call("confirm_action", { confirmId });
};

const NOW = [
  [/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "<instance>"], [/[0-9a-f]{64}/g, "<key>"], [/\b[0-9a-f]{32}\b/g, "<hash>"], [/[A-Z][a-z]{2}, \d\d [A-Z][a-z]{2} \d{4} [\d:]+ GMT/g, "<time>"], [/T\d\d-\d\d-\d\d-\d+Z/g, "<time>"],
  [new RegExp(join(SERVER_DIR, "..").replace(/[^\w/]/g, "."), "g"), "<repo>"], [/(Recorded workflow \S+) [\d:]+/g, "$1"], [/("(?:onContentLoad|onLoad|time|blocked|dns|connect|ssl|send|wait|receive|_blocked_queueing|totalMs|waited_ms)":) ?[-\d.]+/g, "$1 0"], [/("(?:lastInstallKind|__autodom_sessions_run|bundled|name": "wf)":) ?"[^"]*"/g, "$1"],
  [/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>"], [/\d{4}-\d\d-\d\d/g, "<day>"], [/\bses_[0-9a-f]{16}\b/g, "<session>"], [/\b(code|wf|run|sch|sched|rec)_[a-z0-9]+(_[a-z0-9]+)?\b/g, "<$1>"],
  [/\bmcp_[0-9a-f]+/g, "<client>"], [/\b[0-9a-f]{16}\b/g, "<tag>"], [new RegExp(String(new URL(site.url("/")).port), "g"), "<port>"], [new RegExp(String(port), "g"), "<own port>"],
  [/("(?:ms|durationMs|elapsedMs|loadMs|atMs|bytes|nextRunLocal|pid|run|sinceMs|avgMs|at|t|ts|w|h)":)\s*(?:"[^"]*"|[\d.]+)/g, "$1 0"], [/\b\d+(\.\d+)?ms\b/g, "<ms>"], [/\b\d{8,}(\.\d+)?\b/g, "<number>"], [/\.\d+\.[a-z0-9]+\.tmp/g, ".tmp"],
  [/waiting-sessions\/\d+/g, "waiting-sessions/<pid>"], [/(["_/-])\d{4,6}(?=["_/:.])/g, "$1<number>"],
];
const clean = (text) => NOW.reduce((t, [from, to]) => t.replace(from, to), text.replaceAll(home, "<home>"));
const files = () => {
  const out = {};
  for (const f of readdirSync(home, { recursive: true, withFileTypes: true })) {
    if (!f.isFile() || !/\.autodom|autodom-steps|Downloads/.test(f.parentPath)) continue;
    const path = join(f.parentPath, f.name);
    const name = clean(path.slice(home.length));
    (out[name] ??= []).push(...(/\.jpe?g$/.test(name) ? ["a picture"] : clean(readFileSync(path, "utf8")).trim().split("\n")));
  }
  return out;
};

await inWorker(`chrome.storage.local.set({ "autodom.approvalRules": [{ match: "*", tier: "any", policy: "ask", tools: ["delete_cookie"] }] }).then(() => 1)`);
const u = (path) => site.url(path);
session = (await call("navigate", { url: u("/form") })).id;
await call("take_snapshot");
await call("type_text", { selector: "#user", text: "Ada" });
await call("select_option", { selector: "#plan", value: "pro" });
await call("click", { selector: "#send" });
await call("click", { selector: "#nothing-here" });
await call("hover", { selector: "#send" });
await call("press_key", { key: "Tab" });
await call("scroll", { direction: "down" });
await call("get_page_info");
await call("extract_text", {});
await call("take_screenshot");
await call("list_tabs", { all: true });
const other = await call("open_new_tab", { url: u("/second") });
await call("close_tab", { tabId: other.json.tabId });
await call("navigate", { url: u("/form") });
await call("set_cookie", { name: "flavour", value: "plain" });
await call("get_cookies");
await call("set_viewport", { width: 700, height: 600 });
await call("run_code", { code: `await autodom.type_text({ selector: "#user", text: "Bob" }); return 1;` });
await call("run_code", { code: `await autodom.click({ selector: "#nothing-here" });` });
const undone = await call("run_code", { code: `await autodom.type_text({ selector: "#user", text: "Eve" }); return 2;` });
await call("run_undo", { runId: undone.json.runId });
const held = await call("run_code", { code: `await autodom.hover({ selector: "#send" }); await autodom.delete_cookie({ name: "flavour" }); return "done";` });
await approve(held.json.confirmId);
const kept = await call("run_code", { code: `await autodom.hover({ selector: "#send" }); await autodom.delete_cookie({ name: "other" }); return "resumed";` });
await sleep(300);
// A script runs, looked at from outside.
const running = call("run_code", { code: `await autodom.hover({ selector: "#send" }); await sleep(2500); return "slow";` });
await sleep(1200);
const during = files();
await running;
await mcp.close();
mcp = await start();
await mcp.waitForExtension();
const resumed = await call("run_code", { resume: kept.json.runId });
await approve(resumed.json.confirmId);
await call("script_save", { name: "hello", code: `await autodom.hover({ selector: "#send" }); return "hi";` });
await call("run_code", { script: "hello" });
const flow = await call("workflow_save", { workflow: { name: "flow", steps: [{ action: "navigate", url: u("/form") }, { action: "click", locator: { css: "#send" } }] }, parameterize: false });
await call("workflow_run", { id: flow.json.workflow?.id, wait: true });
await call("workflow_record_start");
await call("click", { selector: "#send" });
await call("workflow_record_stop", { save: true, name: "recorded" });
const plan = await call("schedule_create", { scriptId: "hello", every: 600, name: "plan" });
await call("schedule_update", { id: plan.json.schedule?.id, runNow: true });
await call("site_notes", { action: "write", text: "the button is slow", origin: u("/") });
await call("har_start");
await call("navigate", { url: u("/second") });
await call("har_stop");
// Other sessions: one begins with a script, one with a refused call.
await call("run_code", { code: `await autodom.navigate({ url: "${u("/form")}" }); return "first";` }, null);
await call("run_code", { code: `return "no browser";` }, null);
await sleep(1500);
const storage = JSON.parse(await inWorker(`(async () => JSON.stringify({ local: await chrome.storage.local.get(null), session: await chrome.storage.session.get(null) }))()`));
const after = { replies, storage: Object.fromEntries(Object.entries(storage).map(([area, all]) => [area, Object.fromEntries(Object.entries(all).sort().map(([k, v]) => [k, clean(JSON.stringify(v))]))])), files: files(), "runs while a script runs": Object.fromEntries(Object.entries(during).filter(([name]) => /runs/.test(name))) };
console.log(JSON.stringify(after, null, 1));
await driver.close().catch(() => {});
await mcp.close().catch(() => {});
site.close?.();
removeDir(dir);
process.exit();
