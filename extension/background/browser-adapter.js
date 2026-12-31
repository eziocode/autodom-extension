/**
 * AutoDOM — browser adapter
 *
 * The one place for what differs between browsers. This file is the Chromium
 * side; the Firefox build loads firefox/adapter.js right after it, which puts
 * its own AutoDOMBrowser in place of this one. Chromium never loads that file.
 *
 *   AutoDOMBrowser = {
 *     engine: "chromium" | "gecko",
 *     name() -> string                the label this browser gives the bridge
 *     cdp                             chrome.debugger, or what stands in for it.
 *                                     undefined: this browser has neither.
 *                                     cdp.whyNot(method): only the stand-in has it.
 *     can: { trustedInput, axTree, cspEval, tabSound,
 *            localFiles               open a file by its path; if not, the bridge sends contents
 *            showToCapture,           bring a hidden tab forward for a moment to photograph it
 *            scaledCapture,           photograph a part of the page, or at another scale,
 *                                     without repainting the live tab (see tab-size.js)
 *            watchQuietly }           learn of dialogs without a debugging bar, so in every tab
 *                                     AutoDOM acts on, whatever dialogWatch says
 *     keepAwake(on)                   keep the background page from being suspended
 *     panel.toggle(windowId) -> Promise<boolean>   false: no panel of its own
 *     panel.open(windowId) -> Promise              needs the user's click or key press
 *     panel.openPrompt(windowId) -> Promise        the same, with the cursor in the prompt
 *     panel.isOpen() -> boolean                    is one open in any window?
 *     linkChanged(on)                 the link to the bridge began or ended
 *     takeoverChanged(tabId, on)      the user took a tab over, or gave it back
 *     isDialogOpen(tabId) -> Promise<boolean>   whether the dialog last reported for the
 *                                     tab is still there. Chromium reports the end itself
 *     dialogReported(tabId, clientId) a tool has just named the tab's dialog to that client
 *     dialogToAnswer(tabId, clientId) a dialogId for Page.handleJavaScriptDialog, so that the
 *                                     answer cannot go to another one. Chromium has none
 *     leavePage(what, tabId, leave) -> Promise   runs leave(), which navigates or closes the
 *                                     tab. { error } when the page asks the user first and
 *                                     this browser lets nobody else answer
 *     setupHint: string | null        what to do when the helper is missing
 *     setupTakesId: boolean           setup can add this extension's ID to the helper's callers
 *     notPossible(what, reason) -> { error }
 *   }
 */
(function () {
  "use strict";

  // The first brand that is not Chromium itself or a "Not A Brand" filler.
  function name() {
    try {
      const brands = globalThis.navigator?.userAgentData?.brands || [];
      for (const b of brands) {
        const brand = String(b?.brand || "").trim();
        if (brand && brand !== "Chromium" && !brand.startsWith("Not")) return brand;
      }
    } catch (_) {}
    return "Chromium";
  }

  // ─── Side Panel Liveness Registry ────────────────────────────
  // Chrome exposes `sidePanel.open()` but no `close()`. To make
  // Cmd/Ctrl+Shift+K a true toggle, the side-panel page connects a
  // long-lived port on load. Presence of a port for a windowId means
  // the panel is open; on a second shortcut press we ask the panel to
  // `window.close()` itself over that port.
  const sidePanelPorts = new Map(); // windowId -> Port
  const focusPrompt = new Set(); // windows whose panel should focus the prompt once it is there

  async function togglePanel(windowId) {
    if (typeof chrome.sidePanel?.open !== "function") return false;
    const existing = sidePanelPorts.get(windowId);
    if (existing) {
      try {
        existing.postMessage({ type: "AUTODOM_SIDEPANEL_CLOSE" });
      } catch (_) {
        // Port already torn down — drop it and fall through to open.
        sidePanelPorts.delete(windowId);
      }
      if (sidePanelPorts.has(windowId)) return true;
    }
    await chrome.sidePanel.open({ windowId });
    return true;
  }

  // One that is open only gets the cursor. `open` opens the browser's panel.
  async function openPrompt(windowId, open) {
    const port = sidePanelPorts.get(windowId);
    if (port) return port.postMessage({ type: "AUTODOM_SIDEPANEL_FOCUS" });
    focusPrompt.add(windowId);
    await open();
  }

  const openPanel = async (windowId) => {
    if (typeof chrome.sidePanel?.open === "function") await chrome.sidePanel.open({ windowId });
  };

  // Listens in every browser: a panel page nobody answers reconnects for ever.
  chrome.runtime?.onConnect?.addListener((port) => {
    if (port.name !== "autodom-sidepanel") return;
    // The side panel page has no associated tab in port.sender, so the
    // page sends its windowId in the first message. Until then, key by
    // a sentinel and let the message fix the entry.
    let key = "__pending__";
    sidePanelPorts.set(key, port);
    port.onMessage.addListener((msg) => {
      if (msg && msg.type === "AUTODOM_SIDEPANEL_HELLO" && msg.windowId != null) {
        sidePanelPorts.delete(key);
        key = msg.windowId;
        sidePanelPorts.set(key, port);
        if (focusPrompt.delete(key)) port.postMessage({ type: "AUTODOM_SIDEPANEL_FOCUS" });
      }
    });
    port.onDisconnect.addListener(() => {
      if (sidePanelPorts.get(key) === port) sidePanelPorts.delete(key);
    });
  });

  // chrome.tabs.remove() does not return while "Leave this page?" is open. With a
  // debugger on the tab the question is reported at once; without one, only time tells.
  const CLOSE_MS = 3000;
  const ASKS = 'The page asks before it is left, so the tab is still open. Call handle_dialog {action:"accept"} to leave it, {action:"dismiss"} to stay.';
  const SILENT = "The tab did not close in time. Its page may be asking the user before it is left; then only they can answer.";
  async function leavePage(what, tabId, leave) {
    // On the way to another page the question is a dialog as any other.
    if (what === "navigate") return leave();
    const { onEvent } = chrome.debugger ?? {};
    let onDialog;
    let timer;
    const stuck = new Promise((resolve) => {
      onDialog = (source, method, params) => {
        if (source.tabId === tabId && method === "Page.javascriptDialogOpening" && params?.type === "beforeunload") resolve({ error: ASKS });
      };
      onEvent?.addListener(onDialog);
      timer = setTimeout(() => resolve({ error: SILENT }), CLOSE_MS);
    });
    try {
      const left = leave().then(() => undefined);
      left.catch(() => {}); // it may end only when the user answers
      return await Promise.race([left, stuck]);
    } finally {
      clearTimeout(timer);
      onEvent?.removeListener(onDialog);
    }
  }

  globalThis.AutoDOMBrowser = {
    engine: "chromium",
    name,
    get cdp() {
      return chrome.debugger;
    },
    can: { trustedInput: true, axTree: true, cspEval: true, tabSound: true, localFiles: true, showToCapture: true, scaledCapture: false, watchQuietly: false },
    keepAwake() {}, // the socket and the offscreen page do it
    panel: {
      toggle: togglePanel,
      open: openPanel,
      openPrompt: (windowId) => openPrompt(windowId, () => openPanel(windowId)),
      isOpen: () => sidePanelPorts.size > 0,
      promptIn: openPrompt, // for another browser's own way to open its panel
    },
    linkChanged() {},
    takeoverChanged() {},
    isDialogOpen: async () => true,
    dialogReported() {},
    dialogToAnswer() {},
    leavePage,
    setupHint: null,
    setupTakesId: true,
    notPossible: (what, reason) => ({ error: `${what} is not possible in ${name()}: ${reason}` }),
  };
})();
