// What a real server writes of incognito tabs: nothing. The browser is a fake one, which marks
// its replies as the extension does.
import box from "./helpers/isolate.cjs";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startBridge } from "./helpers/fake-bridge.mjs";
import { linkProgram } from "./helpers/link.cjs";

const SECRET = "https://secret.test/page?q=1";
const TITLE = "Secret title";
const ENV = { AUTODOM_AUDIT: "all", AUTODOM_WIRE_LOG: "1" };
const LIST = { tabs: [{ id: 1, url: "https://own.test/", title: "Own", incognito: false }, { id: 2, url: SECRET, title: TITLE, incognito: true }], count: 2 };
const filesOf = (home) => readdirSync(home, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name));
const named = (home, words) => filesOf(home).filter((f) => words.some((word) => readFileSync(f, "utf8").includes(word))).map((f) => f.slice(home.length));
const audit = (home) => filesOf(home).filter((f) => f.includes("audit")).flatMap((f) => readFileSync(f, "utf8").trim().split("\n").map((line) => JSON.parse(line)));
const settle = () => new Promise((r) => setTimeout(r, 400));

test("a session in incognito: time, tool and the word; no run record, script, note or unnamed file", async (t) => {
  const bridge = await startBridge(({ tool }) => {
    if (tool === "har_stop") return { har: { log: { entries: [] } }, host: "secret.test", __private: true };
    if (tool === "click") return { error: `no button on ${SECRET}`, __private: true };
    return { success: true, url: SECRET, title: TITLE, text: TITLE, __private: true };
  }, ENV);
  t.after(() => bridge.stop());
  const opened = await bridge.call("navigate", { url: SECRET, incognito: true, incognitoReason: "user asked" });
  assert.equal(opened.__private, undefined, "the mark is not for the agent");
  await bridge.call("click", { selector: "#secret-button" });
  const run = await bridge.call("run_code", { code: `await autodom.type_text({ selector: "#a", text: "${TITLE}" }); return (await autodom.extract_text({})).text;` });
  assert.match(JSON.stringify(run), /Secret title/);
  await settle();
  const runs = await bridge.call("run_list", { kind: "code" });
  assert.equal(runs.codeRuns.length, 1, "this process still knows it");
  assert.match(JSON.stringify(await bridge.call("run_get", { runId: runs.codeRuns[0].runId })), /Secret title/);
  assert.match((await bridge.call("script_save", { name: "secret script", code: "return 1" })).error, /INCOGNITO_NOT_SAVED/);
  assert.match((await bridge.call("har_stop", {})).error, /INCOGNITO_NOT_SAVED/);
  assert.equal(bridge.frames.some((f) => f.tool === "har_stop"), false, "the recording goes on");
  assert.ok((await bridge.call("har_stop", { inline: true })).har);
  await settle();
  assert.deepEqual(named(bridge.home, ["secret", "Secret"]), []);
  assert.deepEqual(filesOf(bridge.home).filter((f) => /runs|scripts/.test(f)), []);
  const lines = audit(bridge.home);
  assert.ok(lines.length >= 4);
  for (const line of lines) assert.deepEqual(Object.keys(line).sort(), ["incognito", "tool", "ts"], JSON.stringify(line));
  assert.match(readFileSync(filesOf(bridge.home).find((f) => f.endsWith("tool-errors.log")), "utf8"), /\[click\] incognito\n/);
});

test("a call that asks for incognito and gets no answer from a browser is not written either", async (t) => {
  const bridge = await startBridge(() => ({ error: "INCOGNITO_OFF: not allowed", code: "INCOGNITO_OFF" }), ENV);
  t.after(() => bridge.stop());
  await bridge.call("navigate", { url: SECRET, incognito: true, incognitoReason: "user asked" });
  await bridge.call("navigate", { url: "https://own.test/" });
  await settle();
  assert.deepEqual(named(bridge.home, ["secret"]), []);
  assert.deepEqual(audit(bridge.home).map((l) => l.incognito ?? l.domain), [true, "own.test"], "the session is a normal one");
});

