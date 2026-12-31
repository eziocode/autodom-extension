// workflow_run / workflow_run_many and the per-call context: the engine
// resolves the tab through the caller's context, and a cancelled call
// returns early with { status: "running", runId } while the run goes on.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(resolve(here, "../extension/background/workflow-engine.js"), "utf8");
const plain = (v) => JSON.parse(JSON.stringify(v));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function area() {
  const data = {};
  return {
    async get(key) {
      return key in data ? { [key]: structuredClone(data[key]) } : {};
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj)) data[k] = structuredClone(v);
    },
  };
}

function makeEnv({ stepMs = 0 } = {}) {
  const tabs = { 7: { id: 7, url: "https://x.test/", status: "complete" }, 8: { id: 8, url: "https://y.test/", status: "complete" } };
  let nextTab = 100;
  const chrome = {
    tabs: {
      async get(id) {
        if (!tabs[id]) throw new Error("no tab " + id);
        return { ...tabs[id] };
      },
      async update(id, props) {
        tabs[id] = { ...tabs[id], ...props };
        return { ...tabs[id] };
      },
    },
  };
  const sandbox = { setTimeout, clearTimeout, console, chrome, URL };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  const W = sandbox.AutoDOMWorkflow;
  const P = W._page;
  const seen = { getActiveTab: [], steps: [] };
  const engine = W.makeEngine({
    storage: { local: area(), session: area() },
    executeInTab: async (tabId, fn, args) => {
      if (fn === P._pageWfLib) return { ok: true };
      if (fn === P._pageWfDigest) return { url: tabs[tabId].url, title: "", textHash: 0, elementCount: 1, storageKeys: [], sessionKeys: [], cookieNames: [] };
      if (fn === P._pageWfRunStep) {
        if (stepMs) await sleep(stepMs);
        seen.steps.push({ tabId, id: args[0].locator && args[0].locator.id });
        return { ok: true, strategy: "id", after: args[0].locator };
      }
      throw new Error("unexpected page fn " + (fn && fn.name));
    },
    // The SW passes the tool call's context through to getActiveTab.
    getActiveTab: async (callCtx) => {
      seen.getActiveTab.push(callCtx);
      return chrome.tabs.get(callCtx && callCtx.tabId != null ? callCtx.tabId : 7);
    },
    waitForTabComplete: async (id) => chrome.tabs.get(id),
    openRunTab: async () => {
      const id = nextTab++;
      tabs[id] = { id, url: "about:blank", status: "complete" };
      return { ...tabs[id] };
    },
    closeRunTab: async (id) => {
      delete tabs[id];
    },
  });
  return { engine, seen };
}

const btn = (id) => ({ tag: "button", role: "button", accessibleName: id, id });

async function save(engine, n) {
  const steps = Array.from({ length: n }, (_, i) => ({ action: "click", locator: btn(`b${i}`) }));
  const r = await engine.handlers.workflow_save({ workflow: { name: `WF${n}`, steps }, parameterize: false });
  assert.equal(r.ok, true);
  return r.workflow.id;
}

test("workflow_run resolves its tab through the caller's context", async () => {
  const { engine, seen } = makeEnv();
  const id = await save(engine, 1);
  const callCtx = { tabId: 8, signal: null };
  const run = await engine.handlers.workflow_run({ id }, callCtx);
  assert.equal(run.status, "passed");
  assert.equal(run.tabId, 8);
  assert.equal(seen.getActiveTab[0], callCtx);
});

test("a cancelled workflow_run call returns running; the run continues", async () => {
  const { engine, seen } = makeEnv({ stepMs: 60 });
  const id = await save(engine, 4);
  const aborter = new AbortController();
  const t0 = Date.now();
  setTimeout(() => aborter.abort("timeout"), 50);
  const r = await engine.handlers.workflow_run({ id }, { tabId: 7, signal: aborter.signal });
  assert.ok(Date.now() - t0 < 200, "returned as soon as the call was cancelled");
  assert.equal(r.status, "running");
  assert.ok(r.runId);
  let final;
  for (let i = 0; i < 100; i++) {
    final = await engine.handlers.run_get({ runId: r.runId });
    if (final.status !== "running") break;
    await sleep(20);
  }
  assert.equal(final.status, "passed", "the run itself was not cancelled");
  assert.equal(seen.steps.length, 4);
});

