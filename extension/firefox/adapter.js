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

  // How Firefox got this add-on, its version, and whether it may work on every website, for the server's status.
  async function aboutAddon() {
    const [self, siteAccess] = await Promise.all([
      Promise.resolve().then(() => chrome.management.getSelf()).catch(() => null),
      AutoDOMFirefoxAccess.siteAccess(),
    ]);
    // "development": loaded from about:debugging, so it is gone after a restart.
    return { ...(self?.installType && { install: self.installType === "development" ? "temporary" : "installed" }), version: chrome.runtime.getManifest().version, siteAccess };
  }

  const { openPrompt, isOpen } = AutoDOMBrowser.panel; // the panel pages connect there in every browser
  const openSidebar = () => chrome.sidebarAction.open();

  globalThis.AutoDOMBrowser = {
    engine: "gecko",
    name: () => "Firefox",
    aboutAddon,
    // Looked up on each use: the file that defines it loads after this one.
    get cdp() {
      return globalThis.AutoDOMFirefoxCdp;
    },
    can: { trustedInput: false, axTree: false, cspEval: false, tabSound: false, localFiles: false, showToCapture: false, scaledCapture: true, watchQuietly: true, sizeInCssPx: true, sizeOutlivesDebugger: true },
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
    linkChanged(on) {
      AutoDOMFirefoxEmulation.linkChanged(on);
      return AutoDOMFirefoxDialogs.linkChanged(on);
    },
    takeoverChanged: (tabId, on) => AutoDOMFirefoxDialogs.takeoverChanged(tabId, on),
    isDialogOpen: (tabId) => AutoDOMFirefoxDialogs.isDialogOpen(tabId),
    dialogReported: (tabId, dialogId, clientId) => AutoDOMFirefoxDialogs.dialogReported(tabId, dialogId, clientId),
    dialogNotReported: (tabId, dialogId, clientId) => AutoDOMFirefoxDialogs.dialogNotReported(tabId, dialogId, clientId),
    dialogToAnswer: (tabId, clientId) => AutoDOMFirefoxDialogs.dialogToAnswer(tabId, clientId),
    leavePage: (what, tabId, leave) => AutoDOMFirefoxEmulation.leavePage(what, tabId, () => AutoDOMFirefoxDialogs.leavePage(what, tabId, leave)),
    captureSource: {
      console: "page",
      network: "webrequest",
      recorded: "with Firefox's webRequest API",
      note: "In Firefox fetch calls have the type XHR too, so XHR here means either.",
      uncertain: / ?\(uncertain: (.*)\)$/,
    },
    consoleNote: (tabId) => AutoDOMFirefoxHooks.noteFor(tabId),
    networkRules: (tabId, rules) => AutoDOMFirefoxFetch.setRules(tabId, rules),
    whyNotType: (type) => AutoDOMFirefoxFetch.whyNotType(type),
    noteOnReply: (tabId) => AutoDOMFirefoxEmulation.noteOnReply(tabId),
    giveBack: (tabId) => AutoDOMFirefoxEmulation.giveBack(tabId),
    giveBackMs: 10000, // the tab may have to come back from a window of its own
    tabSize: null,
    emulating: (getTab, clientId, work) => AutoDOMFirefoxEmulation.emulating(getTab, clientId, work),
    async emulationNote({ userAgent, network, geolocation, clientId }) {
      const offline = network === "offline" || network?.offline;
      return [
        `Applied until ${geolocation ? "set_geolocation {clear:true}" : "emulate {reset:true}"}${AutoDOMFirefoxEmulation.hasSession(clientId) ? ", the tab closes or the session ends" : " or the tab closes"}.`,
        (userAgent || network) && "Requests of the site's service worker are not affected.",
        (userAgent || offline || geolocation) && "about:blank and srcdoc frames may read the real values at first.",
        network?.downloadKbps > 0 && "The speed counts unpacked bytes.",
        geolocation && "A page that the site's service worker answers may read the real place at first.",
        (userAgent || network || geolocation) && !(await AutoDOMFirefoxAccess.siteAccess()) && "Websites that AutoDOM has no access to are not affected, also not in frames or for requests of this page.",
        geolocation && "A location watch that was already running when the page got its first place keeps the real one.",
      ].filter(Boolean).join(" ");
    },
    userIsAway: (windowId) => AutoDOMFirefoxEmulation.userIsAway(windowId),
    isViewportWindow: (windowId) => AutoDOMFirefoxEmulation.isViewportWindow(windowId),
    setupHint: "Run `autodom setup`.",
    restartAfterSetup: false,
    setupTakesId: false,
    siteAccess: () => AutoDOMFirefoxAccess.siteAccess(),
    someAccess: () => AutoDOMFirefoxAccess.someAccess(),
    cookieStoreOf: async (tab) => tab?.cookieStoreId, // of a private window, or of a container
    incognitoSetting: 'open about:addons, click AutoDOM and set "Run in Private Windows" to Allow.',
    isPrivateStore: (storeId) => storeId === "firefox-private",
    // captureVisibleTab would need the user's click on the icon where access is missing.
    captureVisible: (tab, options) => AutoDOMFirefoxAccess.captureTab(tab.id, options),
    noAccess: (address) => AutoDOMFirefoxAccess.noAccess(address),
    toolRefusal: (tool, address, params, status) => AutoDOMFirefoxAccess.toolRefusal(tool, address, params, status),
    executeScript: (injection) => AutoDOMFirefoxAccess.executeScript(injection),
    isRefusal: (err) => AutoDOMFirefoxAccess.isRefusal(err),
    watchScripts: (tabId) => AutoDOMFirefoxAccess.watchScripts(tabId),
    pageComes: (tabId, limits) => AutoDOMFirefoxAccess.pageComes(tabId, limits),
    unseenRequests: (so) => AutoDOMFirefoxAccess.unseenRequests(so),
    rulesReach: (added) => AutoDOMFirefoxAccess.rulesReach(added),
    closedFrame: (tabId, open) => AutoDOMFirefoxAccess.closedFrame(tabId, open),
    recorder: (message) => AutoDOMFirefoxRecorder(message),
    onRecording: (fn) => (AutoDOMFirefoxRecorder.onChange = fn),
    updateNote: (installType) =>
      installType === "development"
        ? "This AutoDOM is loaded for this session only. Firefox does not update it, and removes it when Firefox closes."
        : "Firefox updates AutoDOM by itself, from its page at Mozilla. To look for an update now, open about:addons, press the gear button and choose Check for Updates.",
    notPossible: (what, reason) => ({ error: `${what} is not possible in Firefox: ${reason}` }),
  };
})();
