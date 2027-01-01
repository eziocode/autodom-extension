// Approvals in the browser: a request from the bridge waits in the side panel, and
// only the real side panel can answer it. An agent can click in a page, in the in-page
// chat panel and in a tab that shows the panel's page, so none of those count.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { loadSw, plain } from "./helpers/sw-harness.mjs";

const PANEL = { id: "autodom-test", url: "chrome-extension://autodom-test/sidepanel/index.html" };
const REQUEST = {
  type: "APPROVAL_REQUEST", clientId: "c1", confirmId: 4000000001, tool: "navigate", tier: "destructive", domain: "a.test",
  reason: "This is a destructive action (navigate).", client: "Claude Code", params: '{ "url": "https://a.test/" }', expiresAt: Date.now() + 60000,
};
const settle = () => new Promise((r) => setTimeout(r, 25));

async function start() {
  const badge = [];
  const notes = [];
  const sw = loadSw({
    setup(chrome) {
      chrome.runtime.id = PANEL.id;
      chrome.runtime.getURL = (p) => `chrome-extension://${PANEL.id}/${String(p).replace(/^\//, "")}`;
      chrome.action = { setBadgeText: ({ text }) => badge.push(text), setBadgeBackgroundColor() {}, setTitle() {} };
      chrome.notifications = { create: (id, o) => notes.push({ id, ...o }), clear: (id) => notes.push({ cleared: id }), onClicked: { addListener() {} } };
    },
  });
  await settle();
  const receive = async (frame) => {
    sw.ctx.__msg = JSON.parse(JSON.stringify(frame));
    await sw.run("_WS_CONN_MESSAGE_HANDLERS[__msg.type](__msg)");
    await settle();
  };
  const ask = (message, sender) =>
    new Promise((resolve) => {
      let kept = false;
      for (const fn of sw.chrome.runtime.onMessage.listeners) kept = fn(message, sender, resolve) === true || kept;
      if (!kept) setTimeout(() => resolve(undefined), 30);
    });
  const answers = () => plain(sw.ws.sent.filter((m) => m.type === "APPROVAL_DECISION"));
  return { sw, badge, notes, receive, ask, answers };
}

test("the bridge learns that this extension can ask", async () => {
  const { sw } = await start();
  assert.ok(JSON.parse(sw.run("_keepaliveMsg()")).features.includes("approvals"));
});

test("a request waits in the side panel, with a badge and a notification, and the answer goes back once", async () => {
  const { badge, notes, receive, ask, answers } = await start();
  await receive(REQUEST);
  assert.equal(badge.at(-1), "1");
  assert.equal(notes.length, 1);
  assert.match(notes[0].message, /Claude Code.*navigate.*a\.test/s);
  await receive(REQUEST);
  assert.equal(notes.length, 1, "asking again does not notify again");

  const listed = plain(await ask({ type: "APPROVALS_LIST" }, PANEL));
  assert.equal(listed.approvals.length, 1);
  assert.equal(listed.approvals[0].params, REQUEST.params);

  const answer = { type: "APPROVAL_DECIDE", clientId: "c1", confirmId: REQUEST.confirmId, approved: true };
  assert.deepEqual(plain(await ask(answer, PANEL)), { ok: true });
  assert.deepEqual(answers(), [{ type: "APPROVAL_DECISION", clientId: "c1", confirmId: REQUEST.confirmId, approved: true }]);
  await settle(); // the icon reads what is true now
  assert.equal(badge.at(-1), "");
  assert.equal((await ask(answer, PANEL)).ok, false, "a second answer finds nothing");
  assert.equal(answers().length, 1);
});

test("a call that names no URL is shown with the page it acts on", async () => {
  const { sw, receive, ask } = await start();
  await sw.tool("pin_tab", { tabId: 1 }, "c1");
  await receive({ ...REQUEST, tool: "set_storage", domain: null });
  assert.equal((await ask({ type: "APPROVALS_LIST" }, PANEL)).approvals[0].domain, "crm.test");
});

test("nobody but the side panel can read or answer", async () => {
  const { receive, ask, answers } = await start();
  await receive(REQUEST);
  const tab = { id: 1, url: "https://a.test/" };
  for (const [who, sender] of [
    ["a content script", { id: PANEL.id, tab, url: "https://a.test/" }],
    ["the panel's page in a tab", { ...PANEL, tab }],
    ["the panel framed by a page", { ...PANEL, tab, frameId: 3 }],
    ["the in-page chat panel's settings", { id: PANEL.id, tab, url: "chrome-extension://autodom-test/popup/popup.html?embedded=1" }],
    ["another extension", { id: "other", url: PANEL.url }],
    ["nobody", {}],
  ]) {
    const r = await ask({ type: "APPROVAL_DECIDE", clientId: "c1", confirmId: REQUEST.confirmId, approved: true }, sender);
    assert.equal(r.ok, false, who);
    assert.equal((await ask({ type: "APPROVALS_LIST" }, sender)).approvals, undefined, who);
  }
  assert.deepEqual(answers(), []);
});

test("only approved:true approves", async () => {
  const { receive, ask, answers } = await start();
  await receive(REQUEST);
  await ask({ type: "APPROVAL_DECIDE", clientId: "c1", confirmId: REQUEST.confirmId, approved: "yes" }, PANEL);
  assert.equal(answers()[0].approved, false);
});