test("a cancelled workflow_run_many call returns the running batch", async () => {
  const { engine } = makeEnv({ stepMs: 60 });
  const id = await save(engine, 3);
  const aborter = new AbortController();
  setTimeout(() => aborter.abort("client_cancelled"), 40);
  const t0 = Date.now();
  const r = await engine.handlers.workflow_run_many({ runs: [{ id }, { id }] }, { signal: aborter.signal });
  assert.ok(Date.now() - t0 < 200);
  assert.equal(r.status, "running");
  assert.ok(r.batchId);
});

test("handlers still work without a call context", async () => {
  const { engine } = makeEnv();
  const id = await save(engine, 1);
  const run = await engine.handlers.workflow_run({ id });
  assert.equal(run.status, "passed");
  assert.equal(run.tabId, 7);
});

// ─── run_cancel in the middle of a step ──────────────────────

const never = () => new Promise(() => {});

// page: what the page functions do. `ask(token, info)` is the question a step asks the
// worker right before it acts.
function cancelEnv({ page = {}, candidates = [], llmPick, waitForTabComplete, update } = {}) {
  const tabs = { 7: { id: 7, url: "https://x.test/", status: "complete" } };
  let nextTab = 100;
  const listeners = new Set();
  const chrome = {
    tabs: {
      get: async (id) => ({ ...tabs[id] }),
      update: update || (async (id, props) => Object.assign(tabs[id], props)),
      onUpdated: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) },
    },
  };
  const sandbox = { setTimeout, clearTimeout, console, chrome, URL };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  const W = sandbox.AutoDOMWorkflow;
  const P = W._page;
  const log = { acted: [], restored: [], restoredAt: [], tokens: [], llm: 0 };
  let engine;
  const ask = (token, info = {}, tabId = 7) => engine.mayAct({ token, ...info }, { tab: { id: tabId } }).go;
  engine = W.makeEngine({
    storage: { local: area(), session: area() },
    executeInTab: async (tabId, fn, args) => {
      switch (fn) {
        case P._pageWfDigest:
          if (page.digest) return page.digest();
          return { url: tabs[tabId].url, title: "", textHash: 0, elementCount: 1, storageKeys: [], sessionKeys: [], cookieNames: [] };
        case P._pageWfRunStep:
          log.tokens.push(args[2]);
          return page.step ? page.step(args[0], args[2], ask, tabId) : ask(args[2], {}, tabId) ? { ok: true } : { ok: false, cancelled: true };
        case P._pageWfCandidates:
          return { ok: true, candidates };
        case P._pageWfActOnRef:
          if (page.act) return page.act(args[2], ask, () => log.acted.push(args[0]));
          log.acted.push(args[0]);
          return { ok: true, strategy: "ref" };
        case P._pageWfResolveOnly:
          return { ok: true, found: false };
        case P._pageWfRestoreField:
          log.restored.push(args[3].value);
          log.restoredAt.push(args[1]);
          return page.restore ? page.restore() : { ok: true };
        default:
          return { ok: true };
      }
    },
    getActiveTab: async () => chrome.tabs.get(7),
    waitForTabComplete: waitForTabComplete || (async (id) => chrome.tabs.get(id)),
    llmPick: llmPick && ((prompt) => (log.llm++, llmPick(prompt))),
    openRunTab: async () => {
      const id = nextTab++;
      tabs[id] = { id, url: "about:blank", status: "complete" };
      return { ...tabs[id] };
    },
    closeRunTab: async () => {},
  });
  return { engine, log, tabs, ask };
}

// Starts the steps, cancels after `after` ms, and returns the finished report.
async function cancelled(env, steps, { after = 80, ...options } = {}) {
  const { runId } = await env.engine.handlers.workflow_run({ workflow: { name: "w", steps }, wait: false, ...options });
  assert.ok(runId);
  await sleep(after);
  assert.deepEqual([...(await env.engine.handlers.run_cancel({ runId })).cancelled], [runId]);
  const start = Date.now();
  let run;
  do {
    await sleep(10);
    run = await env.engine.handlers.run_get({ runId });
  } while (run.status === "running" && Date.now() - start < 5000);
  const ms = Date.now() - start;
  assert.equal(run.status, "cancelled", `after ${ms} ms: ${JSON.stringify(run)}`);
  assert.ok(ms < 1000, `it took ${ms} ms`);
  return run;
}
const fill = { action: "fill", value: "new", locator: { tag: "input", id: "user" } };

