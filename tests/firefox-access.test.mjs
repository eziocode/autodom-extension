// Site access in Firefox: the user may take it away, for every site or for one. A page tool
// then says so, and what to do; on a page no add-on may touch it says that instead.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { event, loadSw, panelSender, plain, ready } from "./helpers/sw-harness.mjs";

const EXT = join(dirname(fileURLToPath(import.meta.url)), "..", "extension");
const NO_ACCESS = 'AutoDOM has no access to websites in Firefox. Open the AutoDOM panel and choose "Allow access to websites".';
const SOME_SITES = 'AutoDOM has access to some websites only, and Firefox lets it take a picture of a tab or record one only with access to all of them. Open the AutoDOM panel and choose "Allow access to websites".';
const OTHER_SITE = 'AutoDOM has no access to this website in Firefox, only to some others. Open the AutoDOM panel and choose "Allow access to websites".';
const FIREFOXS_OWN = "Missing host permission for the tab";
const RESTRICTED = `Cannot inject script into this page: it is restricted. Firefox lets no add-on act on its own pages (about:, view-source:) or on Mozilla's add-on and account sites. (${FIREFOXS_OWN})`;
const OWN_PAGE = `Cannot inject script into this page: it is restricted. Firefox shows a page of its own at this address, on which no add-on may act: an error page because the address could not be opened, a blank page, or its PDF viewer. (${FIREFOXS_OWN})`;
const FIREFOX_REFUSES = () => {
  throw new Error(FIREFOXS_OWN);
};
const tick = (ms = 2) => new Promise((r) => setTimeout(r, ms));

// The same object, so that a test can give the access back.
const noEntry = (page) =>
  Object.assign(page, {
    gecko: true,
    setup(chrome) {
      const enter = chrome.scripting.executeScript;
      chrome.scripting.executeScript = async (injection) => (page.closed() ? FIREFOX_REFUSES() : enter(injection));
    },
  });

test("without site access a page tool gives the exact text, and works again once access is back", async () => {
  const page = { siteAccess: false, closed: () => page.siteAccess === false };
  const sw = await ready(noEntry(page));
  for (const [tool, params] of [
    ["click", { selector: "#go" }],
    ["take_snapshot", {}],
    ["take_screenshot", {}],
    ["get_cookies", {}],
    ["get_cookies", { url: "https://crm.test/" }],
    ["wait_for_element", { selector: "#go", timeout: 3000 }],
  ]) {
    const { result, ms } = await sw.tool(tool, params);
    assert.equal(result.error, NO_ACCESS, tool);
    assert.ok(ms < 1000, `${tool} took ${ms} ms`);
  }
  assert.equal(sw.calls.length, 0, "no page was touched");
  page.siteAccess = ["<all_urls>"];
  assert.equal((await sw.tool("click", { selector: "#go" })).result.error, undefined);
});

test("what needs no page still works without site access", async () => {
  const page = { siteAccess: false, closed: () => true };
  const sw = await ready(noEntry(page));
  // Firefox tells the size of a page without entering it.
  assert.equal(await sw.run(`AutoDOMBrowser.toolRefusal("set_viewport", "https://crm.test/", { width: 1, height: 1 })`), null);
  assert.equal(await sw.run(`AutoDOMBrowser.toolRefusal("browser_resize", "https://crm.test/", { width: 1, height: 1 })`), null);
  for (const tool of ["list_tabs", "get_pinned_tab", "list_downloads", "finish_session"]) {
    assert.notEqual((await sw.tool(tool, {})).result?.error, NO_ACCESS, tool);
  }
});

test("access to the tab's own site is enough", async () => {
  const page = { siteAccess: ["https://crm.test/*"], closed: () => false };
  const sw = await ready(noEntry(page));
  assert.equal((await sw.tool("click", { selector: "#go" })).result.error, undefined);
  sw.tabs.get(1).url = "https://other.test/";
  assert.equal((await sw.tool("click", { selector: "#go" })).result.error, OTHER_SITE);
});

test("a page no add-on may touch gives the restricted-page error, with or without access", async () => {
  for (const siteAccess of [undefined, false]) {
    for (const url of ["https://addons.mozilla.org/en-US/firefox/", "about:config", "view-source:https://crm.test/", "moz-extension://other/page.html"]) {
      const sw = await ready(noEntry({ siteAccess, closed: () => true, tab: { url } }));
      const { error } = (await sw.tool("click", { selector: "#go" })).result;
      assert.equal(error, RESTRICTED, `${url}, access ${siteAccess ?? true}`);
    }
  }
  // No address tells a PDF for sure; Firefox's refusal does, but only when access is there.
  for (const url of ["https://crm.test/files/7", "https://crm.test/report.pdf"]) {
    const error = async (siteAccess) => (await (await ready(noEntry({ siteAccess, closed: () => true, tab: { url } }))).tool("click", { selector: "#go" })).result.error;
    assert.equal(await error(undefined), OWN_PAGE);
    assert.equal(await error(false), NO_ACCESS);
  }
});