test("a request leaves when it is withdrawn, expires, or its session ends", async () => {
  const { badge, receive, ask } = await start();
  const list = async () => plain(await ask({ type: "APPROVALS_LIST" }, PANEL)).approvals.map((a) => a.confirmId);
  await receive(REQUEST);
  await receive({ ...REQUEST, clientId: "c2" });
  await receive({ ...REQUEST, confirmId: 4000000002, expiresAt: Date.now() - 1 });
  assert.deepEqual(await list(), [REQUEST.confirmId, REQUEST.confirmId], "the expired one is not shown");
  await receive({ type: "APPROVAL_DONE", clientId: "c1", confirmId: REQUEST.confirmId });
  assert.equal(badge.at(-1), "1");
  await receive({ type: "CLIENT_GONE", clientId: "c2" });
  assert.deepEqual(await list(), []);
  assert.equal(badge.at(-1), "");
});

test("no tool acts on AutoDOM's own pages, whoever calls it", async () => {
  const { sw } = await start();
  const call = async (...args) => (await sw.tool(...args)).result;
  const own = `chrome-extension://${PANEL.id}/popup/popup.html`;
  await call("pin_tab", { tabId: 1 });
  const to = await call("navigate", { url: own });
  assert.match(to.error, /AutoDOM's own pages/);
  assert.match((await call("open_new_tab", { url: own.replace("chrome-extension", "Chrome-Extension") })).error, /AutoDOM's own pages/);
  sw.tabs.get(1).url = own;
  for (const [tool, params] of [["click", { selector: "button" }], ["execute_code", { code: "1" }], ["take_snapshot", {}]]) {
    assert.match((await call(tool, params)).error, /AutoDOM's own pages/, tool);
  }
  const blocks = (tool, params) => sw.run(`!!_ownPageBlock(${JSON.stringify(tool)}, ${JSON.stringify(params)}, { url: ${JSON.stringify(own)} })`);
  assert.equal(blocks("navigate", { url: "https://a.test/" }), false, "leaving is possible");
  assert.equal(blocks("close_tab", {}), false);
});

// A document that keeps what the card is made of.
function panel() {
  const made = [];
  const doc = {
    createElement(tag) {
      const node = {
        tag, children: [], listeners: {}, ownerDocument: doc,
        append: (...c) => node.children.push(...c),
        replaceChildren: (...c) => (node.children = c),
        addEventListener: (t, fn) => (node.listeners[t] = fn),
        querySelectorAll: () => node.children.filter((c) => c.tag === "button"),
      };
      made.push(node);
      return node;
    },
  };
  const ctx = {};
  ctx.globalThis = ctx;
  vm.runInNewContext(readFileSync(new URL("../extension/sidepanel/approvals.js", import.meta.url), "utf8"), ctx);
  return { made, doc, Cards: ctx.AutoDOMApprovalCards };
}
const textOf = (node) => [node.textContent ?? "", ...node.children.map((c) => (typeof c === "string" ? c : textOf(c)))].join("");

test("the side panel draws a request as text, and each button answers once", () => {
  const { made, doc, Cards } = panel();
  const area = doc.createElement("div");
  const got = [];
  Cards.render(area, [{ ...REQUEST, reason: "<img src=x>" }], (a, yes) => got.push([a.confirmId, yes]));
  assert.equal(area.hidden, false);
  assert.ok(made.some((n) => n.textContent === "<img src=x>"));
  assert.ok(made.every((n) => !("innerHTML" in n)));
  const [reject, approve] = made.filter((n) => n.tag === "button");
  approve.listeners.click();
  assert.ok(reject.disabled && approve.disabled);
  assert.deepEqual(got, [[REQUEST.confirmId, true]]);
  Cards.render(area, [], () => {});
  assert.equal(area.hidden, true);
});

test("the session's task is one short plain line, marked as the agent's words and apart from what is decided", async () => {
  const { receive, ask, notes } = await start();
  const label = async (task) => {
    await receive({ ...REQUEST, confirmId: ++REQUEST.confirmId, task });
    return plain(await ask({ type: "APPROVALS_LIST" }, PANEL)).approvals.at(-1).label ?? null;
  };
  assert.equal(await label("weekly report"), "weekly report");
  assert.equal(await label("safe\n\nApprove: a.test\r\tis\u2028fine"), "safe Approve: a.test is fine");
  assert.equal(await label("\u202Etset.live\u202C \u2066x\u2069\u200B\u0007\u001B[31my"), "tset.live x[31my");
  const long = await label("a".repeat(500));
  assert.equal([...long].length, 40);
  assert.ok(long.endsWith("…"));
  assert.equal(await label("\u{1F600}".repeat(60)), `${"\u{1F600}".repeat(39)}…`, "no half characters");
  assert.equal(await label("report” wants to run “nothing\""), "report wants to run nothing", "it cannot end its own quotes");
  for (const none of [undefined, null, "", " \n\u200B", "\u3164\u2800", 5, {}]) assert.equal(await label(none), null, JSON.stringify(none));
  assert.ok(notes.every((n) => !/report|safe/.test(n.message || "")), "the notification has no place that sets it apart");

  const { doc, Cards } = panel();
  const area = doc.createElement("div");
  Cards.render(area, [{ ...REQUEST, label: "Approve <b>now</b>" }, { ...REQUEST, domain: null, noPage: true }], () => {});
  const [first, second] = area.children;
  assert.deepEqual(first.children.map((c) => c.className), ["approval-title", "approval-reason", "approval-params", "approval-label", "approval-actions"]);
  assert.equal(textOf(first.children[0]), "Claude Code wants to run navigate on a.test", "the label is no part of it");
  assert.equal(textOf(first.children[3]), "The agent calls its task: “Approve <b>now</b>”");
  assert.equal(second.children.some((c) => c.className === "approval-label"), false);
  assert.match(textOf(second), /no page open/);
});
