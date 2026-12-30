// The chat, its prompts and its history live in the browser's side panel. A web page
// gets none of it: only a small indicator with Stop while a chat run is active.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { loadSw, plain } from "./helpers/sw-harness.mjs";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const settle = (ms = 25) => new Promise((r) => setTimeout(r, ms));

async function start() {
  const opened = [];
  const injected = [];
  const toTabs = [];
  const toPages = [];
  let command;
  const connect = [];
  const sw = loadSw({
    setup(chrome) {
      chrome.sidePanel = { open: async (o) => void opened.push(o), setPanelBehavior: async () => {} };
      chrome.runtime.onConnect = { addListener: (fn) => connect.push(fn) };
      chrome.commands = { onCommand: { addListener: (fn) => (command = fn) } };
      const run = chrome.scripting.executeScript;
      chrome.scripting.executeScript = async (o) => {
        if (o.files) return injected.push({ tabId: o.target.tabId, files: o.files }), [{}];
        return run(o);
      };
      chrome.tabs.sendMessage = async (tabId, m) => void toTabs.push({ tabId, ...plain(m) });
      chrome.runtime.sendMessage = async (m) => void toPages.push(plain(m));
      chrome.action = { setBadgeText() {}, setBadgeBackgroundColor() {} };
      chrome.notifications = { create() {}, clear() {}, onClicked: { addListener() {} } };
    },
  });
  await settle();
  injected.length = toTabs.length = toPages.length = 0;
  // A side panel that connects, as sidepanel/bootstrap.js does.
  const panel = (windowId = 1) => {
    const got = [];
    const on = { message: [], disconnect: [] };
    const port = {
      name: "autodom-sidepanel",
      postMessage: (m) => got.push(plain(m)),
      onMessage: { addListener: (fn) => on.message.push(fn) },
      onDisconnect: { addListener: (fn) => on.disconnect.push(fn) },
    };
    for (const fn of connect) fn(port);
    for (const fn of on.message) fn({ type: "AUTODOM_SIDEPANEL_HELLO", windowId });
    return got;
  };
  return { sw, opened, injected, toTabs, toPages, panel, command: async (name) => (await command(name), settle()) };
}
const RUN = (sw) => sw.run('_startAgentRunHandle("sidepanel:1").runId');

test("a page that loads gets no chat code", async () => {
  const { sw, injected, toTabs } = await start();
  const tab = sw.tabs.get(1);
  for (const fn of sw.chrome.tabs.onUpdated.listeners) await fn(1, { status: "complete" }, tab);
  await settle();
  assert.deepEqual(injected, []);
  assert.deepEqual(toTabs.map((m) => m.type), ["SHOW_SESSION_BORDER"]);

  const worker = read("../extension/background/service-worker.js");
  assert.doesNotMatch(worker, /content\/chat-panel/, "the worker never injects the chat");
  const manifest = JSON.parse(read("../extension/manifest.json"));
  assert.deepEqual(manifest.content_scripts.flatMap((c) => c.js), ["common/webext-api.js", "content/session-border.js"]);
});

test("both shortcuts use the side panel; L puts the cursor in the prompt and never closes it", async () => {
  const { opened, panel, command, toTabs, injected } = await start();
  await command("toggle-inline-ai");
  assert.deepEqual(plain(opened), [{ windowId: 1 }]);
  const port = panel(1);
  assert.deepEqual(port, [{ type: "AUTODOM_SIDEPANEL_FOCUS" }], "asked once the panel is there");
  await command("toggle-inline-ai");
  assert.deepEqual(port.map((m) => m.type), ["AUTODOM_SIDEPANEL_FOCUS", "AUTODOM_SIDEPANEL_FOCUS"]);
  await command("toggle-chat-panel");
  assert.equal(port.at(-1).type, "AUTODOM_SIDEPANEL_CLOSE", "K still toggles");
  assert.equal(opened.length, 1);
  assert.deepEqual([toTabs, injected], [[], []], "nothing goes into the page");
  assert.match(read("../extension/sidepanel/bootstrap.js"), /AUTODOM_SIDEPANEL_FOCUS/);
});

test("a chat run shows the indicator in the tab the user looks at, and only while it runs", async () => {
  const { sw, injected, toTabs } = await start();
  const runId = RUN(sw);
  await settle();
  assert.deepEqual(plain(injected), [{ tabId: 1, files: ["content/run-indicator.js"] }]);
  assert.deepEqual(toTabs.filter((m) => m.type === "AGENT_RUN_STATE_CHANGED").map((m) => [m.tabId, m.active]), [[1, true]]);
  // The page reloads mid-run: the indicator comes back.
  for (const fn of sw.chrome.tabs.onUpdated.listeners) await fn(1, { status: "complete" }, sw.tabs.get(1));
  await settle();
  assert.equal(injected.length, 2);
  injected.length = 0;
  sw.run(`_endAgentRunHandle(${JSON.stringify(runId)})`);
  await settle();
  assert.equal(toTabs.at(-1).active, false);
  assert.deepEqual(injected, [], "nothing is injected to say that a run ended");
});

test("prompts go to the side panel, never to a tab", async () => {
  const { sw, toTabs, toPages, panel } = await start();
  await assert.rejects(sw.run('_sendToPanel(1, { type: "X" })'), /No chat panel/);
  panel(1);
  sw.ctx.__ctx = null;
  const asked = sw.run('_askChatUser("sidepanel:1", { type: "ACTION_GATE_REQUEST", requestId: "g1", toolName: "click", origin: "https://a.test" })');
  await asked;
  assert.equal(toPages.at(-1).type, "ACTION_GATE_REQUEST");
  assert.ok(!toTabs.some((m) => m.type === "ACTION_GATE_REQUEST"));
  assert.doesNotMatch(read("../extension/background/action-gate.js"), /tabs\.sendMessage/);
});

test("with no side panel open the question waits like any other approval", async () => {
  const { sw } = await start();
  const PANEL = { id: sw.chrome.runtime.id, url: sw.run('chrome.runtime.getURL("sidepanel/index.html")') };
  sw.ctx.__q = { origin: "https://a.test", pageUrl: "https://a.test/", toolName: "click", params: { selector: "#a" }, notify: null };
  sw.run('__q.notify = (request) => _askChatUser("sidepanel", request)');
  const decision = sw.run("AutoDOMActionGate.requestDecision(__q)");
  await settle();
  const ask = (message) =>
    new Promise((resolve) => {
      for (const fn of sw.chrome.runtime.onMessage.listeners) fn(message, PANEL, resolve);
    });
  const { approvals } = plain(await ask({ type: "APPROVALS_LIST" }));
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].tool, "click");
  assert.equal(approvals[0].domain, "a.test");
  assert.equal((await ask({ type: "APPROVAL_DECIDE", clientId: approvals[0].clientId, confirmId: approvals[0].confirmId, approved: true })).ok, true);
  assert.equal((await decision).allowed, true);
  assert.ok(!sw.ws.sent.some((m) => m.type === "APPROVAL_DECISION"), "this one is not the bridge's");
});

test("what older versions left in a page's sessionStorage is removed", () => {
  const border = read("../extension/content/session-border.js");
  for (const key of ["__autodom_chat_messages", "__autodom_chat_history", "__autodom_chat_open"]) assert.ok(border.includes(key), key);
  assert.ok(existsSync(new URL("../extension/content/run-indicator.js", import.meta.url)));
});
