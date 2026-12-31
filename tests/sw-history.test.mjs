// Back and forward in the real worker: they go to the neighbouring entry of the tab's
// history, by the debugger session the tab already has or by the page's own history, and
// never open a session for it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { event, plain, ready } from "./helpers/sw-harness.mjs";

const EVENTS = ["onBeforeNavigate", "onCommitted", "onHistoryStateUpdated", "onReferenceFragmentUpdated", "onErrorOccurred"];

// goes(chrome, step): what the browser does when a page's own history is asked.
async function load({ goes, session = false, entries = 3, index = 1, ...page } = {}) {
  const asked = { go: [], attach: 0, goBack: 0, goForward: 0 };
  let chrome;
  const sw = await ready({
    local: { "autodom.features": { dialogWatch: "off" } },
    ...page,
    setup(c, ctx) {
      chrome = c;
      c.webNavigation = Object.fromEntries([...EVENTS, "onDOMContentLoaded", "onCompleted"].map((name) => [name, event()]));
      c.debugger && (c.debugger.attach = async () => void asked.attach++);
      c.tabs.goBack = async () => void asked.goBack++;
      c.tabs.goForward = async () => void asked.goForward++;
      page.setup?.(c, ctx, asked);
    },
    scripts: {
      _pageHistoryLength: () => entries,
      _pageStepHistory: ([step]) => {
        asked.go.push(step);
        goes?.(chrome, step);
        return true;
      },
      ...page.scripts,
    },
    cdp: {
      "Page.getNavigationHistory": () => ({ currentIndex: index, entries: Array.from({ length: entries }, (_, id) => ({ id: 100 + id, url: PREVIOUS })) }),
      "Page.navigateToHistoryEntry": () => (setTimeout(() => goes?.(chrome, 0), 5), {}),
      ...page.cdp,
    },
  });
  if (session) {
    sw.run("_debuggerAttached.add(1); _dialogWatchTabs.add(1)");
  }
  return { ...sw, asked };
}
const PREVIOUS = "https://crm.test/";
const fire = (chrome, name, more) => chrome.webNavigation[name].fire({ tabId: 1, frameId: 0, url: PREVIOUS, transitionQualifiers: [], ...more });
const steps = (chrome) => {
  fire(chrome, "onBeforeNavigate");
  fire(chrome, "onCommitted", { transitionQualifiers: ["forward_back"] });
};
// The page goes somewhere by itself.
const leaves = (chrome) => {
  fire(chrome, "onBeforeNavigate", { url: "https://crm.test/own" });
  fire(chrome, "onCommitted", { url: "https://crm.test/own" });
};
const back = { action: "back" };

test("back and forward use the page's own history where there is no session, and open none", async () => {
  const sw = await load({ goes: steps });
  assert.deepEqual(plain((await sw.tool("navigate", back)).result), { success: true, action: "back" });
  assert.deepEqual(plain((await sw.tool("navigate", { action: "forward" })).result), { success: true, action: "forward" });
  assert.deepEqual(plain((await sw.tool("browser_navigate_back", {})).result), { success: true, action: "back" });
  assert.deepEqual(sw.asked, { go: [-1, 1, -1], attach: 0, goBack: 0, goForward: 0 });
  assert.equal(sw.calls.find((c) => c.name === "_pageStepHistory").world, "ISOLATED", "a page cannot replace what is called");
});

test("back and forward go by the session a tab already has", async () => {
  const sw = await load({ goes: steps, session: true });
  assert.equal((await sw.tool("navigate", back)).result.success, true);
  assert.equal((await sw.tool("navigate", { action: "forward" })).result.success, true);
  assert.deepEqual(plain(sw.cdp.filter((c) => c.method === "Page.navigateToHistoryEntry").map((c) => c.params)), [{ entryId: 100 }, { entryId: 102 }]);
  assert.deepEqual(sw.asked, { go: [], attach: 0, goBack: 0, goForward: 0 });
});