test("cancelled while a step waits for its element: at once, and the step can never act", async () => {
  let token;
  const env = cancelEnv({ page: { step: (_, t) => ((token = t), never()) } });
  const run = await cancelled(env, [{ action: "click", locator: btn("later") }, { action: "click", locator: btn("next") }]);
  assert.equal(run.steps.length, 1);
  assert.equal(run.steps[0].ok, false);
  assert.match(run.steps[0].error, /cancelled before/);
  assert.equal(run.error, null);
  assert.equal(env.ask(token), false, "the element has appeared: too late");
});

test("a step asks before it acts, and only its own run, step and tab get a yes", async () => {
  const answers = [];
  const env = cancelEnv({ page: { step: (_, token, ask) => {
    answers.push([ask(token), ask(`${token}0`), ask(token, {}, 8), ask(undefined)]);
    return { ok: true };
  } } });
  const id = await save(env.engine, 2);
  assert.equal((await env.engine.handlers.workflow_run({ id })).status, "passed");
  assert.deepEqual(answers, [[true, false, false, false], [true, false, false, false]]);
  assert.notEqual(env.log.tokens[0], env.log.tokens[1]);
  assert.equal(env.ask(env.log.tokens[1]), false, "the run is over");
});

test("cancelled after the step acted: it is reported as done, and can be undone", async () => {
  // A dialog that the field opened keeps the page from answering.
  const about = { prev: { kind: "value", value: "old" }, after: { tag: "input", id: "user" }, origin: "https://x.test", strategy: "id" };
  const env = cancelEnv({ page: { step: (_, token, ask) => (ask(token, about), never()) } });
  const run = await cancelled(env, [fill, fill]);
  assert.equal(run.steps.length, 1);
  assert.equal(run.steps[0].ok, true);
  assert.equal(run.steps[0].strategy, "id");
  assert.match(run.steps[0].note, /had not answered/);
  assert.deepEqual([...run.steps[0].undoable], ["field"]);
  const undone = await env.engine.handlers.run_undo({ runId: run.runId });
  assert.equal(undone.undone, 1, JSON.stringify(undone));
  assert.deepEqual(env.log.restored, ["old"]);
});

test("cancelled while a step that acted settles: done, with its own answer", async () => {
  const answer = { ok: true, strategy: "id", prev: { kind: "value", value: "old" }, after: fill.locator };
  for (const more of [{ step: { waitMs: 30000 } }, { load: never }]) {
    const env = cancelEnv({ page: { step: (_, token, ask) => (ask(token), answer) }, waitForTabComplete: more.load });
    if (more.load) env.tabs[7].status = "loading";
    const run = await cancelled(env, [{ ...fill, ...more.step }], { after: 150 });
    assert.equal(run.steps[0].ok, true);
    assert.equal(run.steps[0].note, undefined);
    assert.deepEqual([...run.steps[0].undoable], ["field"]);
  }
});

test("cancelled during an optional step, a wait, or before the page has answered at all", async () => {
  const optional = await cancelled(cancelEnv({ page: { step: never } }), [{ action: "click", locator: btn("a"), optional: true }]);
  assert.equal(optional.steps[0].skipped, undefined);
  const wait = await cancelled(cancelEnv(), [{ action: "wait", ms: 30000 }]);
  assert.equal(wait.steps[0].ok, false);
  const blocked = cancelEnv({ page: { digest: never } });
  assert.equal((await cancelled(blocked, [fill])).steps[0].ok, false);
  assert.equal(blocked.log.tokens.length, 0, "no step reached the page");
});

test("cancelled while a page loads: the navigation has begun and counts as done", async () => {
  const run = await cancelled(cancelEnv({ update: never }), [{ action: "navigate", url: "https://x.test/slow" }, fill]);
  assert.equal(run.steps.length, 1);
  assert.equal(run.steps[0].ok, true);
  assert.match(run.steps[0].note, /still loading/);
});

