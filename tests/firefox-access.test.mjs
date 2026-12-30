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
const FIREFOX_REFUSES = () => {
  throw new Error("Missing host permission for the tab");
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
    ["batch_actions", { actions: [{ tool: "click", params: { selector: "#go" } }] }],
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
  for (const tool of ["list_tabs", "get_pinned_tab", "list_downloads", "finish_session"]) {
    assert.notEqual((await sw.tool(tool, {})).result?.error, NO_ACCESS, tool);
  }
});

test("access to the tab's own site is enough", async () => {
  const page = { siteAccess: ["https://crm.test/*"], closed: () => false };
  const sw = await ready(noEntry(page));
  assert.equal((await sw.tool("click", { selector: "#go" })).result.error, undefined);
  sw.tabs.get(1).url = "https://other.test/";
  assert.equal((await sw.tool("click", { selector: "#go" })).result.error, NO_ACCESS);
});

test("a page no add-on may touch gives the restricted-page error, with or without access", async () => {
  for (const siteAccess of [undefined, false]) {
    for (const url of ["https://addons.mozilla.org/en-US/firefox/", "about:config", "view-source:https://crm.test/", "https://crm.test/files/report.PDF?x=1", "moz-extension://other/page.html"]) {
      const sw = await ready(noEntry({ siteAccess, closed: () => true, tab: { url } }));
      const { error } = (await sw.tool("click", { selector: "#go" })).result;
      assert.match(error, /^Cannot inject script into this page: it is restricted\. Firefox lets no add-on act on /, `${url}, access ${siteAccess ?? true}: ${error}`);
    }
  }
  // The address does not always tell a PDF; Firefox's refusal does, when access is there.
  const pdf = await ready(noEntry({ closed: () => true, tab: { url: "https://crm.test/files/7" } }));
  assert.match((await pdf.tool("click", { selector: "#go" })).result.error, /it is restricted\..*PDF viewer/);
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
  assert.match(await shoot(), /Missing host permission/);
  page.siteAccess = undefined;
  assert.equal(await shoot(), "ok");
});

test("a wait on a restricted page ends at once", async () => {
  const sw = await ready(noEntry({ closed: () => true, tab: { url: "about:config" } }));
  const { result, ms } = await sw.tool("wait_for_element", { selector: "#go", timeout: 3000 });
  assert.match(result.error, /it is restricted/);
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

test("the panel learns whether to offer the button, and diagnostics tell", async () => {
  const ask = (sw) => new Promise((resolve) => {
    for (const fn of sw.chrome.runtime.onMessage.listeners) fn({ type: "SITE_ACCESS" }, panelSender(sw.chrome), resolve);
  });
  assert.deepEqual(plain(await ask(loadSw({ gecko: true, siteAccess: false }))), { missing: true });
  assert.deepEqual(plain(await ask(loadSw({ gecko: true }))), { missing: false });
  assert.deepEqual(plain(await ask(loadSw({ setup: (chrome) => (chrome.permissions = { contains: async () => false }) }))), { missing: false }, "Chromium asks for it in its own way");
  assert.equal((await (await ready({ gecko: true, siteAccess: false })).run("_bridgeDiagnostics('codex')")).siteAccess, false);
  assert.equal("siteAccess" in (await (await ready({})).run("_bridgeDiagnostics('codex')")), false);
});

// ─── The button in the panel ─────────────────────────────────

function panelPage(missing) {
  const node = () => ({ children: [], listeners: {}, hidden: false, textContent: "", append(...kids) { this.children.push(...kids); }, replaceChildren(...kids) { this.children = kids; }, addEventListener(type, fn) { this.listeners[type] = fn; } });
  const area = Object.assign(node(), { hidden: true });
  const requests = [];
  const state = { missing, answer: true };
  const chrome = {
    permissions: {
      request: (what) => (requests.push(plain(what)), Promise.resolve().then(() => { if (state.answer) state.missing = false; return state.answer; })),
      onAdded: event(),
      onRemoved: event(),
    },
    runtime: { sendMessage: async () => ({ missing: state.missing }) },
  };
  const ctx = { document: { createElement: node, getElementById: (id) => (id === "siteAccessArea" ? area : null) }, chrome };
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