test("with access to some sites only, a picture or a recording asks for all of them", async () => {
  const page = { siteAccess: ["https://crm.test/*"], closed: () => false };
  const sw = await ready(noEntry(page));
  let taken = 0;
  sw.chrome.tabs.captureTab = sw.chrome.tabs.captureVisibleTab = async () => (taken++, "data:image/jpeg;base64,AAAA");
  assert.equal((await sw.tool("click", { selector: "#go" })).result.error, undefined, "that site itself works");
  for (const url of ["https://crm.test/", "https://addons.mozilla.org/"]) {
    sw.tabs.get(1).url = url;
    for (const [tool, params] of [["take_screenshot", {}], ["take_screenshot", { fullPage: true }], ["browser_take_screenshot", {}]]) {
      assert.equal((await sw.tool(tool, params)).result.error, SOME_SITES, `${tool} on ${url}`);
    }
    const start = await sw.run(`_runToolHandler("tab_recording_start", TOOL_HANDLERS.get("tab_recording_start"), {}, { tabId: 1, clientId: "codex" })`);
    assert.equal(start.error, SOME_SITES);
  }
  // Deep inside another tool the same words come through whole.
  assert.equal(await sw.run("AutoDOMFirefoxCdp.sendCommand({ tabId: 1 }, 'Page.captureScreenshot', {}).catch((err) => err.message)"), SOME_SITES);
  assert.equal(await sw.run("AutoDOMBrowser.captureVisible({ id: 1, windowId: 1 }, { format: 'jpeg' }).catch((err) => err.message)"), SOME_SITES);
  assert.equal(taken, 0);
  page.siteAccess = undefined;
  assert.equal(await sw.run("AutoDOMBrowser.captureVisible({ id: 1, windowId: 1 }, { format: 'jpeg' })"), "data:image/jpeg;base64,AAAA");
});

// crm.test is allowed. Its page has a frame of its own (3), one of shop.test (4) and a
// frame without an address inside each (5, 6).
function withFrames(siteAccess = ["https://crm.test/*"]) {
  const frames = [[0, -1, "https://crm.test/"], [3, 0, "https://crm.test/inner"], [4, 0, "https://shop.test/pay?card=1"], [5, 3, "about:srcdoc"], [6, 4, "about:blank"]]
    .map(([frameId, parentFrameId, url]) => ({ frameId, parentFrameId, url, documentId: `d${frameId}` }));
  const page = { siteAccess, closed: () => false };
  noEntry(page);
  const { setup } = page;
  page.setup = (chrome) => {
    setup(chrome);
    Object.assign(chrome.webNavigation, { getAllFrames: async () => structuredClone(frames), getFrame: async ({ frameId }) => structuredClone(frames.find((f) => f.frameId === frameId) ?? null) });
    const enter = chrome.scripting.executeScript;
    // As measured: frames that are not allowed are left out, and none left is an error.
    chrome.scripting.executeScript = async (injection) => {
      const { frameIds, documentIds, allFrames } = injection.target;
      const wanted = frames.filter((f) => (documentIds ? documentIds.includes(f.documentId) : allFrames || (frameIds ?? [0]).includes(f.frameId)));
      const open = wanted.filter((f) => page.siteAccess === undefined || ![4, 6].includes(f.frameId));
      if (!open.length) throw new Error(`${FIREFOXS_OWN}${documentIds || frameIds?.[0] ? " or frames" : ""}`);
      const [first] = await enter(injection);
      return open.map((f) => ({ ...first, frameId: f.frameId, documentId: f.documentId }));
    };
  };
  return page;
}
const frameOf = (where) => `AutoDOM has no access to the site of ${where} in Firefox, only to some others. Open the AutoDOM panel and choose "Allow access to websites".`;
const SHOP = frameOf("this frame (shop.test)");

test("a frame of a site that is not allowed: the frame's site is named, not the page's", async () => {
  const sw = await ready(withFrames());
  for (const [tool, params] of [
    ["iframe_interact", { frameId: 4, action: "click", selector: "#pay" }],
    ["iframe_interact", { documentId: "d4", action: "click", selector: "#pay" }],
    ["iframe_interact", { frameId: 6, action: "click", selector: "#pay" }],
    ["click", { frameId: 4, selector: "#pay" }],
    ["click", { frameId: 4, documentId: "d4", selector: "#pay" }],
    ["hover", { frameId: 4, selector: "#pay" }],
    ["media_control", { id: "4:m1", action: "play" }],
  ]) {
    const { error } = (await sw.tool(tool, params)).result;
    assert.equal(error, tool === "iframe_interact" ? `iframe interaction failed: ${SHOP}` : SHOP, JSON.stringify([tool, params]));
  }
  for (const frameId of [3, 5]) assert.equal((await sw.tool("iframe_interact", { frameId, action: "click", selector: "#go" })).result.error, undefined);
});

test("a frame that is refused although its site is allowed is no question of access", async () => {
  const page = withFrames();
  page.siteAccess = ["https://crm.test/*", "https://shop.test/*"];
  const sw = await ready(page);
  const { error } = (await sw.tool("click", { frameId: 4, selector: "#pay" })).result;
  assert.equal(error, OWN_PAGE.replace(FIREFOXS_OWN, `${FIREFOXS_OWN} or frames`));
});

