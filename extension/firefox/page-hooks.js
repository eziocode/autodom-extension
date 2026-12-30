/**
 * AutoDOM — scripts that watch or answer inside a page, in Firefox
 *
 * console-hook.js and mock-hook.js run only in the tabs whose console is captured or
 * whose requests are mocked, and leave when that ends. Each has a part in the add-on's
 * own world (…-hook.js) and one that runs as code of the page (…-page.js); see
 * dialog-page.js for why.
 *
 * They must be there before the page's first script. Firefox can register a script only
 * for all tabs, so instead the text of a new page is held back, for some milliseconds,
 * until the scripts are in it.
 *
 *   AutoDOMFirefoxHooks = {
 *     install(tabId, name, config) -> Promise   into the pages of the tab, now and later;
 *                                               again: with the new config
 *     remove(tabId, name) -> Promise
 *   }
 */
(function () {
  "use strict";

  const { registerDomain, emit, onDetach } = AutoDOMFirefoxCdp;

  // In this order: the page's part takes the link that the hook leaves for it.
  const FILES = {
    console: ["firefox/console-hook.js", "firefox/console-page.js"],
    mock: ["firefox/mock-hook.js", "firefox/mock-page.js"],
  };
  const HOLD_MS = 3000; // the page goes on without the scripts then

  const tabs = new Map(); // tabId -> { hooks: Map(name -> config), waiting: Map(frameId -> go on), stop }

  // Both run in the hooks' world.
  function _startHooks(configs) {
    for (const [name, config] of configs) window.__autodomHooks?.[name]?.start(config);
  }
  function _stopHook(name) {
    window.__autodomHooks?.[name]?.stop();
  }

  async function inject(tabId, target, configs) {
    const run = (more) => chrome.scripting.executeScript({ target: { tabId, ...target }, injectImmediately: true, ...more });
    const files = (part) => configs.map(([name]) => FILES[name][part]);
    await run({ files: files(0) });
    await run({ func: _startHooks, args: [configs] });
    await run({ files: files(1), world: "MAIN" });
  }

  async function install(tabId, name, config = null) {
    let tab = tabs.get(tabId);
    if (!tab) {
      tab = { hooks: new Map(), waiting: new Map() };
      tab.stop = AutoDOMRequests.listen(tabId, { onHeadersReceived: [(d) => holdText(tab, d), ["blocking", "responseHeaders"]] });
      tabs.set(tabId, tab);
    }
    tab.hooks.set(name, config);
    try {
      await inject(tabId, { allFrames: true }, [[name, config]]);
    } catch (err) {
      // An empty tab takes no scripts; the page it goes to will.
      const { url } = await chrome.tabs.get(tabId);
      if (url === "about:blank") return;
      await remove(tabId, name);
      throw err;
    }
  }

  async function remove(tabId, name) {
    const tab = tabs.get(tabId);
    if (!tab?.hooks.delete(name)) return;
    if (!tab.hooks.size) forget(tabId);
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: _stopHook, args: [name], injectImmediately: true }).catch(() => {});
  }

  function forget(tabId) {
    const tab = tabs.get(tabId);
    tabs.delete(tabId);
    tab.stop();
    for (const goOn of tab.waiting.values()) goOn();
  }

  // ─── Before the page's first script ─────────────────────────

  function holdText(tab, { requestId, frameId, type, statusCode, responseHeaders }) {
    if (type !== "main_frame" && type !== "sub_frame") return;
    if (statusCode >= 300 && statusCode < 400) return;
    const header = (name) => responseHeaders?.find((h) => h.name.toLowerCase() === name)?.value;
    if (!/html|xml/i.test(header("content-type") || "html") || /^attachment/i.test(header("content-disposition") || "")) return;

    const held = [];
    let ended = false;
    const filter = chrome.webRequest.filterResponseData(requestId);
    const started = new Promise((resolve) => (filter.onstart = resolve));
    filter.ondata = ({ data }) => held.push(data);
    filter.onstop = () => (ended = true);
    tab.waiting.get(frameId)?.();
    const ready = new Promise((resolve) => {
      const timer = setTimeout(resolve, HOLD_MS);
      tab.waiting.set(frameId, () => {
        clearTimeout(timer);
        resolve();
      });
    });
    Promise.all([started, ready]).then(() => {
      try {
        for (const data of held.splice(0)) filter.write(data);
        if (ended) filter.close();
        else filter.disconnect(); // the rest goes straight to the page
      } catch (_) {} // the page is already gone
    });
  }

  // The new document exists, and none of its text has been read.
  chrome.webNavigation.onCommitted.addListener(async ({ tabId, frameId, documentId }) => {
    const tab = tabs.get(tabId);
    if (!tab) return;
    const goOn = tab.waiting.get(frameId);
    await inject(tabId, { documentIds: [documentId] }, [...tab.hooks]).catch(() => {});
    goOn?.();
    if (tab.waiting.get(frameId) === goOn) tab.waiting.delete(frameId);
  });

  onDetach.addListener(({ tabId }) => {
    for (const name of [...(tabs.get(tabId)?.hooks.keys() ?? [])]) remove(tabId, name);
  });

  // ─── The console ────────────────────────────────────────────

  const EVENTS = ["Runtime.consoleAPICalled", "Runtime.exceptionThrown", "Log.entryAdded"];

  chrome.runtime.onMessage.addListener((message, sender) => {
    if (message?.type !== "AUTODOM_PAGE_LOG") return;
    const tabId = sender.tab?.id;
    if (!tabs.get(tabId)?.hooks.has("console")) return;
    for (const [method, params] of message.entries) if (EVENTS.includes(method)) emit(tabId, method, params);
  });

  registerDomain("Runtime", {
    enable: (tabId) => install(tabId, "console"),
    disable: (tabId) => remove(tabId, "console"),
  });
  // Its messages come with those of the console and of the network.
  registerDomain("Log", { enable: async () => {}, disable: async () => {} });

  globalThis.AutoDOMFirefoxHooks = { install, remove };
})();
