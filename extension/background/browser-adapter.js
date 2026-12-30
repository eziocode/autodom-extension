/**
 * AutoDOM — browser adapter
 *
 * The one place for what differs between browsers. This file is the Chromium
 * side; the Firefox build loads firefox/adapter.js right after it, which puts
 * its own AutoDOMBrowser in place of this one. Chromium never loads that file.
 *
 *   AutoDOMBrowser = {
 *     engine: "chromium" | "gecko",
 *     answersOpenDialog: true         an answer goes to whichever dialog is open, so the worker
 *                                     makes sure that it is the one the agent knows. Chromium only
 *     name() -> string                the label this browser gives the bridge
 *     cdp                             chrome.debugger, or what stands in for it.
 *                                     undefined: this browser has neither.
 *                                     cdp.whyNot(method): only the stand-in has it.
 *     can: { trustedInput, axTree, cspEval, tabSound,
 *            localFiles               open a file by its path; if not, the bridge sends contents
 *            showToCapture,           bring a hidden tab forward for a moment to photograph it
 *            watchQuietly }           learn of dialogs without a debugging bar, so in every tab
 *                                     AutoDOM acts on, whatever dialogWatch says
 *     keepAwake(on)                   keep the background page from being suspended
 *     panel.toggle(windowId) -> Promise<boolean>   false: no panel of its own
 *     linkChanged(on)                 the link to the bridge began or ended
 *     takeoverChanged(tabId, on)      the user took a tab over, or gave it back
 *     isDialogOpen(tabId) -> Promise<boolean>   whether the dialog last reported for the
 *                                     tab is still there. Chromium reports the end itself
 *     dialogReported(tabId, dialogId) a reply that names this dialog has left for the agent
 *     dialogNotReported(tabId, dialogId)   it did not get there
 *     dialogToAnswer(tabId)           a dialogId for Page.handleJavaScriptDialog, so that the
 *                                     answer cannot go to another one. Chromium has none
 *     leavePage(what, tabId, leave) -> Promise   runs leave(), which navigates or closes the
 *                                     tab. { error } when the page asks the user first and
 *                                     this browser lets nobody else answer
 *     captureSource: { console, network,   where captured output comes from, for `source`
 *                      recorded, note,      the same for a recording's comment; what else to
 *                                     know about captured requests, or ""
 *                      uncertain }     finds in a status text why the request may have failed
 *     consoleNote(tabId)              what to say with the captured console messages, or ""
 *     networkRules(tabId, rules) -> { error } | { note } | null   the rules network_rules is
 *                                     about to apply to the tab, or, when that failed, those
 *                                     that stay. error: this browser cannot do one
 *     whyNotType(resourceType)        why requests cannot be picked by this type, or null
 *     needsLinkProof: boolean         the bridge challenges this browser; the helper answers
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
      }
    });
    port.onDisconnect.addListener(() => {
      if (sidePanelPorts.get(key) === port) sidePanelPorts.delete(key);
    });
  });

  globalThis.AutoDOMBrowser = {
    engine: "chromium",
    answersOpenDialog: true,
    name,
    get cdp() {
      return chrome.debugger;
    },
    can: { trustedInput: true, axTree: true, cspEval: true, tabSound: true, localFiles: true, showToCapture: true, watchQuietly: false },
    keepAwake() {}, // the socket and the offscreen page do it
    panel: { toggle: togglePanel },
    linkChanged() {},
    takeoverChanged() {},
    isDialogOpen: async () => true,
    dialogReported() {},
    dialogNotReported() {},
    dialogToAnswer() {},
    leavePage: (_what, _tabId, leave) => leave(),
    captureSource: { console: "cdp", network: "cdp", recorded: "over the DevTools protocol", note: "" },
    consoleNote: () => "",
    networkRules: () => null,
    whyNotType: () => null,
    needsLinkProof: false,
    setupHint: null,
    setupTakesId: true,
    notPossible: (what, reason) => ({ error: `${what} is not possible in ${name()}: ${reason}` }),
  };
})();