test("a frame named by its selector, and a search that could not enter one, give the same reason", async () => {
  const page = withFrames();
  const sw = await ready(page);
  const answer = (handler) => {
    const run = sw.chrome.scripting.executeScript;
    sw.chrome.scripting.executeScript = async (injection) => handler(injection) ?? run(injection);
  };
  // The page finds the iframe; no frame that can be entered is the one.
  answer(({ target, args }) => (args?.[0] === "#shop" ? [{ result: { index: 1 } }] : target.allFrames && args?.[0] === 1 ? [{ frameId: 0, result: false }, { frameId: 3, result: false }, { frameId: 5, result: false }] : null));
  assert.equal((await sw.tool("iframe_interact", { iframeSelector: "#shop", action: "click", selector: "#pay" })).result.error, frameOf("a frame in this page (shop.test)"));

  const collected = await sw.run(`AutoDOMContext.collect(1, { mode: "query", selector: "#pay" })`);
  const reasons = plain(collected.contextHighlights).filter((h) => h.kind === "inaccessible" && [4, 6].includes(h.frameId)).map((h) => h.reason);
  assert.deepEqual(reasons, [SHOP, SHOP]);
});

const SHOP_SOMEWHERE = frameOf("a frame in this page (shop.test)");

test("media in a frame that is not allowed: the lack of access is said, not that there is no media", async () => {
  const player = { provider: "youtube.com", src: "https://shop.test/pay?card=1", visible: true };
  const inPage = { url: "https://crm.test/", media: [], embeds: [player] };
  const scripts = { _pageMedia: ([op]) => (op === "list" ? inPage : { ok: false, error: "no <video> or <audio> in this frame" }) };
  const page = Object.assign(withFrames(), { scripts });
  const sw = await ready(page);
  const { result } = await sw.tool("media_list", {});
  assert.equal(result.count, 0);
  assert.equal(result.note, SHOP_SOMEWHERE);
  assert.doesNotMatch(JSON.stringify(result), /no <video> yet|no detected media/);
  assert.match(result.embeds[0].note, /could not look into/);
  for (const [tool, params] of [["media_control", { action: "play" }], ["media_get_captions", {}], ["media_capture_frame", {}], ["media_verify_playback", {}]]) {
    assert.equal((await sw.tool(tool, params)).result.error, SHOP_SOMEWHERE, tool);
  }
  // With access, or in Chromium, it is as before.
  page.siteAccess = undefined;
  const open = (await sw.tool("media_list", {})).result;
  assert.equal("note" in open, false);
  assert.match(open.embeds[0].note, /no <video> yet/);
  assert.match((await sw.tool("media_control", { action: "play" })).result.error, /no <video> or <audio> in this frame/);
  const chromium = await ready({ scripts });
  assert.equal("note" in (await chromium.tool("media_list", {})).result, false);
});

test("an idle network is told with what Firefox does not report", async () => {
  const setup = (chrome) => (chrome.webRequest = Object.fromEntries(["onBeforeRequest", "onBeforeRedirect", "onResponseStarted", "onCompleted", "onErrorOccurred"].map((name) => [name, event()])));
  const idle = async (page) => (await (await ready({ setup, scripts: { _pageNetworkQuiet: () => true }, ...page })).tool("wait_for_network_idle", { idleTime: 1 })).result;
  const some = await idle({ gecko: true, siteAccess: ["https://crm.test/*"] });
  assert.equal(some.success, true);
  assert.match(some.note, /Firefox reports only requests to websites that AutoDOM has access to.*request to another website may still be running/);
  assert.equal((await idle({ gecko: true })).note, undefined);
  assert.equal((await idle({})).note, undefined);
});

test("what is emulated does not reach websites without access, and the note says so", async () => {
  const note = async (siteAccess) => {
    const sw = await ready({ gecko: true, siteAccess });
    return sw.run(`(async () => await AutoDOMBrowser.emulationNote({ network: "offline", clientId: "codex" }))()`);
  };
  assert.match(await note(["https://crm.test/*"]), /Websites that AutoDOM has no access to are not affected, also not in frames or for requests of this page\./);
  assert.doesNotMatch(await note(undefined), /no access/);
  // A size holds for the page, whatever is in it.
  const sw = await ready({ gecko: true, siteAccess: ["https://crm.test/*"] });
  assert.doesNotMatch(await sw.run(`AutoDOMBrowser.emulationNote({ clientId: "codex" })`), /no access/);
});

test("a long host name does not push the advice out", async () => {
  const long = `${"a".repeat(60)}.${"b".repeat(60)}.shop.example`;
  const page = withFrames();
  const sw = await ready(page);
  const frames = [[0, -1, "https://crm.test/"], [4, 0, `https://${long}/`]].map(([frameId, parentFrameId, url]) => ({ frameId, parentFrameId, url, documentId: `d${frameId}` }));
  sw.chrome.webNavigation.getAllFrames = async () => frames;
  const { contextHighlights } = await sw.run(`AutoDOMContext.collect(1, { mode: "query", selector: "#pay" })`);
  const [{ reason }] = plain(contextHighlights).filter((h) => h.frameId === 4 && h.kind === "inaccessible");
  assert.match(reason, /^AutoDOM has no access to the site of this frame \(….*shop\.example\) in Firefox.*"Allow access to websites"\.$/);
  assert.ok(reason.length < 240, `${reason.length} characters`);
});