test("cancelled while a model looks for the element: nothing is clicked", async () => {
  const env = cancelEnv({
    page: { step: async () => ({ ok: false, notFound: true, error: "element not found" }) },
    candidates: [{ ref: "e1", tag: "a", role: "link", accessibleName: "Help" }],
    llmPick: () => sleep(300).then(() => "e1"),
  });
  const run = await cancelled(env, [{ action: "click", locator: btn("pay") }]);
  assert.equal(env.log.llm, 1);
  assert.equal(run.steps[0].ok, false);
  await sleep(400);
  assert.deepEqual(env.log.acted, []);
});

const healing = (act) => cancelEnv({
  page: { step: async () => ({ ok: false, notFound: true, error: "element not found" }), act },
  candidates: [{ ref: "e1", tag: "button", role: "button", accessibleName: "pay", id: "pay" }],
});
const pay = [{ action: "click", locator: btn("pay") }];

test("cancelled while a healed element is clicked: done only if that worked", async () => {
  for (const [answer, ok] of [[{ ok: true, strategy: "ref" }, true], [{ ok: false, error: "stale" }, false], [null, true]]) {
    const env = healing((token, ask, click) => (ask(token) && click(), answer ? sleep(200).then(() => answer) : never()));
    const run = await cancelled(env, pay);
    assert.equal(run.steps[0].ok, ok, JSON.stringify([answer, run.steps[0]]));
    assert.equal(run.steps[0].healed, ok ? "heuristic" : undefined);
  }
});

test("a healed click asks first: one that reaches the page after the cancel does nothing", async () => {
  // The page takes its time to run the script.
  const env = healing(async (token, ask, click) => {
    await sleep(300);
    if (!ask(token)) return { ok: false, cancelled: true };
    click();
    return { ok: true, strategy: "ref" };
  });
  const run = await cancelled(env, pay);
  assert.equal(run.steps[0].ok, false, JSON.stringify(run.steps[0]));
  assert.match(run.steps[0].error, /cancelled before/);
  await sleep(400);
  assert.deepEqual(env.log.acted, []);
});

test("an element that went away after the yes: the step has not acted", async () => {
  // The page says so and looks for it again, when the run is cancelled.
  const env = cancelEnv({ page: { step: (_, token, ask) => (ask(token), ask(token, { gone: true }), never()) } });
  const run = await cancelled(env, [fill]);
  assert.equal(run.steps[0].ok, false, JSON.stringify(run.steps[0]));
  assert.equal(run.steps[0].undoable, undefined);
  // The same, but the page tells after the cancel.
  const late = cancelEnv({ page: { step: (_, token, ask) => (ask(token), setTimeout(() => ask(token, { gone: true }), 200), never()) } });
  assert.equal((await cancelled(late, [fill])).steps[0].ok, false);
  // Not found in the end, then cancelled while a model looks for it.
  const model = cancelEnv({
    page: { step: async (_, token, ask) => (ask(token), { ok: false, notFound: true, error: "element not found" }) },
    candidates: [{ ref: "e1", tag: "a", role: "link", accessibleName: "Help" }],
    llmPick: never,
  });
  assert.equal((await cancelled(model, pay)).steps[0].ok, false);
});

// ─── The page's half, on a small document ────────────────────

// asked(message, page): what happens in the page while the worker is asked.
function pageLib(asked = () => {}) {
  const page = { elements: [], questions: [] };
  const button = (more = {}) => {
    const el = {
      tagName: "BUTTON", id: "go", hidden: false, clicks: 0, isConnected: true, children: [], childNodes: [], parentElement: null, innerText: "Go", textContent: "Go",
      getAttribute: () => null, hasAttribute: () => false, matches: (sel) => sel.split(",").includes("button"), closest: () => null, focus() {}, scrollIntoView() {}, dispatchEvent: () => true,
      getRootNode: () => document, querySelectorAll: () => [], getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, right: 10, bottom: 10, width: el.hidden ? 0 : 10, height: 10 }),
      click: () => void el.clicks++, ...more,
    };
    page.elements.push(el);
    return el;
  };
  const remove = (el) => {
    el.isConnected = false;
    page.elements.splice(page.elements.indexOf(el), 1);
  };
  const document = {
    title: "", nodeType: 9, documentElement: {}, body: { innerText: "" }, activeElement: null, addEventListener() {},
    querySelector: (sel) => document.querySelectorAll(sel)[0] || null,
    querySelectorAll: (sel) => (sel === "#go" || sel.split(",").includes("button") ? [...page.elements] : []),
    getElementById: () => null, getElementsByTagName: () => [...page.elements],
    evaluate: () => ({ snapshotLength: 0 }),
  };
  class Event { constructor(type) { this.type = type; } }
  const sandbox = {
    document, Event, MouseEvent: Event, PointerEvent: Event, KeyboardEvent: Event, setTimeout, clearTimeout, console, URL,
    location: { origin: "https://x.test", href: "https://x.test/" }, innerWidth: 100, innerHeight: 100, getComputedStyle: () => ({ visibility: "visible", display: "block" }),
    Node: { ELEMENT_NODE: 1 }, NodeFilter: { SHOW_TEXT: 4 }, CSS: { escape: String }, XPathResult: {},
    chrome: { runtime: { sendMessage: async (message) => {
      page.questions.push(message.gone ? "gone" : "may I");
      return { go: asked(message, page, page.questions.length) !== false };
    } } },
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  const P = sandbox.AutoDOMWorkflow._page;
  assert.equal(P._pageWfLib().ok, true);
  const click = { action: "click", locator: { css: "#go" } };
  return { page, button, remove, P, run: async (ms = 700) => plain(await P._pageWfRunStep(click, ms, "run:0")), click };
}