test("a normal session that lists the user's incognito tabs: what names one is not written, the rest is", async (t) => {
  const bridge = await startBridge(({ tool, params }) => {
    if (tool === "list_tabs") return { ...LIST, __private: "seen" };
    if (tool === "click") return { error: `Element not found: ${params.selector}` };
    return { success: true, url: params.url ?? "https://own.test/", __private: false };
  }, { AUTODOM_AUDIT: "all" });
  t.after(() => bridge.stop());
  await bridge.call("navigate", { url: "https://own.test/" });
  const list = await bridge.call("list_tabs", { all: true });
  assert.deepEqual(list, LIST);
  await bridge.call("click", { selector: "#normal" });
  await bridge.call("click", { selector: TITLE });
  await bridge.call("navigate", { url: SECRET });
  // Only the addresses, and backwards: no search would find them.
  await bridge.call("run_code", { code: `const { tabs } = await autodom.list_tabs({ all: true }); return tabs.map((t) => [...t.url].reverse().join(""));` });
  await bridge.call("run_code", { code: `await autodom.click({ selector: "#other" }).catch(() => {}); return "kept";` });
  assert.match((await bridge.call("script_save", { name: "x", code: `return "${SECRET}"` })).error, /INCOGNITO_NOT_SAVED/);
  await settle();
  assert.deepEqual(named(bridge.home, ["secret", TITLE, "tset.terces"]), []);
  assert.deepEqual(named(bridge.home, ["kept"]).length, 1, "another run is kept as ever");
  const clicks = audit(bridge.home).filter((l) => l.tool === "click");
  assert.deepEqual(clicks.map((l) => l.incognito ?? l.params.selector), ["#normal", true, "#other"]);
});

// ── written only when it is known to be normal ──────────────────────────

const STRICT = { AUTODOM_SESSIONS: "strict", AUTODOM_AUDIT: "all" };
const sessionIn = (raw) => /ses_[0-9a-f]{16}/.exec(JSON.stringify(raw))?.[0];

test("no answer to the first call: only the time and the tool are written", async (t) => {
  const bridge = await startBridge(() => new Promise(() => {}), { AUTODOM_AUDIT: "all", AUTODOM_TOOL_TIMEOUT: "1000" });
  t.after(() => bridge.stop());
  await bridge.call("navigate", { url: SECRET });
  await settle();
  assert.deepEqual(named(bridge.home, ["secret"]), []);
  const [line] = audit(bridge.home);
  assert.deepEqual([Object.keys(line).sort(), line.decision], [["decision", "tier", "tool", "ts"], "error"], JSON.stringify(line));
});

test("a call without its session id: the tool and the error code, not what it says", async (t) => {
  const bridge = await startBridge(({ params }) => ({ success: true, url: params.url, __private: params.url?.includes("secret") ?? false }), STRICT);
  t.after(() => bridge.stop());
  await bridge.callRaw("navigate", { url: SECRET, task: "secret work", incognito: true, incognitoReason: "user asked" });
  assert.equal((await bridge.call("type_text", { selector: "#a", text: "secret words" })).code, "SESSION_REQUIRED");
  // It may belong to the session in incognito.
  assert.match((await bridge.call("script_save", { name: "secret", code: "return 1" })).error, /INCOGNITO_NOT_SAVED|SESSION_REQUIRED/);
  assert.match((await bridge.call("workflow_save", { workflow: { name: "secret flow", steps: [{ action: "navigate", url: SECRET }] } })).error, /INCOGNITO_NOT_SAVED|SESSION_REQUIRED/);
  await settle();
  assert.deepEqual(named(bridge.home, ["secret"]), []);
  assert.match(readFileSync(filesOf(bridge.home).find((f) => f.endsWith("tool-errors.log")), "utf8"), /\[type_text\] SESSION_REQUIRED/);
});

test("a server that starts again does not know its sessions: nothing of them is written before the browser has answered", async (t) => {
  const bridge = await startBridge(({ tool }) => (tool === "click" ? new Promise(() => {}) : { success: true }), { ...STRICT, AUTODOM_TOOL_TIMEOUT: "1000" });
  t.after(() => bridge.stop());
  await bridge.call("click", { selector: "#secret", session: "ses_0123456789abcdef" });
  await settle();
  assert.deepEqual(named(bridge.home, ["secret"]), []);
});