test("a blank tab: navigate first, whatever is allowed, unless nothing is", async () => {
  const BLANK = "Cannot inject script into this page: the tab is blank (about:blank), there is no website in it yet. Call navigate first.";
  for (const [siteAccess, error] of [[undefined, BLANK], [["https://crm.test/*"], BLANK], [false, NO_ACCESS]]) {
    const sw = await ready(noEntry({ siteAccess, closed: () => true, tab: { url: "about:blank" } }));
    assert.equal((await sw.tool("click", { selector: "#go" })).result.error, error, String(siteAccess));
  }
});

// A new tab whose page comes after `ms`: Firefox lets no script into its first blank document.
async function newTab(ms, { more = {}, fails = false, page = {} } = {}) {
  let sw = null;
  sw = await ready(noEntry({
    ...page,
    closed: () => sw?.tabs.get(1).url === "about:blank" || sw?.tabs.get(1).url === "https://down.test/",
    tab: { url: "about:blank", status: "loading" },
    scripts: { _pageNetworkQuiet: () => true, _pageWaitForText: () => true, _pageWaitForElement: () => true, ...more },
  }));
  sw.chrome.webNavigation.getAllFrames = async () => [{ frameId: 0, parentFrameId: -1, url: sw.tabs.get(1).url, documentId: sw.tabs.get(1).url }];
  sw.chrome.webNavigation.getFrame = async () => (await sw.chrome.webNavigation.getAllFrames())[0];
  const begun = Date.now();
  if (ms != null) setTimeout(() => {
    Object.assign(sw.tabs.get(1), { url: fails ? "https://down.test/" : "https://crm.test/" });
    sw.chrome.webNavigation.onCommitted.fire({ tabId: 1, frameId: 0, url: sw.tabs.get(1).url });
    setTimeout(() => {
      sw.tabs.get(1).status = "complete";
      sw.chrome.tabs.onUpdated.fire(1, { status: "complete" }, { ...sw.tabs.get(1) });
    }, 30);
  }, ms);
  return Object.assign(sw, { since: () => Date.now() - begun, clicks: () => sw.calls.filter((c) => c.name === "_pageWfObserveAct").length });
}

test("a new tab whose page is still coming: every tool works on that page, whatever access there is", async () => {
  for (const siteAccess of [undefined, ["https://crm.test/*"]]) {
    for (const [tool, params] of [
      ["wait_for_text", { text: "Save", timeout: 5000 }],
      ["wait_for_element", { selector: "#go", timeout: 5000 }],
      ["wait_for_network_idle", { idleTime: 1, timeout: 5000 }],
      ["click", { selector: "#go", timeout: 5000 }],
      ["extract_text", {}],
      ["deep_query", { selector: "#go" }],
    ]) {
      const sw = await newTab(250, { page: { siteAccess } });
      const { result } = await sw.tool(tool, params);
      assert.doesNotMatch(String(result.error), /Cannot inject|blank|not answered|no access/, `${tool} ${siteAccess}`);
      assert.ok(sw.since() >= 240, `${tool}: ${sw.since()} ms`);
      if (tool === "click") assert.equal(sw.clicks(), 1);
    }
  }
});

test("a page that never comes, or not as a website: told as what it is, within the call's time", async () => {
  for (const [tool, params] of [["click", { selector: "#go", timeout: 300 }], ["extract_text", { timeout: 300 }]]) {
    const sw = await newTab(null);
    const { result } = await sw.tool(tool, params);
    assert.match(result.error, /website has not answered yet/, tool);
    assert.ok(sw.since() < 2500, `${tool}: ${sw.since()} ms`);
  }
  const wait = await newTab(null);
  const { result } = await wait.tool("wait_for_element", { selector: "#go", timeout: 300 });
  assert.doesNotMatch(String(result.error), /blank|restricted/);
  const down = await newTab(100, { fails: true });
  assert.equal((await down.tool("click", { selector: "#go" })).result.error.startsWith(OWN_PAGE), true);
  assert.ok(down.since() >= 120, "not said before it had loaded");
  const form = await newTab(100, { fails: true });
  assert.match((await form.tool("fill_form", { fields: [{ selector: "#a", value: "x" }] })).result.results[0].error, /page of its own/);
});

test("a cancelled call does nothing in the page that comes later", async () => {
  const sw = await newTab(400);
  const pending = sw.tool("click", { selector: "#go" });
  setTimeout(() => sw.run(`for (const e of _inflightBridgeCalls.values()) _cancelBridgeCall(e, "stop")`), 100);
  await pending;
  assert.ok(sw.since() < 380, `${sw.since()} ms`);
  await new Promise((r) => setTimeout(r, 450));
  assert.equal(sw.clicks(), 0);
});