test("a tab whose debugging bar the user closed gets no new session", async () => {
  const always = { local: { "autodom.features": { dialogWatch: "always" } } };
  const closed = await load({ goes: steps, ...always });
  closed.run("_stepDisabledTabs.add(1)");
  assert.equal((await closed.tool("navigate", back)).result.success, true);
  assert.deepEqual([closed.asked.attach, closed.asked.go], [0, [-1]]);
  // The same tab without that: the setting opens one, as for every navigation.
  const open = await load({ goes: steps, ...always });
  assert.equal((await open.tool("navigate", back)).result.success, true);
  assert.deepEqual([open.asked.attach, open.asked.go], [1, []]);
});

test("entries of the same document count, and other tabs' navigations do not", async () => {
  for (const name of ["onHistoryStateUpdated", "onReferenceFragmentUpdated"]) {
    const sw = await load({ goes: (c) => c.webNavigation[name].fire({ tabId: 1, frameId: 0, transitionQualifiers: ["forward_back"] }) });
    assert.equal((await sw.tool("navigate", back)).result.success, true, name);
  }
  const sw = await load({
    goes: (c) => {
      c.webNavigation.onBeforeNavigate.fire({ tabId: 2, frameId: 0 });
      c.webNavigation.onBeforeNavigate.fire({ tabId: 1, frameId: 7 });
      c.webNavigation.onHistoryStateUpdated.fire({ tabId: 1, frameId: 0, transitionQualifiers: [] });
    },
  });
  assert.match((await sw.tool("navigate", back)).result.error, /no previous page/i);
});

test("the first and the last entry: a clear error", async () => {
  const first = await load({ session: true, index: 0 });
  assert.match((await first.tool("navigate", back)).result.error, /no previous page/i);
  const last = await load({ session: true, index: 2 });
  assert.match((await last.tool("navigate", { action: "forward" })).result.error, /no next page/i);
  assert.equal(last.cdp.some((c) => c.method === "Page.navigateToHistoryEntry"), false);

  const only = await load({ entries: 1 });
  const { result, ms } = await only.tool("navigate", back);
  assert.match(result.error, /no previous page/i);
  assert.ok(ms < 1000, `a history of one page needs no wait, it took ${ms} ms`);
  const end = await load({ entries: 3 }); // the page cannot say where in its history it is
  assert.match((await end.tool("navigate", { action: "forward" })).result.error, /no next page/i);
  // Nothing is left behind.
  for (const name of EVENTS) assert.equal(end.chrome.webNavigation[name].listeners.length, only.chrome.webNavigation[name].listeners.length, name);
});

test("a page that asks before it is left: the reply names the dialog", async () => {
  const sw = await load({ session: true, goes: (c) => c.debugger.onEvent.fire({ tabId: 1 }, "Page.javascriptDialogOpening", { type: "beforeunload", message: "" }) });
  const { result } = await sw.tool("navigate", back);
  assert.equal(result.interrupted, "dialog");
  assert.equal(result.page_changes.dialog.type, "beforeunload");
  assert.match(result.hint, /handle_dialog/);
});

test("an address or a reload, on a page that asks before it is left: the reply names the dialog at once", async () => {
  for (const params of [{ url: "https://crm.test/new" }, { action: "reload" }]) {
    const asks = (c) => async (id) => (setTimeout(() => c.debugger.onEvent.fire({ tabId: 1 }, "Page.javascriptDialogOpening", { type: "beforeunload", message: "" }), 20), { id, status: "loading" });
    const sw = await load({ session: true, setup: (c) => (c.tabs.update = c.tabs.reload = asks(c)) });
    const { result, ms } = await sw.tool("navigate", { ...params, timeout: 3000 });
    assert.equal(result.interrupted, "dialog", JSON.stringify(result));
    assert.equal(result.page_changes.dialog.type, "beforeunload");
    assert.match(result.hint, /handle_dialog/);
    assert.equal(result.action, params.action);
    assert.ok(ms < 1500, `it took ${ms} ms`);
  }
});

