/**
 * AutoDOM — scripts that watch or answer inside a page, in Firefox
 *
 * console-hook.js, records-hook.js and mock-hook.js run only in the tabs whose console or
 * requests are captured or whose requests are mocked, and leave when that ends. They run in
 * the add-on's own world (…-hook.js); two have a part that runs as code of the page
 * (…-page.js); see dialog-page.js for why.
 *
 * They must be there before the page's first script. Firefox can register a script only
 * for all tabs, so instead the text of a new page is held back, for some milliseconds,
 * until the scripts are in it.
 *
 *   AutoDOMFirefoxHooks = {
 *     install(tabId, name, config) -> Promise   into the pages of the tab, now and later;
 *                                               again: with the new config
 *     remove(tabId, name) -> Promise            ends within a second, also when the page is stuck
 *     noteFor(tabId)                            what to say with the console messages, or ""
 *   }
 */
(function () {
  "use strict";

  const { registerDomain, emit, onDetach } = AutoDOMFirefoxCdp;

  // In this order: the page's part takes the link that the hook leaves for it.
  const FILES = {
    console: ["firefox/console-hook.js", "firefox/console-page.js"],
    mock: ["firefox/mock-hook.js", "firefox/mock-page.js"],
    records: ["firefox/records-hook.js"],
  };
  const INSTALL_MS = 5000; // a page in an endless loop runs no script
  const REMOVE_MS = 1000; // the script then runs when the page can again
  const HOLD_MS = 3000; // the page goes on without the scripts then

  // tabId -> { hooks: Map(name -> config), waiting: Map(frameId -> let go), stop,
  //            host: of the tab's page, documents: IDs of those with hooks since that host,
  //            isBlind: a script's result did not name its document,
  //            hasMoved: from one host to another, mayMix: since then a message came that may
  //            be from the page before }
  const tabs = new Map();

  // Both run in the hooks' world.
  function _startHook(name, config) {
    window.__autodomHooks?.[name]?.start(config);
  }
  function _stopHook(name) {
    window.__autodomHooks?.[name]?.stop();
  }

  function within(ms, promise) {
    let timer;
    const late = new Promise((_, reject) => (timer = setTimeout(reject, ms, new Error("the page does not answer"))));
    return Promise.race([promise, late]).finally(() => clearTimeout(timer));
  }

  const hostOf = (url) => (URL.canParse(url) ? new URL(url).host : "");

  // One name at a time, because only the result of the last file is told.
  async function injectOne(tabId, target, name, config) {
    const run = async (more) => {
      const frames = await within(INSTALL_MS, chrome.scripting.executeScript({ target: { tabId, ...target }, injectImmediately: true, ...more }));
      return { frames, top: frames.find((frame) => !frame.frameId) ?? {} };
    };
    const [hookFile, pageFile] = FILES[name];
    const first = await run({ files: [hookFile] });
    const tab = tabs.get(tabId);
    for (const { documentId } of first.frames) {
      if (documentId) tab?.documents.add(documentId);
      else if (tab && !target.documentIds) tab.isBlind = true;
    }
    const second = await run({ func: _startHook, args: [name, config] });
    const third = pageFile ? await run({ files: [pageFile], world: "MAIN" }) : { top: {} };
    // The capture may have ended meanwhile, or have another config.
    const now = tabs.get(tabId)?.hooks;
    if (!now?.has(name)) return void (await run({ func: _stopHook, args: [name] }));
    if (now.get(name) !== config) await run({ func: _startHook, args: [name, now.get(name)] });
    for (const { top } of [first, second, third]) if (top.error) throw new Error(`a script failed in the page: ${top.error.message ?? top.error}`);
    if (name === "console" && third.top.result === false) tellLocked(tabId);
  }

  const inject = (tabId, target, configs) => Promise.all(configs.map(([name, config]) => injectOne(tabId, target, name, config)));

  async function install(tabId, name, config = null) {
    let tab = tabs.get(tabId);
    if (!tab) {
      tab = { hooks: new Map(), waiting: new Map(), documents: new Set(), host: "" };
      tab.stop = AutoDOMRequests.listen(tabId, { onHeadersReceived: [(d) => holdText(tab, d), ["blocking", "responseHeaders"]] });
      tabs.set(tabId, tab);
    }
    const before = [...tab.hooks].find(([other]) => other === name);
    tab.hooks.set(name, config);
    const { url } = await chrome.tabs.get(tabId);
    tab.host ||= hostOf(url);
    try {
      await injectOne(tabId, { allFrames: true }, name, config);
    } catch (err) {
      // An empty tab takes no scripts; the page it goes to will.
      if (url === "about:blank") return;
      // As it was before, also in the page.
      if (before) {
        tab.hooks.set(...before);
        await within(REMOVE_MS, chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: _startHook, args: before, injectImmediately: true })).catch(() => {});
      } else await remove(tabId, name);
      throw err;
    }
  }

  async function remove(tabId, name) {
    const tab = tabs.get(tabId);
    if (!tab?.hooks.delete(name)) return;
    if (!tab.hooks.size) forget(tabId);
    await within(REMOVE_MS, chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: _stopHook, args: [name], injectImmediately: true })).catch(() => {});
  }

  function forget(tabId) {
    const tab = tabs.get(tabId);
    tabs.delete(tabId);
    tab.stop();
    for (const letGo of tab.waiting.values()) letGo();
  }

  // ─── Before the page's first script ─────────────────────────

  function holdText(tab, { requestId, frameId, type, statusCode, responseHeaders }) {
    if (type !== "main_frame" && type !== "sub_frame") return;
    if (statusCode >= 300 && statusCode < 400) return;
    const header = (name) => responseHeaders?.find((h) => h.name.toLowerCase() === name)?.value;
    if (!/html|xml/i.test(header("content-type") || "html") || /^attachment/i.test(header("content-disposition") || "")) return;

    const held = [];
    let timer;
    let started = false;
    let released = false;
    let ended = false;
    let over = false;
    const filter = chrome.webRequest.filterResponseData(requestId);
    // In one go: when the background page ends there is no later.
    const flush = () => {
      if (!started || !released || over) return;
      over = true;
      try {
        for (const data of held.splice(0)) filter.write(data);
        if (ended) filter.close();
        else filter.disconnect(); // the rest goes straight to the page
      } catch (_) {} // the page is already gone
    };
    // From here on: what delays the answer, as an emulated latency, does not count.
    filter.onstart = () => {
      started = true;
      if (!released) timer = setTimeout(letGo, HOLD_MS);
      flush();
    };
    filter.ondata = ({ data }) => held.push(data);
    filter.onstop = () => (ended = true);
    tab.waiting.get(frameId)?.();
    const letGo = () => {
      clearTimeout(timer);
      released = true;
      flush();
    };
    tab.waiting.set(frameId, letGo);
  }

  // Suspended, updated or turned off: text not written by then would be missing in the page.
  addEventListener("unload", () => {
    for (const tab of tabs.values()) for (const letGo of tab.waiting.values()) letGo();
  });

  // The new document exists, and none of its text has been read.
  chrome.webNavigation.onCommitted.addListener(async ({ tabId, frameId, documentId, url }) => {
    const tab = tabs.get(tabId);
    if (!tab) return;
    const host = hostOf(url);
    if (frameId === 0 && host && host !== tab.host) {
      tab.hasMoved ||= Boolean(tab.host); // the first site of an empty tab is no move
      tab.host = host;
      tab.documents.clear();
      tab.isBlind = false;
      tab.mayMix = false;
    }
    tab.documents.add(documentId);
    const letGo = tab.waiting.get(frameId);
    await inject(tabId, { documentIds: [documentId] }, [...tab.hooks]).catch(() => {});
    letGo?.();
    if (tab.waiting.get(frameId) === letGo) tab.waiting.delete(frameId);
  });

  onDetach.addListener(({ tabId }) => {
    for (const name of [...(tabs.get(tabId)?.hooks.keys() ?? [])]) remove(tabId, name);
  });

  // ─── The console ────────────────────────────────────────────

  const EVENTS = ["Runtime.consoleAPICalled", "Runtime.exceptionThrown", "Log.entryAdded"];

  // Only from a script of ours in a web page (background/senders.js, which loads after this file).
  const isFromPage = (sender) => AutoDOMSenders.senderKind(sender, { extensionId: chrome.runtime.id, root: chrome.runtime.getURL("") }) === "page";
  chrome.runtime.onMessage.addListener((message, sender) => {
    if (message?.type !== AutoDOMSenders.HOOKS.log || !isFromPage(sender)) return;
    const tabId = sender.tab.id;
    const tab = tabs.get(tabId);
    if (!tab?.hooks.has("console")) return Promise.resolve(false); // from before a restart
    // debug-capture.js empties its lists for a new site. A frame of the page before, in
    // another process, can still be talking then.
    // Where Firefox does not say which document it is, the message counts, and noteFor() says so.
    const isNamed = sender.documentId && !tab.isBlind;
    if (isNamed && !tab.documents.has(sender.documentId)) return;
    if (!isNamed && tab.hasMoved) tab.mayMix = true;
    for (const [method, params] of message.entries) if (EVENTS.includes(method)) emit(tabId, method, params);
  });

  const tellLocked = (tabId) =>
    emit(tabId, "Log.entryAdded", {
      entry: { source: "other", level: "warning", timestamp: Date.now(), text: "AutoDOM: what this page writes to its console cannot be captured, because the page has locked it. Errors, rejections and policy violations are captured." },
    });

  registerDomain("Runtime", {
    enable: (tabId) => install(tabId, "console"),
    disable: (tabId) => remove(tabId, "console"),
  });
  // Its messages come with those of the console and of the network.
  registerDomain("Log", { enable: async () => {}, disable: async () => {} });

  const noteFor = (tabId) =>
    tabs.get(tabId)?.mayMix ? "This Firefox does not say which page a message is from, so a few may be from the page before, also of another site." : "";

  globalThis.AutoDOMFirefoxHooks = { install, remove, noteFor };
})();