// Two calls at once in such a tab. cancel: "click" is cancelled after 150 ms.
const CALLERS = {
  "an agent without a session": (sw, tool, params) => sw.tool(tool, params),
  "a session": async (sw, tool, params) => {
    sw.run(`AutoDOMTabGroup.ownsTab = () => true; _tabGuard.check = async () => globalThis.__stop ?? null`);
    return { result: await direct(sw, tool, params, { origin: "bridge", clientId: "ses_a", session: true, isolated: true }) };
  },
  "the chat": async (sw, tool, params) => ({ result: await direct(sw, tool, params, { origin: "panel" }) }),
  "a scheduled prompt": async (sw, tool, params) => ({ result: await direct(sw, tool, params, { origin: "schedule" }) }),
  "a batch step": (sw, tool, params) => (tool === "click" ? sw.tool("batch_actions", { actions: [{ tool, params }] }) : sw.tool(tool, params)),
};
let calls = 0;
// As the caller's own entry makes it, with its signal in __calls.
function direct(sw, tool, params, init) {
  const key = `c${++calls}`;
  Object.assign((sw.ctx.__calls ??= {}), { [key]: { params, aborter: new AbortController(), tool } });
  return sw.run(`(async () => { const c = __calls.${key};
    try { return await _runToolHandler(c.tool, TOOL_HANDLERS.get(c.tool), c.params, _makeCallContext({ tabId: 1, ...${JSON.stringify(init)}, signal: c.aborter.signal, deadline: Date.now() + 20000 })); }
    catch (err) { return { error: err.message }; } })()`);
}
// Begins the other call while Firefox is about to refuse the click's first script.
function atFirstScript(sw, begin) {
  const run = sw.chrome.scripting.executeScript;
  return new Promise((resolve) => {
    let isFirst = true;
    sw.chrome.scripting.executeScript = async (spec) => {
      if (isFirst && spec.func?.name === "_pageWfObserveAct") {
        isFirst = false;
        resolve(begin());
        await tick(20);
      }
      return run(spec);
    };
  });
}
const cancelClick = (sw) => {
  for (const c of Object.values(sw.ctx.__calls ?? {})) if (c.tool === "click") c.aborter.abort("stop");
  sw.run(`for (const e of _inflightBridgeCalls.values()) if (/click|batch/.test(e.tool)) _cancelBridgeCall(e, "stop")`);
};

for (const [caller, call] of Object.entries(CALLERS)) {
  test(`a page that is coming, two calls at once: each has its own time and its own cancel (${caller})`, async () => {
    const click = ["click", { selector: "#go", timeout: 5000 }];
    const other = ["wait_for_new_tab", { timeout: 200 }];
    const sw = await newTab(600);
    const second = atFirstScript(sw, () => call(sw, ...other));
    const clicked = await call(sw, ...click);
    await second;
    assert.equal(clicked.result.error, undefined, JSON.stringify(clicked.result));
    assert.deepEqual([sw.clicks(), sw.since() >= 590], [1, true]);

    const again = await newTab(500);
    const waits = atFirstScript(again, () => call(again, "wait_for_new_tab", { timeout: 1200 }));
    setTimeout(() => cancelClick(again), 150);
    await call(again, ...click);
    assert.ok(again.since() < 400, `${again.since()} ms`);
    await tick(600);
    assert.equal(again.clicks(), 0);
    await waits;
  });
}

// Tools whose script or page tool can throw what it likes: also Firefox's own words.
const THROWERS = [
  ["evaluate_script", { script: "count()" }], ["execute_code", { code: "count()" }], ["execute_async_script", { script: "count()" }],
  ["browser_evaluate", { function: "() => count()" }], ["webmcp_call_tool", { name: "count", arguments: {} }],
];
for (const [tool, params] of THROWERS) {
  test(`${tool}: a script that throws Firefox's words runs once, and its error is told as it is`, async () => {
    for (const how of ["complete", "loading", "comes", "thrown"]) {
      const said = `${FIREFOXS_OWN} (mine)`;
      const sw = how === "comes" ? await newTab(100) : await ready({ gecko: true, tab: { url: "https://crm.test/", status: how === "loading" ? "loading" : "complete" } });
      const run = sw.chrome.scripting.executeScript;
      let ran = 0;
      sw.chrome.scripting.executeScript = async (spec) => {
        const text = `${spec.func} ${JSON.stringify(spec.args ?? [])}`;
        const out = await run(spec);
        if (!/count/.test(JSON.stringify(spec.args ?? [])) && !/count\(\)/.test(text)) return out;
        ran++;
        return how === "thrown" ? [{ frameId: 0, error: { message: said } }] : [{ frameId: 0, result: { ok: false, error: said } }];
      };
      const { result } = await sw.tool(tool, params);
      assert.equal(ran, 1, `${how}: ${JSON.stringify(result)}`);
      assert.equal(String(result.error), said, how);
    }
  });
}