test("a page that asks, in a tab without a session: an error that says the page is blocked", async () => {
  const sw = await load({ goes: (c) => (c.scripting.executeScript = () => new Promise(() => {})) });
  const { result } = await sw.tool("navigate", back);
  assert.equal(result.error, "PAGE_BLOCKED");
  assert.match(result.hint, /leave|dialog/);
});

test("a session that is gone falls back on the page's history", async () => {
  const sw = await load({ session: true, goes: steps, cdp: { "Page.getNavigationHistory": () => { throw new Error("Debugger is not attached to the tab with id: 1."); } } });
  assert.equal((await sw.tool("navigate", back)).result.success, true);
  assert.deepEqual(sw.asked.go, [-1]);
});

test("a page AutoDOM may not touch: the browser's own back, and its refusal is explained", async () => {
  const refuse = { scripts: { _pageHistoryLength: () => { throw new Error("Cannot access a chrome:// URL"); } } };
  const works = await load({ ...refuse, setup: (c, _, asked) => (c.tabs.goBack = async () => (asked.goBack++, steps(c))) });
  assert.equal((await works.tool("navigate", back)).result.success, true);
  assert.equal(works.asked.goBack, 1);
  const fails = await load({ ...refuse, setup: (c) => (c.tabs.goBack = async () => { throw new Error("Cannot find a next page in history."); }) });
  assert.match((await fails.tool("navigate", back)).result.error, /navigate \{url\}/);
});

test("Firefox has no history commands: a session there makes no difference", async () => {
  const sw = await load({ gecko: true, goes: steps });
  sw.run("_debuggerAttached.add(1)");
  assert.equal((await sw.tool("navigate", back)).result.success, true);
  assert.deepEqual(sw.asked.go, [-1]);
});

// ─── Only a step that happened is a success ──────────────────

test("a page that navigates by itself is not the step, with and without a session", async () => {
  for (const session of [false, true]) {
    const sw = await load({ session, goes: leaves });
    const { result } = await sw.tool("navigate", back);
    assert.equal(result.success, undefined);
    assert.match(result.error, /did not go back: .*by itself.*crm\.test\/own/);
    // The step comes through after all.
    const late = await load({ session, goes: (c) => (leaves(c), setTimeout(() => steps(c), 100)) });
    assert.equal((await late.tool("navigate", back)).result.success, true);
  }
});

test("a session: nothing began, so nothing is claimed; the tab's own history has the last word", async () => {
  const nothing = await load({ session: true });
  const { result } = await nothing.tool("navigate", back);
  assert.equal(result.success, undefined);
  assert.match(result.error, /not known|may still/);
  let index = 1;
  const unseen = await load({ session: true, cdp: {
    "Page.getNavigationHistory": () => ({ currentIndex: index, entries: [100, 101, 102].map((id) => ({ id, url: PREVIOUS })) }),
    "Page.navigateToHistoryEntry": () => ((index = 0), {}),
  } });
  assert.equal((await unseen.tool("navigate", back)).result.success, true);
});

test("a slow page that has begun to load is no error, and only a session knows it is the right one", async () => {
  const begins = (c) => fire(c, "onBeforeNavigate");
  const slow = { ...back, timeout: 300 };
  const known = (await (await load({ session: true, goes: begins })).tool("navigate", slow)).result;
  assert.deepEqual([known.success, known.loaded, known.error], [true, false, undefined]);
  assert.match(known.note, /still loading/);
  const other = (await (await load({ session: true, goes: (c) => fire(c, "onBeforeNavigate", { url: "https://crm.test/own" }) })).tool("navigate", slow)).result;
  assert.deepEqual([other.success, other.error], [undefined, undefined]);
  // The browser already counts an entry it is still loading as the current one.
  let index = 1;
  const redirected = (await (await load({ session: true, cdp: {
    "Page.getNavigationHistory": () => ({ currentIndex: index, entries: [100, 101, 102].map((id) => ({ id, url: PREVIOUS })) }),
    "Page.navigateToHistoryEntry": (_, c) => ((index = 0), fire(c, "onBeforeNavigate", { url: "https://crm.test/redirected" }), {}),
  } })).tool("navigate", slow)).result;
  assert.deepEqual([redirected.success, redirected.loaded], [true, false]);
  const unknown = (await (await load({ goes: begins })).tool("navigate", slow)).result;
  assert.deepEqual([unknown.success, unknown.error], [undefined, undefined]);
  assert.match(unknown.note, /not known/);
  // It is waited for.
  const arrives = await load({ goes: (c) => (begins(c), setTimeout(() => steps(c), 2300)) });
  const { result, ms } = await arrives.tool("navigate", back);
  assert.equal(result.success, true);
  assert.ok(ms >= 2200);
});

