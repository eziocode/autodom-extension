/**
 * AutoDOM — the Firefox side of the browser adapter (background/browser-adapter.js
 * says what each member is for). Only the Firefox build loads this file.
 */
(function () {
  "use strict";

  // Firefox suspends the event page after 30 s, even while WebSocket messages
  // flow. A call to an extension API that answers starts the 30 s again.
  const AWAKE_INTERVAL_MS = 20000;
  let awakeTimer = null;

  function keepAwake(on) {
    if (on === (awakeTimer !== null)) return;
    if (on) {
      awakeTimer = setInterval(() => {
        chrome.runtime.getPlatformInfo().catch(() => {});
      }, AWAKE_INTERVAL_MS);
    } else {
      clearInterval(awakeTimer);
      awakeTimer = null;
    }
  }

  const { isOpen, promptIn } = globalThis.AutoDOMBrowser.panel; // the panels' ports, kept there for every browser
  globalThis.AutoDOMBrowser = {
    engine: "gecko",
    name: () => "Firefox",
    // Looked up on each use: the file that defines it loads after this one.
    get cdp() {
      return globalThis.AutoDOMFirefoxCdp;
    },
    can: { trustedInput: false, axTree: false, cspEval: false, tabSound: false, localFiles: false, showToCapture: false, scaledCapture: true, watchQuietly: true },
    keepAwake,
    panel: {
      // Firefox refuses this unless it runs directly in the user's click or key press.
      async toggle() {
        await chrome.sidebarAction.toggle();
        return true;
      },
      open: () => chrome.sidebarAction.open(),
      openPrompt: (windowId) => promptIn(windowId, () => chrome.sidebarAction.open()),
      isOpen,
    },
    linkChanged: (on) => AutoDOMFirefoxDialogs.linkChanged(on),
    takeoverChanged: (tabId, on) => AutoDOMFirefoxDialogs.takeoverChanged(tabId, on),
    isDialogOpen: (tabId) => AutoDOMFirefoxDialogs.isDialogOpen(tabId),
    dialogReported: (tabId, clientId) => AutoDOMFirefoxDialogs.dialogReported(tabId, clientId),
    dialogToAnswer: (tabId, clientId) => AutoDOMFirefoxDialogs.dialogToAnswer(tabId, clientId),
    leavePage: (what, tabId, leave) => AutoDOMFirefoxDialogs.leavePage(what, tabId, leave),
    setupHint: "Run `autodom setup`, then restart Firefox.",
    setupTakesId: false,
    notPossible: (what, reason) => ({ error: `${what} is not possible in Firefox: ${reason}` }),
  };
})();