test("two scripts of one tool, the second refused a moment after the first: the tool still waits for the page", async () => {
  const sw = await newTab(300);
  const run = sw.chrome.scripting.executeScript;
  sw.chrome.scripting.executeScript = async (spec) => {
    if (spec.func?.name === "pageScan" && sw.since() < 200) await tick(30);
    return run(spec);
  };
  const { result } = await sw.tool("take_snapshot", {});
  assert.equal(result.error, undefined, JSON.stringify(result));
});

test("a tool that has been in the page is not run again when a later script of it is refused", async () => {
  const sw = await newTab(30);
  sw.run(`TOOL_HANDLERS.set("extract_text", async () => { globalThis.__n = (globalThis.__n || 0) + 1; await executeInTab(1, function first() {}).catch(() => {}); await _sleep(80); await executeInTab(1, function second() {}); })`);
  const run = sw.chrome.scripting.executeScript;
  sw.chrome.scripting.executeScript = async (spec) => {
    if (spec.func?.name === "first") return [{ result: 1 }]; // it was let in
    if (spec.func?.name === "second") throw new Error(FIREFOXS_OWN);
    return run(spec);
  };
  const { result } = await sw.tool("extract_text", {});
  assert.equal(sw.run("__n"), 1);
  assert.ok(result.error);
});

// A browser keeps a script for a page that is still being parsed, and the script dies with that page.
for (const gecko of [true, false]) {
  test(`an action for a page that is replaced while it is parsed does nothing in the page that comes (${gecko ? "Firefox" : "Chromium"})`, async () => {
    const actions = [["click", { selector: "#go" }], ["click", { ref: "@e1" }], ["press_key", { key: "Enter" }],
      ["right_click", { selector: "#go", observe: false }], ["click_at_coordinates", { x: 5, y: 5, observe: false }], ["click_by_index", { index: 1, observe: false }]];
    const both = actions.flatMap(([tool, params]) => ("observe" in params ? [[tool, params]] : [[tool, params], [tool, { ...params, observe: false }]]));
    for (const [tool, params] of both) {
      const sw = await ready({ gecko, tab: { url: "https://crm.test/a", status: "loading" } });
      const run = sw.chrome.scripting.executeScript;
      const inB = [];
      let isB = false;
      sw.chrome.scripting.executeScript = async (spec) => {
        if (spec.injectImmediately) return run(spec);
        if (isB) return inB.push(spec.func?.name || String(spec.func).slice(0, 60)), run(spec);
        await tick(150);
        throw new Error("Frame with ID 0 was removed.");
      };
      setTimeout(() => {
        isB = true;
        Object.assign(sw.tabs.get(1), { url: "https://crm.test/b", status: "complete" });
      }, 100);
      const { result } = await sw.tool(tool, params);
      const acts = inB.filter((name) => !/Arm|Collect|Secrets|Cursor|collectSecrets/.test(name));
      assert.deepEqual(acts, [], `${tool} ${JSON.stringify(params)}: ${JSON.stringify(result)}`);
      assert.notEqual(result.success, true, tool);
    }
  });
}

test("a page no script may enter: emulation says why in the usual words", async () => {
  for (const [tool, params] of [["emulate", { userAgent: "x" }], ["set_geolocation", { latitude: 1, longitude: 2 }]]) {
    const sw = await ready(noEntry({ closed: () => true }));
    const { result } = await sw.tool(tool, params);
    assert.match(String(result.error), /Firefox shows a page of its own at this address/, `${tool}: ${JSON.stringify(result)}`);
  }
});

test("upload_file asks for the contents once, and a refusal after that is told", async () => {
  const sw = await newTab(30);
  let asked = 0;
  sw.ctx.__contents = async () => (asked++, [{ name: "a", base64: "" }]);
  sw.run("_uploadContents = __contents");
  const script = sw.chrome.scripting.executeScript;
  sw.chrome.scripting.executeScript = async (spec) => {
    if (spec.func?.name !== "_pageFileInput") return script(spec);
    if (spec.args.length > 1) throw new Error(FIREFOXS_OWN); // sets the files
    if (sw.since() < 40) throw new Error(FIREFOXS_OWN);
    return [{ frameId: 0, documentId: "d", result: { kind: "single" } }];
  };
  const result = await direct(sw, "upload_file", { selector: "#f", files: ["/tmp/a.txt"] }, { origin: "bridge" });
  assert.match(String(result.error), /^Upload failed: /, JSON.stringify(result));
  assert.equal(asked, 1, JSON.stringify(result));
});

test("a cancel after the page came, but before it takes the click, still counts", async () => {
  const sw = await newTab(100);
  const run = sw.chrome.scripting.executeScript;
  sw.chrome.scripting.executeScript = async (spec) => {
    const out = await run(spec);
    if (spec.func?.name !== "_pageWfObserveAct" && sw.since() > 100) cancelClick(sw);
    return out;
  };
  await sw.tool("click", { selector: "#go" });
  await tick(100);
  assert.equal(sw.clicks(), 0);
});