test("the address of a page that came instead, or could not be loaded, shows no secret", async () => {
  const url = "https://crm.test/own?access_token=s3cret-value-1234567890";
  let sw;
  for (const goes of [
    (c) => (fire(c, "onBeforeNavigate", { url }), fire(c, "onCommitted", { url })),
    (c) => (fire(c, "onBeforeNavigate", { url }), sw.tabs.set(1, { ...sw.tabs.get(1), url }), fire(c, "onErrorOccurred", { url, error: "net::ERR_FAILED" })),
  ]) {
    sw = await load({ goes });
    const text = JSON.stringify((await sw.tool("navigate", back)).result);
    assert.match(text, /crm\.test\/own/);
    assert.doesNotMatch(text, /s3cret/);
  }
});

test("a page that cannot be loaded: a session knows, else it is said that nobody does", async () => {
  const fails = (sw) => (c) => {
    fire(c, "onBeforeNavigate");
    sw.tabs.set(1, { ...sw.tabs.get(1), url: PREVIOUS });
    fire(c, "onErrorOccurred", { error: "net::ERR_CONNECTION_REFUSED" });
    fire(c, "onCommitted"); // Firefox, and without saying what it was
  };
  let sw;
  sw = await load({ goes: (c) => fails(sw)(c) });
  const { result, ms } = await sw.tool("navigate", back);
  assert.deepEqual([result.success, result.error], [undefined, undefined], JSON.stringify(result));
  assert.match(result.note, /could not be loaded.*not known/);
  assert.ok(ms < 1500, `nothing more to wait for, it took ${ms} ms`);
});

test("an address or a reload in a tab without a session, on a page that then blocks: PAGE_BLOCKED, no success", async () => {
  for (const params of [{ url: "https://crm.test/new" }, { action: "reload" }]) {
    const go = (c) => async (id) => ((c.scripting.executeScript = () => new Promise(() => {})), { id, status: "loading" });
    const sw = await load({ setup: (c) => (c.tabs.update = c.tabs.reload = go(c)) });
    sw.tabs.set(1, { ...sw.tabs.get(1), status: "loading" });
    const { result } = await sw.tool("navigate", { ...params, timeout: 400 });
    assert.equal(result.error, "PAGE_BLOCKED", JSON.stringify(result));
    assert.match(result.hint, /busy, or ask in a dialog whether to leave it: ask the user/);
    assert.equal(result.success, undefined);
    assert.equal(sw.asked.attach, 0, "no session is opened for it");
  }
});

test("a page that is only slow to load is still loading, not blocked", async () => {
  for (const session of [false, true]) {
    const sw = await load({ session, setup: (c) => (c.tabs.update = async (id) => ({ id, status: "loading" })) });
    sw.tabs.set(1, { ...sw.tabs.get(1), status: "loading" });
    const run = sw.chrome.scripting.executeScript;
    // A script that waits for the page to be ready gets no answer while it loads.
    sw.chrome.scripting.executeScript = (call) => (call.injectImmediately ? run(call) : new Promise(() => {}));
    const { result } = await sw.tool("navigate", { url: "https://crm.test/new", timeout: 400 });
    assert.deepEqual([result.error, result.success, result.loaded], [undefined, true, false], JSON.stringify(result));
    assert.match(result.note, /still loading/);
  }
});

// ─── Where only "ok" is looked at ────────────────────────────