test("a process that takes over in place: a session that was shown incognito tabs, and one that worked there", async (t) => {
  const [reader, incognito] = ["ses_00000000000000aa", "ses_00000000000000bb"];
  const at = Date.now();
  const handover = JSON.stringify([[reader, { usedAt: at, start: "done", seen: true }], [incognito, { usedAt: at, start: "done", incognito: true }]]);
  const bridge = await startBridge(() => ({ success: true, __private: false }), { ...STRICT, AUTODOM_WIRE_LOG: "1", AUTODOM_SESSION_HANDOVER: handover });
  t.after(() => bridge.stop());
  await bridge.call("click", { selector: "#secret-a", session: reader });
  await bridge.call("click", { selector: "#secret-b", session: incognito });
  await settle();
  assert.deepEqual(named(bridge.home, ["secret"]), []);
});

test("run_code as the first call: no record on disk before the browser has said where the session works", async (t) => {
  let answer;
  const bridge = await startBridge(({ tool }) => (tool === "click" ? new Promise((r) => (answer = r)) : { success: true }), { AUTODOM_AUDIT: "0" });
  t.after(() => bridge.stop());
  const running = bridge.call("run_code", { code: `await autodom.click({ selector: "#a" }); return "https://written.test/";` });
  while (!answer) await new Promise((r) => setTimeout(r, 20));
  await settle();
  assert.deepEqual(named(bridge.home, ["written.test"]), []);
  answer({ success: true, __private: false });
  await running;
  await settle();
  assert.equal(named(bridge.home, ["written.test"]).length, 1, "it is a normal one");
});

test("a trace that turns out to be of an incognito tab is in the reply, not in Downloads", async (t) => {
  const bridge = await startBridge(({ tool }) => (tool === "performance_stop_trace" ? { trace: `{"url":"${SECRET}"}`, __private: true } : { success: true, __private: false }));
  t.after(() => bridge.stop());
  await bridge.call("navigate", { url: "https://own.test/" });
  const r = await bridge.call("performance_stop_trace", {});
  assert.match(r.note, /INCOGNITO_NOT_SAVED/);
  assert.equal(r.path, undefined);
  assert.match(r.trace, /secret/);
});

test("the ids of listed incognito tabs, a file by its bare name, and script text with incognito:true", async (t) => {
  const bridge = await startBridge(({ tool, params }) => {
    if (tool === "list_tabs") return { tabs: [{ id: 77123, windowId: 5, url: SECRET, title: TITLE, incognito: true }], __private: "seen" };
    if (tool === "list_downloads") return { downloads: [{ id: 3, filename: "/home/me/Downloads/statement-secret.pdf", url: "https://x.test/f", incognito: true }], __private: "seen" };
    if (params.tabId === 77123) return { error: "TAB_IN_USE: tab 77123 is the user's.", code: "TAB_IN_USE", __private: false };
    return { success: true, __private: false };
  }, { AUTODOM_AUDIT: "all", AUTODOM_WIRE_LOG: "1" });
  t.after(() => bridge.stop());
  await bridge.call("run_code", { code: `return "secret start" // autodom.navigate({ url: "${SECRET}", incognito: true })` });
  await bridge.call("list_tabs", { all: true });
  await bridge.call("list_downloads", {});
  await bridge.call("switch_tab", { tabId: 77123 });
  await bridge.call("click", { text: "statement-secret.pdf" });
  await settle();
  assert.deepEqual(named(bridge.home, ["secret", "77123"]), []);
});

test("access is withdrawn while a call runs: it is answered at once, and says why", async (t) => {
  const bridge = await startBridge(({ tool }) => (tool === "click" ? new Promise(() => {}) : { success: true, __private: true }), STRICT);
  t.after(() => bridge.stop());
  const [mine, other] = [sessionIn(await bridge.callRaw("navigate", { url: SECRET, task: "a" })), sessionIn(await bridge.callRaw("navigate", { url: SECRET, task: "b" }))];
  let done = false;
  const running = bridge.call("click", { selector: "#a", session: mine });
  void bridge.call("click", { selector: "#b", session: other }).then(() => (done = true), () => {});
  await settle();
  const over = { type: "SESSIONS", ids: [], over: [mine] };
  bridge.send({ ...over, boot: "first" }); // the link broke and is back: the same extension may still answer
  await settle();
  bridge.send({ type: "SESSIONS", boot: "second", ids: [], over: [mine], why: { [mine]: "access was turned off. INCOGNITO_OFF: ask" } });
  const r = await running;
  assert.equal(r.code, "SESSION_UNKNOWN");
  assert.match(r.error, /while this call ran.*INCOGNITO_OFF: ask.*may or may not/s);
  await settle();
  assert.equal(done, false, "another session's goes on");
});