test("a page that came is the call's only as the guard says: the user may have opened it", async () => {
  const sw = await newTab(150);
  sw.ctx.__stop = { error: "TAB_NAVIGATED: theirs", stop: true };
  const { result } = await CALLERS["a session"](sw, "click", { selector: "#go" });
  assert.match(result.error, /TAB_NAVIGATED: theirs/);
  assert.equal(sw.clicks(), 0);
  // One that had it on loan has been told at once, and asks no more.
  const lent = await newTab(150);
  lent.run(`_tabGuard.whileOurs = async (tabId, work) => (await Promise.race([work, _sleep(50)]))`);
  await CALLERS["a session"](lent, "click", { selector: "#go" });
  await tick(300);
  assert.equal(lent.clicks(), 0);
  // The user's tab in front is another one by now.
  const chat = await newTab(150);
  chat.tabs.set(2, { id: 2, url: "https://user.test/", status: "complete", active: true });
  chat.chrome.tabs.query = async () => [{ ...chat.tabs.get(chat.since() < 100 ? 1 : 2) }];
  const moved = await direct(chat, "click", { selector: "#go" }, { origin: "panel", tabId: null });
  assert.match(moved.error, /Another tab is in front now/);
  assert.equal(chat.clicks(), 0);
});

test("the steps of a batch are judged one by one, not by the tab it starts from", async () => {
  const page = { siteAccess: ["https://crm.test/*"], closed: () => false, tab: { url: "https://other.test/" } };
  const sw = await ready(noEntry(page));
  sw.chrome.tabs.update = async (id, to) => ({ ...Object.assign(sw.tabs.get(id), to) });
  const { result } = await sw.tool("batch_actions", { stopOnError: false, actions: [
    { tool: "click", params: { selector: "#go" } },
    { tool: "navigate", params: { url: "https://crm.test/lead/8", timeout: 50 } },
    { tool: "click", params: { selector: "#go" } },
  ] });
  assert.equal(result.executed, 3);
  assert.equal(result.results[0].result.error, OTHER_SITE);
  assert.equal(result.results[2].result.error, undefined, JSON.stringify(result.results[2].result));
  for (const tool of ["workflow_run", "workflow_run_many"]) {
    assert.notEqual((await sw.tool(tool, { workflow: "none" })).result?.error, NO_ACCESS, tool);
  }
});

test("a client without a tab is told to open one, whatever the access", async () => {
  for (const siteAccess of [false, ["https://crm.test/*"]]) {
    const sw = loadSw({ gecko: true, siteAccess });
    await tick(20);
    const refused = await sw.run(`_runToolHandler("click", TOOL_HANDLERS.get("click"), { selector: "#go" }, { isolated: true, tabId: null, clientId: "new" }).catch((err) => err)`);
    assert.match(refused.message ?? refused.error, /^NO_AUTODOM_TAB/);
  }
});

test("captureTab is not even looked at while access is missing", async () => {
  // Firefox takes a function away for good when it is read without its permission.
  const page = { siteAccess: false, closed: () => false };
  const sw = await ready(noEntry(page));
  let gone = false;
  Object.defineProperty(sw.chrome.tabs, "captureTab", {
    get() {
      gone ||= page.siteAccess === false;
      return gone ? undefined : async () => "data:image/png;base64,AAAA";
    },
  });
  const shoot = () => sw.run("AutoDOMFirefoxCdp.sendCommand({ tabId: 1 }, 'Page.captureScreenshot', {}).then(() => 'ok', (err) => err.message)");
  await sw.run("AutoDOMFirefoxCdp.attach({ tabId: 1 }, '1.3')");
  assert.equal(await shoot(), NO_ACCESS);
  page.siteAccess = undefined;
  assert.equal(await shoot(), "ok");
});

test("a wait on a restricted page ends at once", async () => {
  const sw = await ready(noEntry({ closed: () => true, tab: { url: "about:config" } }));
  const { result, ms } = await sw.tool("wait_for_element", { selector: "#go", timeout: 3000 });
  assert.equal(result.error, RESTRICTED);
  assert.ok(ms < 1500, `took ${ms} ms`);
});

test("the page itself saying it lacks a permission is left as it is", async () => {
  const sw = await ready({ gecko: true, scripts: { _pageGetHtml: () => ({ error: "Permission denied by the page" }) } });
  const { result } = await sw.tool("evaluate_script", { script: "1" });
  assert.doesNotMatch(JSON.stringify(result), /restricted|no access to websites/);
});

test("Chromium asks nothing about site access and keeps its own error", async () => {
  let asked = 0;
  const sw = await ready({ setup: (chrome) => (chrome.permissions = { contains: async () => (asked++, false), onAdded: event(), onRemoved: event() }) });
  asked = 0;
  assert.equal((await sw.tool("click", { selector: "#go" })).result.error, undefined);
  sw.chrome.scripting.executeScript = async () => {
    throw new Error("Cannot access a chrome:// URL");
  };
  assert.equal((await sw.tool("click", { selector: "#go" })).result.error, "Cannot inject script into this page (chrome:// or extension pages are restricted): Cannot access a chrome:// URL");
  assert.equal(asked, 0);
});