// Nobody knows whether the page that cannot be loaded is the previous one.
async function unknown() {
  const sw = await load({ goes: (c) => {
    fire(c, "onBeforeNavigate");
    sw.tabs.set(1, { ...sw.tabs.get(1), url: PREVIOUS });
    fire(c, "onErrorOccurred", { error: "net::ERR_CONNECTION_REFUSED" });
  } });
  return sw;
}
const NOT_KNOWN = /could not be loaded.*not known/;

test("a batch stops at a step back that is not known to have worked, and passes the note on", async () => {
  const actions = [{ tool: "navigate", params: back }, { tool: "list_tabs" }];
  const { result } = await (await unknown()).tool("batch_actions", { actions });
  assert.deepEqual([result.ok, result.executed, result.skipped, result.results[0].result.ok], [false, 1, 1, false], JSON.stringify(result));
  assert.match(result.results[0].result.note, NOT_KNOWN);
  const all = (await (await unknown()).tool("batch_actions", { actions, stopOnError: false })).result;
  assert.deepEqual([all.ok, all.results.map((r) => r.result.ok)], [false, [false, true]]);
  // A step that is known, and only slow, is none of these.
  const slow = await load({ session: true, goes: (c) => fire(c, "onBeforeNavigate") });
  const known = (await slow.tool("batch_actions", { actions: [{ tool: "navigate", params: { ...back, timeout: 200 } }, actions[1]] })).result;
  assert.deepEqual([known.ok, known.executed, known.results[0].result.loaded], [true, 2, false], JSON.stringify(known));
});

test("the chat agent: such a step has failed in every mode, and the model reads the note", async () => {
  for (const [mode, provider, first] of [
    ["quick", "openai", "N back\n<<END>>"],
    ["vision-plan", "openai", JSON.stringify({ steps: [{ tool: "navigate", args: back }, { tool: "scroll", args: {} }] })],
    [null, "openai", [["navigate", back]]],
    [null, "anthropic", [["navigate", back]]],
  ]) {
    const what = `${mode} ${provider}`;
    const sw = await unknown();
    const asked = [];
    const events = [];
    const turns = [first, mode === "quick" ? "<<END>>" : "done"];
    const answer = async ({ messagesOverride }) => {
      asked.push(JSON.stringify(messagesOverride));
      const turn = turns.shift();
      const toolCalls = typeof turn === "string" ? [] : turn.map(([name, args], i) => ({ id: `t${i}`, name, arguments: JSON.stringify(args) }));
      return { response: typeof turn === "string" ? turn : "", toolCalls, assistantMessage: { role: "assistant", content: "" }, assistantContent: [{ type: "text", text: "." }] };
    };
    Object.assign(sw.run("AutoDOMProviders"), { callOpenAI: answer, callAnthropic: answer });
    sw.run("AutoDOMActionGate.requestDecision = async () => ({ allowed: true })");
    sw.chrome.runtime.sendMessage = async (message) => void (message.event?.phase === "end" && events.push(message.event));
    sw.ctx.__chat = { providerType: provider, text: "go", context: {}, conversationHistory: [], initialTabId: 1, panelSurface: "sidepanel", attachments: [], mode };
    const reply = await sw.run("runAgentLoop(__chat)");
    const navigations = (list) => list.filter((c) => /navigate/.test(c.tool)).map((c) => c.ok);
    assert.deepEqual([...navigations(reply.toolCalls)], [false], what);
    assert.deepEqual(navigations(events), [false], what);
    assert.match(events.find((e) => /navigate/.test(e.tool)).error, NOT_KNOWN, what);
    assert.equal(reply.toolCalls.some((c) => c.tool === "scroll"), false, "the plan stops there");
    assert.match(asked[1], NOT_KNOWN, what);
    if (provider === "anthropic") assert.match(asked[1], /"is_error":true/);
  }
});

