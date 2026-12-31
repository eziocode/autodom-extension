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

  const { openPrompt, isOpen } = AutoDOMBrowser.panel; // the panel pages connect there in every browser
  const openSidebar = () => chrome.sidebarAction.open();

  globalThis.AutoDOMBrowser = {
    engine: "gecko",
    name: () => "Firefox",
    // Looked up on each use: the file that defines it loads after this one.
    get cdp() {
      return globalThis.AutoDOMFirefoxCdp;
    },
    can: { trustedInput: false, axTree: false, cspEval: false, tabSound: false, localFiles: false, showToCapture: false, watchQuietly: true },
    keepAwake,
    panel: {
      // Firefox refuses this unless it runs directly in the user's click or key press.
      async toggle() {
        await chrome.sidebarAction.toggle();
        return true;
      },
      open: openSidebar,
      openPrompt: (windowId) => openPrompt(windowId, openSidebar),
      isOpen,
      needsGesture: true,
      otherWay: "Open it from Firefox's View menu: Sidebar, then AutoDOM.",
    },
    linkChanged: (on) => AutoDOMFirefoxDialogs.linkChanged(on),
    takeoverChanged: (tabId, on) => AutoDOMFirefoxDialogs.takeoverChanged(tabId, on),
    isDialogOpen: (tabId) => AutoDOMFirefoxDialogs.isDialogOpen(tabId),
    dialogReported: (tabId, dialogId) => AutoDOMFirefoxDialogs.dialogReported(tabId, dialogId),
    dialogNotReported: (tabId, dialogId) => AutoDOMFirefoxDialogs.dialogNotReported(tabId, dialogId),
    dialogToAnswer: (tabId) => AutoDOMFirefoxDialogs.dialogToAnswer(tabId),
    leavePage: (what, tabId, leave) => AutoDOMFirefoxDialogs.leavePage(what, tabId, leave),
    setupHint: "Run `autodom setup`.",
    setupTakesId: false,
    siteAccess: () => AutoDOMFirefoxAccess.siteAccess(),
    someAccess: () => AutoDOMFirefoxAccess.someAccess(),
    // captureVisibleTab would need the user's click on the icon where access is missing.
    captureVisible: (tab, options) => AutoDOMFirefoxAccess.captureTab(tab.id, options),
    toolRefusal: (tool, address) => AutoDOMFirefoxAccess.toolRefusal(tool, address),
    pageRefusal: (message, tabId, frame) => AutoDOMFirefoxAccess.pageRefusal(message, tabId, frame),
    unseenRequests: () => AutoDOMFirefoxAccess.unseenRequests(),
    closedFrame: (tabId, open) => AutoDOMFirefoxAccess.closedFrame(tabId, open),
    recorder: (message) => AutoDOMFirefoxRecorder(message),
    onRecording: (fn) => (AutoDOMFirefoxRecorder.onChange = fn),
    updateNote: (installType) =>
      installType === "development"
        ? "This AutoDOM is loaded for this session only. Firefox does not update it, and removes it when Firefox closes."
        : "Firefox updates AutoDOM by itself. To look for an update now, open about:addons, press the gear button and choose Check for Updates.",
    notPossible: (what, reason) => ({ error: `${what} is not possible in Firefox: ${reason}` }),
  };
})();