test("the log of whole messages: goes on over the lists and texts of the server, ends at a call or a reply", async (t) => {
  const bridge = await startBridge(({ tool }) => (tool === "list_tabs" ? { tabs: [{ id: 5, url: SECRET, title: TITLE, incognito: true }], __private: "seen" } : { success: true, __private: false }), { AUTODOM_WIRE_LOG: "1" });
  t.after(() => bridge.stop());
  const log = () => readFileSync(filesOf(bridge.home).find((f) => f.endsWith("wire.log")), "utf8");
  await bridge.listTools();
  await bridge.call("code_api", { guide: "incognito" });
  await bridge.call("click", { selector: "#still-logged" });
  await settle();
  assert.match(log(), /still-logged/);
  await bridge.call("list_tabs", { all: true });
  await bridge.call("click", { selector: "#not-logged" });
  await settle();
  assert.match(log(), /nothing more is logged/);
  assert.deepEqual(named(bridge.home, ["secret", "not-logged"]), []);
});

test("a script that opens incognito itself: a normal session can save it", async (t) => {
  const bridge = await startBridge(() => ({ success: true, __private: false }), { AUTODOM_AUDIT: "0" });
  t.after(() => bridge.stop());
  await bridge.call("click", { selector: "#a" });
  const r = await bridge.call("script_save", { name: "goes there", code: `await autodom.navigate({ url: input.url, incognito: true, incognitoReason: "user asked" });` });
  assert.equal(r.error, undefined, JSON.stringify(r));
});

test("a reply without a mark: normal only from an extension that never sends one", async (t) => {
  let mark = {};
  const bridge = await startBridge(() => ({ error: "Internal handler error: x", ...mark }), { ...STRICT });
  t.after(() => bridge.stop());
  const click = async (n, task) => bridge.callRaw("click", { selector: `#n${n}`, task });
  await click(1, "a");
  mark = { __private: "unknown" };
  await click(2, "b");
  mark = {};
  await click(3, "c");
  await settle();
  assert.deepEqual(audit(bridge.home).map((l) => l.params?.selector ?? null), ["#n1", null, null]);
});

test("a call that is refused before a browser hears of it keeps its decision and tier", async (t) => {
  const bridge = await startBridge(() => ({ success: true }), { ...STRICT, AUTODOM_SCRIPT_SAVE: "deny" });
  t.after(() => bridge.stop());
  await bridge.callRaw("script_save", { name: "secret", code: "return 1", task: "a" });
  await settle();
  const { ts, ...line } = audit(bridge.home)[0];
  assert.equal(line.decision, "blocked");
  assert.deepEqual(Object.keys(line).sort(), ["decision", "tier", "tool"]);
});

test("a scheduled script that worked in incognito: its words do not go back to the browser", async (t) => {
  const bridge = await startBridge(({ tool }) => (tool === "navigate" ? { error: `no page ${SECRET}`, __private: true } : { success: true, __private: false }), { AUTODOM_AUDIT: "0" });
  t.after(() => bridge.stop());
  await bridge.call("click", { selector: "#a" });
  await bridge.call("script_save", { name: "goes", code: `await autodom.navigate({ url: "https://x.test/" });` });
  const result = new Promise((r) => bridge.ws.on("message", (data) => { const m = JSON.parse(String(data)); if (m.type === "RUN_SCRIPT_RESULT") r(m.result); }));
  bridge.send({ type: "RUN_SCRIPT", id: "s1", scriptId: "goes", input: {} });
  const { ms, ...rest } = await result;
  assert.deepEqual(rest, { ok: false, status: "failed", incognito: true });
  assert.deepEqual(named(bridge.home, ["secret"]), []);
});