test("the panel's event of a bridge call: a batch with a failed step is not ok, and says why", async () => {
  const sw = await load({});
  const events = [];
  sw.run("pendingAiRequests.set(1, { runId: 'r', panelTabId: _panelSurface({ panelWindowId: 7 }) })");
  sw.chrome.runtime.sendMessage = async (message) => void (message.event?.phase === "end" && events.push(message.event));
  const steps = (...tools) => ({ actions: tools.map((tool) => ({ tool, args: {} })), stopOnError: false });
  const { result } = await sw.tool("batch_actions", steps("list_tabs", "no_such_tool", "list_tabs"));
  assert.deepEqual([result.ok, result.error, result.executed], [false, undefined, 3], "the reply stays as it is");
  await sw.tool("batch_actions", steps("list_tabs"));
  assert.deepEqual(events.map((e) => e.ok), [false, true]);
  assert.match(events[0].error, /^Step 1 \(no_such_tool\) failed: batch_actions cannot run tool/);
  assert.equal(events[1].error, undefined);
});

// ─── Never two steps ─────────────────────────────────────────

test("an error after the page was asked to step: no second way is tried", async () => {
  for (const message of ["Something new in this browser", "The tab was closed.", "Frame with ID 0 was removed."]) {
    const sw = await load({ scripts: { _pageStepHistory: () => { throw new Error(message); } } });
    const { result } = await sw.tool("navigate", back);
    assert.deepEqual([sw.asked.goBack, result.success], [0, undefined], message);
    assert.match(result.error, /not known whether the tab went back/);
  }
  const went = await load({ scripts: { _pageStepHistory: () => { throw new Error("Frame with ID 0 was removed."); } } });
  setTimeout(() => steps(went.chrome), 50);
  assert.equal((await went.tool("navigate", back)).result.success, true, "it did step, and that was seen");
});

test("an error after the session was told to step: no second way is tried either", async () => {
  const sw = await load({ session: true, cdp: { "Page.navigateToHistoryEntry": () => { throw new Error("Detached while handling command."); } } });
  const { result } = await sw.tool("navigate", back);
  assert.deepEqual([sw.asked.go, sw.asked.goBack, result.success], [[], 0, undefined]);
  assert.match(result.error, /not known whether the tab went back/);
});

test("a page that is blocked before it is asked is not asked", async () => {
  const sw = await load({ goes: steps, scripts: { _pageHistoryLength: () => new Promise(() => {}) } });
  const run = sw.chrome.scripting.executeScript;
  sw.chrome.scripting.executeScript = (call) => (call.func.name === "func" || call.func.name === "" ? new Promise(() => {}) : run(call));
  const { result } = await sw.tool("navigate", back);
  assert.equal(result.error, "PAGE_BLOCKED");
  assert.deepEqual(sw.asked.go, []);
});

// ─── A page that is left ─────────────────────────────────────

test("a page function that is still running when its page is left for the back/forward cache ends the call", async () => {
  // The browser keeps the page as it stood, so that function never answers.
  const sw = await load();
  sw.chrome.scripting.executeScript = () => new Promise(() => {});
  const call = () => sw.run("executeInTab(1, () => 1, [])");
  const commit = (more) => fire(sw.chrome, "onCommitted", more);
  const settles = (promise, ms) => Promise.race([promise, new Promise((r) => setTimeout(r, ms, "waits"))]);

  // A page from before this worker started: it has seen no navigation of the tab.
  const pending = call();
  await settles(pending, 20);
  commit({ frameId: 3 });
  commit({ tabId: 2 });
  assert.equal(await settles(pending, 900), "waits", "frames and other tabs do not count");
  commit();
  assert.equal(await settles(pending, 1500), null, "null, as from a page that was thrown away");

  // A tab just opened with an address has no page yet: Chromium runs the function in the one that comes.
  sw.tabs.set(1, { ...sw.tabs.get(1), url: "", pendingUrl: PREVIOUS });
  const early = call();
  await settles(early, 20);
  commit();
  assert.equal(await settles(early, 900), "waits", "it belongs to the new page");
  commit();
  assert.equal(await settles(early, 1500), null, "and ends with that one");
  assert.equal(sw.run("_runningInPage.size"), 0, "nothing is kept");
});