test("page: a step clicks the element it asked about", async () => {
  const lib = pageLib();
  const el = lib.button();
  const res = await lib.run();
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual([el.clicks, lib.page.questions], [1, ["may I"]]);
});

test("page: an element that goes away during the question and stays away is not found", async () => {
  let el;
  const lib = pageLib((message) => message.gone || lib.remove(el));
  el = lib.button();
  const res = await lib.run();
  assert.deepEqual([res.ok, res.notFound, el.clicks], [false, true, 0], JSON.stringify(res));
  assert.deepEqual(lib.page.questions, ["may I", "gone"]);
});

test("page: an element that is drawn again is asked about again, and clicked", async () => {
  let first, second;
  const lib = pageLib((message, page, n) => {
    if (n !== 1) return;
    lib.remove(first);
    setTimeout(() => (second = lib.button()), 200);
  });
  first = lib.button();
  const res = await lib.run(2000);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual([first.clicks, second.clicks, lib.page.questions], [0, 1, ["may I", "gone", "may I"]]);
});

test("page: one that is replaced by a hidden one is waited for until it shows", async () => {
  for (const hide of [(lib, el) => (lib.remove(el), lib.button({ hidden: true })), (_, el) => ((el.hidden = true), el)]) {
    let first, now;
    let shown = 0;
    const lib = pageLib((message, page, n) => {
      if (n !== 1) return;
      now = hide(lib, first);
      now.click = () => (shown = now.hidden ? "hidden" : "shown");
      setTimeout(() => (now.hidden = false), 300);
    });
    first = lib.button();
    assert.equal((await lib.run(2000)).ok, true);
    assert.equal(shown, "shown");
  }
});

test("page: one that is hidden during the question and stays hidden is not found", async () => {
  for (const [what, hide] of [
    ["replaced by a hidden one", (lib, el) => (lib.remove(el), lib.button({ hidden: true }))],
    ["hidden", (_, el) => ((el.hidden = true), el)],
  ]) {
    let first, now;
    const lib = pageLib((message, page, n) => void (n === 1 && (now = hide(lib, first))));
    first = lib.button();
    const res = await lib.run();
    assert.deepEqual([res.ok, res.notFound, first.clicks, now.clicks], [false, true, 0, 0], what);
    assert.deepEqual(lib.page.questions, ["may I", "gone"], what);
  }
});

test("page: one that is hidden from the start is still used when the time is up", async () => {
  const lib = pageLib();
  const el = lib.button({ hidden: true });
  assert.equal((await lib.run()).ok, true);
  assert.deepEqual([el.clicks, lib.page.questions], [1, ["may I"]]);
});

test("page: cancelled while it looks again: refused, and nothing is clicked", async () => {
  let first;
  const lib = pageLib((message, page, n) => {
    if (n === 1) return void (lib.remove(first), lib.button());
    return false;
  });
  first = lib.button();
  const res = await lib.run();
  assert.deepEqual([res.ok, res.cancelled], [false, true]);
  assert.equal(lib.page.elements[0].clicks, 0);
});