test("a scheduled script in a normal window: its words go back and are kept, also when it asked nothing of the browser", async (t) => {
  const bridge = await startBridge(({ tool }) => (tool === "hover" ? { error: "NO_AUTODOM_TAB: plain words", __private: false } : { success: true, __private: false }), { AUTODOM_AUDIT: "0" });
  t.after(() => bridge.stop());
  await bridge.call("click", { selector: "#a" });
  await bridge.call("script_save", { name: "asks", code: `await autodom.hover({ selector: "#a" });` });
  await bridge.call("script_save", { name: "alone", code: `throw new Error("plain words");` });
  for (const scriptId of ["asks", "alone"]) {
    const result = new Promise((r) => bridge.ws.on("message", (data) => { const m = JSON.parse(String(data)); if (m.type === "RUN_SCRIPT_RESULT" && m.id === scriptId) r(m.result); }));
    bridge.send({ type: "RUN_SCRIPT", id: scriptId, scriptId, input: {} });
    assert.match((await result).detail ?? "", /plain words/, scriptId);
    assert.match(readFileSync(filesOf(bridge.home).find((f) => f.endsWith(`${scriptId}.json`)), "utf8"), /"detail": ".*plain words/, scriptId);
  }
});

test("notes about a site: none of one that was used in incognito", async (t) => {
  let kind = true;
  const bridge = await startBridge(({ tool, params }) => (params.selector === "#missing" ? { error: "Element not found: #missing", __private: kind } : { success: true, url: params.url ?? SECRET, __private: kind }), { AUTODOM_AUDIT: "0" });
  t.after(() => bridge.stop());
  for (let i = 0; i < 2; i++) {
    await bridge.call("navigate", { url: SECRET });
    for (const selector of ["#missing", "#there"]) await bridge.call("click", { selector });
  }
  await new Promise((r) => setTimeout(r, 2500));
  assert.deepEqual(filesOf(bridge.home).filter((f) => f.includes("sites")), []);
});

test("the chat's CLI agent is told of incognito in the words of navigate, passes it on, and its window ends with the answer", { skip: process.platform === "win32" }, async (t) => {
  const bridge = await startBridge(({ params }) => ({ success: true, url: params.url, __private: true }), { AUTODOM_AUDIT: "0" });
  t.after(() => bridge.stop());
  const over = [];
  bridge.ws.on("message", (data) => { const m = JSON.parse(String(data)); if (m.type === "CLIENT_WORK_OVER") over.push(m.clientId); });
  const dir = join(bridge.home, "cli");
  mkdirSync(dir);
  const cli = join(dir, "cli.cjs");
  const open = { url: SECRET, incognito: true, incognitoReason: "user asked" };
  // No plan, so that it goes on step by step: two prompts of ours.
  const steps = [{ nonsense: 1 }, { action: "tool", tool: "navigate", params: open }, { action: "final", response: "It is open." }];
  writeFileSync(cli, `#!${process.execPath}
const fs = require("fs"), n = fs.readdirSync(${JSON.stringify(dir)}).length - 1;
fs.writeFileSync(${JSON.stringify(dir)} + "/prompt-" + n, fs.readFileSync(0));
console.log(${JSON.stringify(steps.map((s) => JSON.stringify(s)))}[n] ?? "");`, { mode: 0o755 });
  const reply = new Promise((r) => bridge.ws.on("message", (data) => { const m = JSON.parse(String(data)); if (m.type === "AI_CHAT_RESPONSE") r(m); }));
  bridge.send({ type: "AI_CHAT_REQUEST", id: 1, text: "look for the invoice in incognito and then click the button", context: { url: "https://x.test/", title: "X" }, conversationHistory: [], provider: "cli", providerConfig: { provider: "cli", cliKind: "custom", cliBinary: cli } });
  const said = await reply;
  assert.ok(readdirSync(dir).includes("prompt-0"), JSON.stringify(said));
  const words = (await bridge.listTools()).find((x) => x.name === "navigate").inputSchema.properties.incognito.description;
  const prompts = readdirSync(dir).filter((f) => f.startsWith("prompt-")).map((f) => readFileSync(join(dir, f), "utf8"));
  for (const kind of [/Plan the NEXT batch/, /choose the next tool call/]) {
    const prompt = prompts.find((x) => kind.test(x));
    assert.ok(prompt?.includes(words) && prompt.includes("incognitoReason"), `${kind}: ${prompts.length} prompts`);
  }
  const sent = bridge.frames.find((f) => f.tool === "navigate");
  assert.equal(sent?.params.incognito, true, JSON.stringify(said));
  await settle();
  assert.deepEqual(over, [sent.clientId]);
});

test("a scheduled script that comes through a second server is unattended for the browser too", async (t) => {
  const bridge = await startBridge(() => ({ success: true, __private: false }), { AUTODOM_AUDIT: "0" });
  t.after(() => bridge.stop());
  const worker = await linkProgram(bridge.port);
  t.after(() => worker.terminate());
  for (const [id, unattended] of [[1, true], [2, undefined]]) {
    const reply = new Promise((r) => worker.on("message", (data) => { const m = JSON.parse(String(data)); if (m.type === "TOOL_RESULT" && m.id === id) r(m); }));
    worker.send(JSON.stringify({ type: "INTERNAL_PROXY_CALL", clientId: "mcp_b:script:1", id, tool: "navigate", params: { url: "https://a.test/" }, timeoutMs: 5000, ...(unattended && { unattended }) }));
    await reply;
    assert.equal(bridge.frames.at(-1).unattended, unattended);
  }
});

test("the link breaks and comes back while finish_session runs: its own answer counts, not that the session is over", async (t) => {
  let finish;
  const reply = { finished: true, closed: [7], restored: [] };
  const bridge = await startBridge(({ tool }) => (tool === "__finish_session" || tool === "finish_session" ? new Promise((r) => (finish = r)) : { success: true, __private: false }), STRICT);
  t.after(() => bridge.stop());
  const id = sessionIn(await bridge.callRaw("click", { selector: "#a", task: "a" }));
  bridge.send({ type: "SESSIONS", boot: "first", ids: [id], over: [] });
  const running = bridge.callRaw("finish_session", { session: id });
  while (!finish) await new Promise((r) => setTimeout(r, 20));
  for (const boot of ["first", "second", undefined]) bridge.send({ type: "SESSIONS", boot, ids: [], over: [id] });
  await settle();
  finish(reply);
  const text = (await running).content.map((c) => c.text).join("\n");
  assert.match(text, /"finished":\s*true/);
  assert.match(text, /"closed":\s*\[\s*7\s*\]/);
  assert.doesNotMatch(text, /SESSION_UNKNOWN/);
});

test("a scheduled script whose call got no answer: its status is kept, its words are not", async (t) => {
  const bridge = await startBridge(({ tool }) => (tool === "hover" ? new Promise(() => {}) : { success: true, __private: false }), { AUTODOM_AUDIT: "0", AUTODOM_TOOL_TIMEOUT: "1000" });
  t.after(() => bridge.stop());
  await bridge.call("click", { selector: "#a" });
  await bridge.call("script_save", { name: "asks", code: `try { await autodom.hover({ selector: "#a" }); } catch (e) {} throw new Error("hidden words");` });
  const result = new Promise((r) => bridge.ws.on("message", (data) => { const m = JSON.parse(String(data)); if (m.type === "RUN_SCRIPT_RESULT") r(m.result); }));
  bridge.send({ type: "RUN_SCRIPT", id: "s", scriptId: "asks", input: {} });
  const said = await result;
  assert.equal(said.status, "failed");
  assert.doesNotMatch(JSON.stringify(said), /hidden words/);
  const file = JSON.parse(readFileSync(filesOf(bridge.home).find((f) => f.endsWith("asks.json")), "utf8"));
  assert.equal(file.lastRun.status, "failed");
  assert.doesNotMatch(JSON.stringify(file.lastRun), /hidden words/);
});

// ── a script that says itself that it goes to incognito ─────────────────

// Every write of the server to a file, as it happens: what is removed again counts too.
function recording() {
  const to = join(box.tmp, `writes-${Math.random().toString(36).slice(2)}.jsonl`);
  const recorder = new URL("./e2e/record-writes.cjs", import.meta.url).pathname;
  return {
    env: { RECORD_WRITES: to, NODE_OPTIONS: `--require ${JSON.stringify(decodeURI(recorder))}` },
    wrote: (word) => (existsSync(to) ? readFileSync(to, "utf8").split("\n").filter((line) => line.includes(word)).map((line) => line.slice(0, 300)) : []),
  };
}
const GOES = `await autodom.navigate({ url: "${SECRET}", incognito: true, incognitoReason: "user asked" }); return 1;`;

for (const [how, args] of [
  ["in its text", { code: GOES }],
  ["in its input", { code: `await autodom.navigate(input); return 1;`, input: { url: SECRET, incognito: true, incognitoReason: "user asked" } }],
]) test(`a normal session runs a script that opens incognito (${how}): nothing is written before the reply, also if the server dies then`, async (t) => {
  const disk = recording();
  const bridge = await startBridge(({ tool }) => (tool === "navigate" ? new Promise(() => {}) : { success: true, __private: false }), { AUTODOM_AUDIT: "all", ...disk.env });
  t.after(() => rmSync(bridge.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  await bridge.call("click", { selector: "#plain-words" }); // known to be normal
  void bridge.call("run_code", args).catch(() => {});
  while (!bridge.frames.some((f) => f.tool === "navigate")) await new Promise((r) => setTimeout(r, 20));
  await settle();
  await bridge.kill();
  assert.equal(disk.wrote("plain-words").length > 0, true, "the recorder works");
  assert.deepEqual(disk.wrote("secret.test"), []);
  assert.deepEqual(named(bridge.home, ["secret.test"]), []);
});

// It ends while nobody has said yet where its call works.
for (const [how, more, end] of [
  ["run_cancel", {}, (bridge, runId) => bridge.call("run_cancel", { runId })],
  ["its own time limit", { timeoutMs: 1000 }, () => {}],
]) test(`such a script is ended by ${how} while its page is coming: nothing of it is on disk`, async (t) => {
  const disk = recording();
  const bridge = await startBridge(({ tool }) => (tool === "navigate" ? new Promise(() => {}) : { success: true, __private: false }), { AUTODOM_AUDIT: "all", ...disk.env });
  t.after(() => bridge.stop());
  await bridge.call("click", { selector: "#plain-words" });
  const ended = bridge.call("run_code", { code: GOES, ...more });
  while (!bridge.frames.some((f) => f.tool === "navigate")) await new Promise((r) => setTimeout(r, 20));
  const { codeRuns } = await bridge.call("run_list", { kind: "code" });
  assert.equal(codeRuns.length, 1, "the run is listed while it is live");
  await end(bridge, codeRuns[0].runId);
  const r = await ended;
  assert.notEqual(r.ok, true);
  await settle();
  assert.equal(disk.wrote("plain-words").length > 0, true, "the recorder works");
  assert.deepEqual(disk.wrote("secret.test"), []);
  assert.deepEqual(named(bridge.home, ["secret.test"]), []);
});

test("such a script that stayed in normal windows after all: its record is written at its end", async (t) => {
  const bridge = await startBridge(() => ({ success: true, __private: false }), { AUTODOM_AUDIT: "0" });
  t.after(() => bridge.stop());
  await bridge.call("click", { selector: "#a" });
  const r = await bridge.call("run_code", { code: `if (false) await autodom.navigate({ incognito: true }); await autodom.hover({ selector: "#a" }); return "plain result";` });
  assert.equal(r.result, "plain result");
  await settle();
  assert.equal(named(bridge.home, ["plain result"]).length, 1);
});

test("a scheduled script with an address in its input, whose first call the worker fails: no address on disk", async (t) => {
  const disk = recording();
  const bridge = await startBridge(({ tool }) => (tool === "navigate" ? { error: "Internal handler error: x", __private: "unknown" } : { success: true, __private: false }), { AUTODOM_AUDIT: "all", ...disk.env });
  t.after(() => bridge.stop());
  await bridge.call("click", { selector: "#a" });
  await bridge.call("script_save", { name: "goes", code: `await autodom.navigate({ url: input.url });` });
  const result = new Promise((r) => bridge.ws.on("message", (data) => { const m = JSON.parse(String(data)); if (m.type === "RUN_SCRIPT_RESULT") r(m.result); }));
  bridge.send({ type: "RUN_SCRIPT", id: "s", scriptId: "goes", input: { url: SECRET } });
  assert.equal((await result).status, "failed");
  await settle();
  assert.deepEqual(disk.wrote("secret.test"), []);
});

test("a resume of a run in incognito says that those are not kept", async (t) => {
  const bridge = await startBridge(() => ({ success: true, __private: true }), { AUTODOM_AUDIT: "0" });
  t.after(() => bridge.stop());
  await bridge.call("click", { selector: "#a" });
  const { runId } = await bridge.call("run_code", { code: "return 1;" });
  assert.match((await bridge.call("run_code", { resume: runId })).error, /newest 50 are kept, or it worked in incognito, and those are not kept/);
});