test("back and forward: when the page could not be asked for want of access, that is the reason", async () => {
  for (const siteAccess of [false, ["https://other.test/*"]]) {
    const page = noEntry({ siteAccess, closed: () => true });
    const sw = await ready(page);
    sw.chrome.tabs.goBack = async () => {};
    const { error } = (await sw.tool("navigate", { action: "back" })).result;
    assert.equal(error, `The tab did not go back. Whether there is a previous page is not known: ${siteAccess ? OTHER_SITE : NO_ACCESS}`);
    sw.chrome.tabs.goForward = async () => {
      throw new Error("Cannot go forward.");
    };
    const forward = (await sw.tool("navigate", { action: "forward" })).result.error;
    assert.equal(forward, `The browser cannot go forward from this page: Cannot go forward. ${siteAccess ? OTHER_SITE : NO_ACCESS}`);
  }
  const open = await ready(noEntry({ closed: () => true }));
  open.chrome.tabs.goBack = async () => {};
  assert.match((await open.tool("navigate", { action: "back" })).result.error, /Most likely there is no previous page/);
});

test("the panel learns whether to offer the button, and diagnostics tell", async () => {
  const ask = (sw) => new Promise((resolve) => {
    for (const fn of sw.chrome.runtime.onMessage.listeners) fn({ type: "SITE_ACCESS" }, panelSender(sw.chrome), resolve);
  });
  assert.deepEqual(plain(await ask(loadSw({ gecko: true, siteAccess: false }))), { missing: true, some: false });
  assert.deepEqual(plain(await ask(loadSw({ gecko: true, siteAccess: ["https://crm.test/*"] }))), { missing: true, some: true });
  assert.deepEqual(plain(await ask(loadSw({ gecko: true }))), { missing: false, some: true });
  assert.deepEqual(plain(await ask(loadSw({ setup: (chrome) => (chrome.permissions = { contains: async () => false }) }))), { missing: false }, "Chromium asks for it in its own way");
  assert.equal((await (await ready({ gecko: true, siteAccess: false })).run("_bridgeDiagnostics('codex')")).siteAccess, false);
  assert.equal("siteAccess" in (await (await ready({})).run("_bridgeDiagnostics('codex')")), false);
});

// ─── The button in the panel ─────────────────────────────────

function panelPage(missing, more = {}) {
  const node = () => ({ children: [], listeners: {}, hidden: false, textContent: "", append(...kids) { this.children.push(...kids); }, replaceChildren(...kids) { this.children = kids; }, addEventListener(type, fn) { this.listeners[type] = fn; } });
  const area = Object.assign(node(), { hidden: true });
  const requests = [];
  const state = { missing, answer: true, some: false, asleep: 0, ...more };
  const chrome = {
    permissions: {
      request: (what) => (requests.push(plain(what)), Promise.resolve().then(() => { if (state.answer) state.missing = false; return state.answer; })),
      onAdded: event(),
      onRemoved: event(),
    },
    runtime: {
      sendMessage: async () => {
        if (state.asleep-- > 0) throw new Error("Could not establish connection");
        return { missing: state.missing, some: state.some };
      },
    },
  };
  const ctx = { setTimeout: (fn) => setTimeout(fn, 1), document: { createElement: node, getElementById: (id) => (id === "siteAccessArea" ? area : null) }, chrome };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(readFileSync(join(EXT, "sidepanel", "site-access.js"), "utf8"), ctx);
  const button = () => area.children.find((n) => n.listeners.click);
  return { area, state, requests, chrome, button, text: () => area.children.map((n) => n.textContent).join(" | ") };
}

test("the button asks for access inside the click itself, and goes once it is given", async () => {
  const page = panelPage(true);
  await tick();
  assert.equal(page.area.hidden, false);
  assert.equal(page.button().textContent, "Allow access to websites");
  page.state.answer = false;
  page.button().listeners.click();
  assert.deepEqual(page.requests, [{ origins: ["<all_urls>"] }], "before anything is awaited");
  await tick();
  assert.equal(page.area.hidden, false);
  assert.match(page.text(), /Access was not given/);
  page.state.answer = true;
  page.button().listeners.click();
  await tick();
  assert.equal(page.area.hidden, true);
});

test("the button comes and goes with access that changes elsewhere", async () => {
  const page = panelPage(false);
  await tick();
  assert.equal(page.area.hidden, true);
  page.state.missing = true;
  page.chrome.permissions.onRemoved.fire({});
  await tick();
  assert.equal(page.area.hidden, false);
  page.state.missing = false;
  page.chrome.permissions.onAdded.fire({});
  await tick();
  assert.equal(page.area.hidden, true);
});

test("the panel says what is true: no site, or some", async () => {
  const none = panelPage(true);
  await tick();
  assert.match(none.text(), /AutoDOM has no access to websites, so it cannot read or use any page\./);
  const some = panelPage(true, { some: true });
  await tick();
  assert.equal(some.area.hidden, false);
  assert.match(some.text(), /AutoDOM has access to some websites only\. It cannot read or use the others, take screenshots or record a tab\./);
  assert.ok(some.button());
});

test("the button appears although the worker did not answer at first", async () => {
  const page = panelPage(true, { asleep: 3 });
  await tick(30);
  assert.equal(page.area.hidden, false);
});
