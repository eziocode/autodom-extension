// Every message to the worker is checked against who sent it, before any handler.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadSw, plain } from "./helpers/sw-harness.mjs";

const ID = "autodom-test";
const ROOT = `chrome-extension://${ID}/`;
const SENDERS = {
  panel: { id: ID, url: `${ROOT}sidepanel/index.html` },
  settings: { id: ID, url: `${ROOT}popup/popup.html?embedded=1` },
  offscreen: { id: ID, url: `${ROOT}offscreen.html` },
  page: { id: ID, url: "https://a.test/x", tab: { id: 1 } },
  "panel page in a tab": { id: ID, url: `${ROOT}sidepanel/index.html`, tab: { id: 1 } },
  "settings page in a tab": { id: ID, url: `${ROOT}popup/popup.html`, tab: { id: 1 } },
  "another page of ours": { id: ID, url: `${ROOT}other.html` },
  "another extension": { id: "someone-else", url: `${ROOT}sidepanel/index.html` },
  nobody: {},
};

async function start() {
  const sw = loadSw({
    setup(chrome) {
      chrome.runtime.id = ID;
      chrome.runtime.getURL = (p) => ROOT + String(p).replace(/^\//, "");
    },
  });
  await new Promise((r) => setTimeout(r, 25));
  const send = (message, sender) =>
    new Promise((resolve) => {
      let waits = false;
      for (const fn of sw.chrome.runtime.onMessage.listeners) waits = fn(message, sender, (r) => resolve(plain(r ?? null))) === true || waits;
      if (!waits) setTimeout(() => resolve(undefined), 40);
    });
  return { sw, send, Senders: sw.run("AutoDOMSenders") };
}
const refused = (r) => r?.ok === false && /not accepted from here/.test(r.error || "");

test("every type the worker handles is listed, and no other", async () => {
  const { Senders } = await start();
  const worker = readFileSync(new URL("../extension/background/service-worker.js", import.meta.url), "utf8");
  const handled = new Set();
  for (const start of [...worker.matchAll(/^chrome\.runtime\.onMessage\.addListener\(/gm)].map((m) => m.index)) {
    const body = worker.slice(start, worker.indexOf("\n});\n", start));
    for (const m of body.matchAll(/(?:message|msg)\.type === "([A-Z_]+)"/g)) handled.add(m[1]);
  }
  const listed = new Set(Object.values(plain(Senders.TYPES)).flat());
  assert.ok(handled.size > 40, `${handled.size}`);
  assert.deepEqual([...handled].filter((t) => !listed.has(t)).sort(), [], "handled but not listed");
  assert.deepEqual([...listed].filter((t) => !handled.has(t)).sort(), [], "listed but not handled");
});

test("what a page's dialogs send is for the Firefox file alone, and only from a page", async () => {
  const { send, Senders } = await start();
  for (const type of plain(Senders.DIALOGS)) assert.equal(await send({ type }, SENDERS.page), undefined, "the worker leaves the answer to it");
  const sw = loadSw({ gecko: true });
  await new Promise((r) => setTimeout(r, 25));
  const ours = (sender) => sw.chrome.runtime.onMessage.listeners.map((fn) => fn({ type: "AUTODOM_DIALOG_HOOK" }, sender, () => {})).filter((r) => r !== undefined && r !== false);
  const { id } = sw.chrome.runtime;
  const tab = { id: 1 };
  assert.equal(ours({ id, url: "https://a.test/", tab }).length, 1);
  assert.equal(ours({ id, url: sw.chrome.runtime.getURL("sidepanel/index.html"), tab }).length, 0);
  assert.equal(ours({ id: "someone-else", url: "https://a.test/", tab }).length, 0);
});

test("who is who", async () => {
  const { Senders } = await start();
  const kind = (s) => Senders.senderKind(s, { extensionId: ID, root: ROOT });
  const got = Object.fromEntries(Object.entries(SENDERS).map(([name, s]) => [name, kind(s)]));
  assert.deepEqual(got, {
    panel: "panel", settings: "panel", offscreen: "offscreen", page: "page",
    "panel page in a tab": null, "settings page in a tab": null, "another page of ours": null, "another extension": null, nobody: null,
  });
  assert.equal(kind({ id: ID, url: `${ROOT}popup/popup.html.evil` }), null);
});

test("a web page cannot change settings, call tools, chat or answer prompts", async () => {
  const { sw, send, Senders } = await start();
  const before = sw.calls.length;
  for (const type of Senders.TYPES.panel) {
    if (type === "STOP_AGENT_RUN") continue;
    for (const name of ["page", "panel page in a tab", "settings page in a tab", "offscreen", "another extension", "nobody"]) {
      const r = await send({ type, tool: "execute_code", params: { code: "1" }, patch: { enabled: false } }, SENDERS[name]);
      assert.ok(refused(r), `${type} from ${name}: ${JSON.stringify(r)}`);
    }
  }
  assert.equal(sw.calls.length, before, "nothing ran");
});

test("the side panel and the settings page still work", async () => {
  const { send } = await start();
  assert.equal((await send({ type: "ACTION_GATE_UPDATE_SETTINGS", patch: { silentReads: false } }, SENDERS.settings)).ok, true);
  assert.equal((await send({ type: "ACTION_GATE_GET_STATE" }, SENDERS.settings)).settings.silentReads, false);
  assert.equal((await send({ type: "GET_ACTIVE_RUN" }, SENDERS.panel)).active, false);
  assert.equal((await send({ type: "SW_KEEPALIVE" }, SENDERS.offscreen)).ok, true);
});

test("a page can take over its own tab, and stop only the run it shows", async () => {
  const { sw, send } = await start();
  assert.equal((await send({ type: "AUTODOM_TAKEOVER", on: true, tabId: 99 }, SENDERS.page)).tabId, 1);
  const runId = sw.run('_startAgentRunHandle("sidepanel").runId');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await send({ type: "STOP_AGENT_RUN", runId: "guess" }, SENDERS.page)).ok, false);
  assert.equal((await send({ type: "STOP_AGENT_RUN" }, SENDERS.page)).ok, false);
  assert.equal(sw.run("_activeAgentRun.aborted"), false);
  assert.equal((await send({ type: "STOP_AGENT_RUN", runId }, SENDERS.page)).ok, true);
  assert.equal(sw.run("_activeAgentRun.aborted"), true);
});

test("a type nobody listed gets no answer from the worker", async () => {
  const { send } = await start();
  assert.equal(await send({ type: "SOMETHING_NEW" }, SENDERS.panel), undefined);
  assert.equal(await send({ __autodom_recorder: true, type: "AUTODOM_REC_STOP" }, SENDERS.panel), undefined, "that one is the offscreen document's");
  assert.equal(await send(null, SENDERS.panel), undefined);
});
