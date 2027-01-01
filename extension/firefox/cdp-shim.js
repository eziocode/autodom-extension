/**
 * AutoDOM — what stands in for chrome.debugger in Firefox
 *
 * Tools send DevTools protocol commands through AutoDOMBrowser.cdp. Firefox
 * gives add-ons no such protocol, so this answers the same commands with
 * Firefox's own APIs. Same members as chrome.debugger, plus:
 *
 *   registerDomain(domain, { [command]: async (tabId, params) => result })
 *       adds commands; a domain may be registered in parts, by several files
 *   emit(tabId, method, params)   sends an event, only for an attached tab
 *   isAttached(tabId)
 *   whyNot(method)                null when the command is answered, else the reason
 *   refusal(what, method)         the error to throw for a part of a command, e.g. an option
 */
(function () {
  "use strict";

  // The one place for reasons: by command, else by domain, else the last line.
  const PER_TAB = "add-ons have no API for it that affects only one tab";
  const NOT_POSSIBLE = {
    Accessibility: "add-ons cannot read the accessibility tree",
    Input: "add-ons cannot create trusted input",
    Tracing: "add-ons have no tracing API",
    "Emulation.setCPUThrottlingRate": PER_TAB,
    "Emulation.setEmulatedMedia": PER_TAB,
    "Emulation.setLocaleOverride": PER_TAB,
    "Emulation.setTimezoneOverride": PER_TAB,
    "Emulation.setTouchEmulationEnabled": PER_TAB,
    // Parts of a command that is answered.
    "Emulation.setDeviceMetricsOverride.deviceScaleFactor": "add-ons cannot change a page's pixel ratio. Leave it out to keep the screen's own",
    "Emulation.setDeviceMetricsOverride.mobile": "add-ons cannot make a page behave as in a mobile browser. Leave it out to set only the size",
    "Network.emulateNetworkConditions.uploadThroughput": "add-ons cannot slow down what a page sends",
    "Page.printToPDF": "add-ons can only open a save dialog for a PDF and never get its data",
    Runtime: "add-ons cannot run code outside the page's own security policy",
    "": "add-ons have no access to the DevTools protocol",
  };
  const reasonFor = (method) => NOT_POSSIBLE[method] || NOT_POSSIBLE[method.split(".")[0]] || NOT_POSSIBLE[""];
  const refusal = (what, method = what) => new Error(AutoDOMBrowser.notPossible(what, reasonFor(method)).error);

  function makeEvent() {
    const listeners = new Set();
    return {
      addListener: (fn) => void listeners.add(fn),
      removeListener: (fn) => void listeners.delete(fn),
      hasListener: (fn) => listeners.has(fn),
      fire(...args) {
        for (const fn of [...listeners]) {
          try {
            fn(...args);
          } catch (err) {
            console.error("[AutoDOM] protocol listener failed:", err);
          }
        }
      },
    };
  }

  const onEvent = makeEvent();
  const onDetach = makeEvent();
  const attached = new Set(); // tabIds
  const commands = new Map(); // "Page.captureScreenshot" -> handler

  function registerDomain(domain, handlers) {
    for (const [name, handler] of Object.entries(handlers)) commands.set(`${domain}.${name}`, handler);
  }

  function emit(tabId, method, params = {}) {
    if (attached.has(tabId)) onEvent.fire({ tabId }, method, params);
  }

  const whyNot = (method) => (commands.has(method) ? null : reasonFor(method));

  async function attach({ tabId }) {
    await chrome.tabs.get(tabId); // rejects when there is no such tab
    // ensureDebugger looks for these words.
    if (attached.has(tabId)) throw new Error(`Already attached to the tab with id: ${tabId}.`);
    attached.add(tabId);
  }

  function requireAttached(tabId) {
    if (!attached.has(tabId)) throw new Error(`Debugger is not attached to the tab with id: ${tabId}.`);
  }

  function release(tabId, reason) {
    if (attached.delete(tabId)) onDetach.fire({ tabId }, reason);
  }

  async function detach({ tabId }) {
    requireAttached(tabId);
    release(tabId, "detached");
  }

  async function sendCommand({ tabId }, method, params) {
    requireAttached(tabId);
    const handler = commands.get(method);
    if (!handler) throw refusal(method);
    return (await handler(tabId, params || {})) ?? {};
  }

  chrome.tabs.onRemoved.addListener((tabId) => release(tabId, "target_closed"));

  globalThis.AutoDOMFirefoxCdp = {
    attach,
    detach,
    sendCommand,
    onEvent,
    onDetach,
    registerDomain,
    emit,
    isAttached: (tabId) => attached.has(tabId),
    whyNot,
    refusal,
  };
})();