test("page: a healed element is asked about in the same way", async () => {
  const start = (asked) => {
    const lib = pageLib(asked);
    const el = lib.button();
    const [{ ref }] = lib.P._pageWfCandidates(10).candidates;
    return { lib, el, act: async (token = "run:0") => plain(await lib.P._pageWfActOnRef(ref, lib.click, token)) };
  };
  const ok = start();
  assert.equal((await ok.act()).ok, true);
  assert.deepEqual([ok.el.clicks, ok.lib.page.questions], [1, ["may I"]]);
  const refused = start(() => false);
  assert.deepEqual([(await refused.act()).ok, refused.el.clicks], [false, 0]);
  const gone = start((message) => message.gone || gone.lib.remove(gone.el));
  const res = await gone.act();
  assert.deepEqual([res.ok, res.notFound, gone.el.clicks, gone.lib.page.questions], [false, true, 0, ["may I", "gone"]]);
  // The tools that act on a ref belong to no run and ask nobody.
  const tool = start(() => false);
  assert.equal((await tool.act(null)).ok, true);
  assert.deepEqual(tool.lib.page.questions, []);
});

// ─── a take-over in the middle of a step ─────────────────────

// Starts the steps on tab 7, runs `during` after 60 ms, and returns the finished report.
async function takenOver(env, steps, during, options = {}) {
  const { runId } = await env.engine.handlers.workflow_run({ workflow: { name: "w", steps }, wait: false, ...options });
  await sleep(60);
  await during(async () => plain(await env.engine.handlers.run_get({ runId })));
  for (let i = 0; i < 300; i++) {
    const run = await env.engine.handlers.run_get({ runId });
    if (run.status !== "running") return plain(run);
    await sleep(20);
  }
  assert.fail("the run did not end");
}
const pause = (env, on) => plain(env.engine[on ? "pauseRuns" : "resumeRuns"](7)).length;

test("taken over while a step waits for its element: it does not act, and is done again after the hand back", async () => {
  let appear;
  const acted = [];
  const env = cancelEnv({
    page: {
      step: async (step, token, ask) => {
        if (!appear) await new Promise((r) => (appear = r));
        if (!ask(token)) return { ok: false, cancelled: true, error: "the run was cancelled" };
        acted.push(step.locator.id);
        return { ok: true };
      },
    },
  });
  const run = await takenOver(env, [{ action: "click", locator: btn("a") }, { action: "click", locator: btn("b") }], async (now) => {
    assert.equal(pause(env, true), 1);
    appear();
    await sleep(400);
    assert.deepEqual(acted, [], "acted on the user's page");
    const during = await now();
    assert.deepEqual([during.status, during.paused], ["running", true]);
    pause(env, false);
  });
  assert.equal(run.status, "passed", JSON.stringify(run));
  assert.deepEqual(acted, ["a", "b"], "each step once");
  assert.deepEqual(run.steps.map((s) => [s.index, s.ok]), [[0, true], [1, true]]);
});

test("taken over: a step whose time runs out meanwhile has not failed, and heals nothing", async () => {
  let tries = 0;
  const env = cancelEnv({
    candidates: [{ ref: "@e1", role: "button", accessibleName: "a", tag: "button", id: "a" }],
    page: { step: async (_step, token, ask) => (++tries === 1 ? (await sleep(150), { ok: false, notFound: true, error: "element not found" }) : ask(token) ? { ok: true } : { ok: false, cancelled: true }) },
  });
  const run = await takenOver(env, [{ action: "click", locator: btn("a") }], async (now) => {
    pause(env, true);
    await sleep(400);
    assert.equal((await now()).status, "running");
    pause(env, false);
  });
  assert.equal(run.status, "passed", JSON.stringify(run));
  assert.deepEqual(env.log.acted, [], "no healed click");
});

test("taken over and handed back before the page has answered: the step is still done", async () => {
  const env = cancelEnv({
    page: { step: async (_s, token, ask) => { await sleep(100); const go = ask(token); await sleep(150); return go ? { ok: true } : { ok: false, cancelled: true }; } },
  });
  const run = await takenOver(env, [{ action: "click", locator: btn("a") }], async () => {
    pause(env, true);
    await sleep(100);
    pause(env, false);
  });
  assert.equal(run.status, "passed", JSON.stringify(run));
});

test("taken over right before a page load: the tab stays where it is", async () => {
  const loads = [];
  let digests = 0;
  const env = cancelEnv({
    page: { digest: async () => (++digests === 1 && (await sleep(150)), { url: "https://x.test/", title: "", textHash: 0, elementCount: 1, storageKeys: [], sessionKeys: [], cookieNames: [] }) },
    update: async (id, props) => (loads.push(props.url), { id, ...props }),
  });
  const run = await takenOver(env, [{ action: "navigate", url: "https://x.test/next" }], async () => {
    pause(env, true);
    await sleep(400);
    assert.deepEqual(loads, []);
    pause(env, false);
  });
  assert.equal(run.status, "passed", JSON.stringify(run));
  assert.deepEqual(loads, ["https://x.test/next"]);
});

test("taken over after the step acted, before the page has answered: it is not done twice", async () => {
  let clicks = 0;
  const env = cancelEnv({ page: { step: async (_s, token, ask) => { if (ask(token)) clicks++; await sleep(120); return null; } } });
  await takenOver(env, [{ action: "click", locator: btn("a") }], async () => {
    pause(env, true);
    await sleep(200);
    pause(env, false);
  });
  assert.equal(clicks, 1);
});

test("cancelled while the user has the tab: the run ends, and the step has not acted", async () => {
  let ready;
  const env = cancelEnv({ page: { step: async (_s, token, ask) => { await new Promise((r) => (ready = r)); return ask(token) ? { ok: true } : { ok: false, cancelled: true }; } } });
  const run = await takenOver(env, [{ action: "click", locator: btn("a") }], async (now) => {
    pause(env, true);
    ready();
    await sleep(300);
    await env.engine.handlers.run_cancel({ runId: (await now()).runId });
  });
  assert.equal(run.status, "cancelled");
  assert.deepEqual(run.steps, []);
});

// ─── the page goes away in the middle of a step ──────────────

async function runSteps(env, steps, options = {}) {
  return plain(await env.engine.handlers.workflow_run({ workflow: { name: "w", steps }, ...options }));
}
const click = { action: "click", locator: btn("a") };
const NOT_KNOWN = /^Step 1 .* failed: It is not known whether this step acted: /;

test("a click whose page went away after its yes is not done again, and is not called not found", async () => {
  for (const goes of [() => { throw new Error("Frame with ID 0 was removed."); }, () => null]) {
    let clicks = 0;
    const env = cancelEnv({ candidates: [{ ref: "@e1", role: "button", accessibleName: "a", tag: "button", id: "a" }], page: { step: async (_s, token, ask) => { if (ask(token)) clicks++; return goes(); } } });
    const run = await runSteps(env, [click]);
    assert.equal(clicks, 1);
    assert.match(run.error, NOT_KNOWN);
    assert.deepEqual([run.status, env.log.acted], ["failed", []], "and nothing is healed");
  }
});

test("a page that went away while the step still waited: the step goes on in the new one", async () => {
  for (const goes of [() => { throw new Error("Frame with ID 0 was removed."); }, () => null]) {
    let tries = 0;
    let first;
    let clicks = 0;
    const env = cancelEnv({ page: { step: async (_s, token, ask) => {
      if (++tries === 1) return (first = token), goes();
      if (!ask(token)) return { ok: false, cancelled: true };
      clicks++;
      return { ok: true };
    } } });
    const run = await runSteps(env, [click]);
    assert.deepEqual([run.status, tries, clicks], ["passed", 2, 1], JSON.stringify(run));
    assert.equal(env.ask(first), false, "the first page can no longer get a yes");
  }
});

test("a healed click whose page went away is not known to have acted, not 'not found'", async () => {
  let clicks = 0;
  const env = cancelEnv({
    candidates: [{ ref: "@e1", role: "button", accessibleName: "a", tag: "button", id: "a2" }],
    page: { step: async () => ({ ok: false, notFound: true, error: "element not found" }), act: async (token, ask) => { if (ask(token)) clicks++; throw new Error("Frame with ID 0 was removed."); } },
  });
  const run = await runSteps(env, [click]);
  assert.equal(clicks, 1);
  assert.match(run.error, NOT_KNOWN);
});

test("undo: a field is set a second time only when the first try cannot have reached the page", async () => {
  for (const [message, tries, status] of [["Frame with ID 0 was removed.", 1, "failed"], ["No frame with id 0 in tab with id 7", 2, "undone"]]) {
    let calls = 0;
    const env = cancelEnv({ page: { step: async (_s, token, ask) => (ask(token), { ok: true, origin: "https://x.test", afterHash: "h", prev: { kind: "value", value: "old" } }), restore: () => { if (++calls === 1) throw new Error(message); return { ok: true }; } } });
    const run = await runSteps(env, [fill]);
    const undone = plain(await env.engine.handlers.run_undo({ runId: run.runId }));
    assert.equal(calls, tries, message);
    assert.equal(undone.results[0].status, status);
    if (status === "failed") assert.match(undone.results[0].reason, /^It is not known whether this step acted/);
  }
});

test("undo: a page that went away without a word is not known, not 'target not found'", async () => {
  const env = cancelEnv({ page: { step: async (_s, token, ask) => (ask(token), { ok: true, origin: "https://x.test", afterHash: "h", prev: { kind: "value", value: "old" } }), restore: () => null } });
  const run = await runSteps(env, [fill]);
  const undone = plain(await env.engine.handlers.run_undo({ runId: run.runId }));
  assert.equal(undone.results[0].status, "failed");
  assert.match(undone.results[0].reason, /^It is not known whether this step acted/);
});

test("undo of a run: a radio is put back by choosing the one that was chosen before", async () => {
  const other = { tag: "input", id: "pen" };
  const env = cancelEnv({ page: { step: async (_s, token, ask) => (ask(token), { ok: true, origin: "https://x.test", afterHash: "h", after: { tag: "input", id: "ink" }, undoAt: other, prev: { kind: "check", value: true } }) } });
  const run = await runSteps(env, [{ action: "check", value: true, locator: { tag: "input", id: "ink" } }]);
  assert.deepEqual(run.steps[0].undoable, ["field"], JSON.stringify(run));
  await env.engine.handlers.run_undo({ runId: run.runId });
  assert.deepEqual(plain(env.log.restoredAt), [other]);
});

test("an optional step that may have acted is not called skipped", async () => {
  const optional = (step) => cancelEnv({ page: { step } });
  const unknown = await runSteps(optional(async (_s, token, ask) => (ask(token), null)), [{ ...click, optional: true }], { mode: "strict" });
  assert.deepEqual([unknown.status, unknown.steps[0].ok, unknown.steps[0].skipped], ["passed", false, undefined]);
  assert.match(unknown.steps[0].error, /not known whether this step acted/);
  const missing = await runSteps(optional(async () => ({ ok: false, notFound: true, error: "element not found" })), [{ ...click, optional: true }], { mode: "strict" });
  assert.equal(missing.steps[0].skipped, true);
});

test("taken over: a check whose time runs out meanwhile is made again after the hand back", async () => {
  let tries = 0;
  const env = cancelEnv({ page: { step: async () => (++tries === 1 ? (await sleep(150), { ok: false, error: "assertion failed: {}" }) : { ok: true }) } });
  const run = await takenOver(env, [{ action: "assert", assert: { type: "text", value: "Saved" } }], async (now) => {
    pause(env, true);
    await sleep(400);
    assert.equal((await now()).status, "running");
    pause(env, false);
  });
  assert.deepEqual([run.status, tries], ["passed", 2], JSON.stringify(run));
  const failing = cancelEnv({ page: { step: async () => ({ ok: false, error: "assertion failed: {}" }) } });
  assert.equal((await runSteps(failing, [{ action: "assert", assert: { type: "text", value: "Saved" } }])).status, "failed", "on its own it still fails the run");
});

test("a dry run and a batch are cancelled as fast", async () => {
  const dry = await cancelled(cancelEnv(), [{ action: "click", locator: btn("a") }], { mode: "dry", stepTimeoutMs: 15000 });
  assert.equal(dry.mode, "dry");

  const env = cancelEnv({ page: { step: never } });
  const id = await save(env.engine, 1);
  const { batchId } = await env.engine.handlers.workflow_run_many({ runs: [{ id }, { id }, { id }], concurrency: 1, wait: false });
  // At once: the first run may not have begun.
  await env.engine.handlers.run_cancel({ batchId });
  const start = Date.now();
  let batch;
  do {
    await sleep(10);
    batch = await env.engine.handlers.run_get({ batchId });
  } while (batch.status === "running" && Date.now() - start < 3000);
  assert.equal(batch.status, "cancelled", JSON.stringify(batch));
  assert.ok(Date.now() - start < 1000);
});
