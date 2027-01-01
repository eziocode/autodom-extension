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
 *            scaledCapture,           photograph a part of the page, or at another scale,
 *                                     without repainting the live tab (see tab-size.js)
 *            sizeInCssPx,             a page's size is asked for in CSS px, not in those of the screen
 *            sizeOutlivesDebugger,    and stays when the protocol lets go of the tab
 *            watchQuietly }           learn of dialogs without a debugging bar, so in every tab
 *                                     AutoDOM acts on, whatever dialogWatch says
 *     keepAwake(on)                   keep the background page from being suspended
 *     panel.toggle(windowId) -> Promise<boolean>   false: no panel of its own
 *     panel.open(windowId) -> Promise              needs the user's click or key press
 *     panel.openPrompt(windowId) -> Promise        the same, with the cursor in the prompt
 *     panel.isOpen() -> boolean                    is one open in any window?
 *     panel.needsGesture: boolean     it opens only in the user's click or key press itself,
 *                                     before anything is awaited, and the toolbar icon is ours
 *     panel.otherWay: string | null   how the user opens it when that failed
 *     linkChanged(on)                 the link to the bridge began or ended
 *     takeoverChanged(tabId, on)      the user took a tab over, or gave it back
 *     isDialogOpen(tabId) -> Promise<boolean>   whether the dialog last reported for the
 *                                     tab is still there. Chromium reports the end itself
 *     dialogReported(tabId, dialogId, clientId)   a reply that names this dialog has left for that client
 *     dialogNotReported(tabId, dialogId, clientId)   it did not get there
 *     dialogToAnswer(tabId, clientId) a dialogId for Page.handleJavaScriptDialog, so that the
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
 *     giveBack(tabId) -> Promise<string | undefined>   ends all emulation in a tab that is the
 *                                     user's again; what could not be put back
 *     giveBackMs                      how long that, and the rest of giving a tab back, may take
 *     emulating(getTab, clientId, work) -> Promise   runs a tool that emulates something in the
 *                                     tab. Firefox undoes all of it when a part fails, and
 *                                     notes who asked, to end it with that session
 *     noteOnReply(tabId) -> string | undefined   what the next reply about the tab must say
 *     emulationNote({ userAgent, network, geolocation, clientId }) -> string | undefined   how long
 *                                     these last, and what they do not reach. Firefox: a Promise
 *     tabSize                         the worker's tab-size.js, which it puts here: Firefox ends a
 *                                     size by itself too, and has to say so there
 *     userIsAway(windowId)            true: that window was made for a tab's size, and the user is
 *                                     not in it, though the tab is in front there. Ask
 *                                     AutoDOMTabGroup.userIsAway, which knows all such windows
 *     isViewportWindow(windowId)      AutoDOM made this window to give one tab its size, so it
 *                                     may close with that tab
 *     setupHint: string | null        what to do when the helper is missing
 *     restartAfterSetup: boolean      the browser sees a newly installed helper only after a restart
 *     setupTakesId: boolean           setup can add this extension's ID to the helper's callers
 *     siteAccess() -> Promise<boolean>   may AutoDOM work on every website?
 *     cookieStoreOf(tab) -> Promise<storeId | undefined>   the cookie store of the tab, for
 *                                     chrome.cookies; undefined: the normal one. Throws when it is
 *                                     not known: chrome.cookies would then take the normal one
 *     incognitoSetting: string        how the user lets AutoDOM work in private windows
 *     isPrivateStore(storeId)         is that the store of the incognito windows? It is emptied with
 *                                     the last of them, and the next ones have the same ID
 *     captureVisible(tab, options) -> Promise<data URL>   a picture of a tab that is in front
 *     noAccess(address) -> Promise<string | null>   that the user has not given AutoDOM access to
 *                                     that website. Chromium has none: its own errors say it
 *     aboutAddon() -> Promise<{ install?: "temporary" | "installed", version: string, siteAccess: boolean }>   what the
 *                                     server's status tells about the add-on. Chromium has none
 *     someAccess() -> Promise<boolean>   may it work on at least one website? Asked only where
 *                                     there is a toolRefusal. Chromium has none
 *     toolRefusal(tool, address, params, status) -> Promise<string | null>   why the tool cannot run
 *                                     on that page. status: the tab's. null: this browser says it
 *                                     by itself (Chromium)
 *     executeScript(injection) -> Promise   chrome.scripting.executeScript. When the browser refuses the
 *                                     script, the error says why in words for the agent (Firefox)
 *     isRefusal(error) -> boolean     it is such an error, so its script did not run. Asked of the
 *                                     object: a page can throw the same words. Chromium has none
 *     watchScripts(tabId) -> { begun, refused, stop }   counts the scripts for a tab from now on, the
 *                                     refused ones apart. Chromium has none
 *     pageComes(tabId, { tool, tries, until, signal }) -> Promise<boolean>   after a refusal. true: it
 *                                     was only because the page was still on its way, and now it is
 *                                     there, or never comes: try again. tries: how often that was
 *                                     done; until: the time to give up at. null: a script waits by
 *                                     itself (Chromium)
 *     closedFrame(tabId, open) -> Promise<string | null>   that AutoDOM may not enter a frame of
 *                                     the page, by its site. open: frames that did answer
 *     recorder(message) -> Promise   takes the AUTODOM_REC_* messages, with a tabId in place of a
 *                                     stream. null: the offscreen page does (Chromium)
 *     onRecording(fn)                 fn(tabId | null) when a recording began or ended. Only where
 *                                     the browser itself does not mark the tab. Chromium has none
 *     unseenRequests(so) -> Promise<string | null>   that chrome.webRequest does not report every
 *                                     request of a page right now, and which it leaves out.
 *                                     so: what follows from it for the caller
 *     rulesReach(added) -> Promise<{ error } | { note } | null>   for network_rules: which
 *                                     websites its rules do not reach. error: one of the rules
 *                                     added would do nothing
 *     updateNote(installType) -> string   only where the browser alone updates AutoDOM and
 *                                     cannot be asked to look: what to tell the user.
 *                                     Chromium has none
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

  const openPanel = async (windowId) => {
    if (typeof chrome.sidePanel?.open === "function") await chrome.sidePanel.open({ windowId });
  };

  // One that is open only gets the cursor. `open` opens this browser's panel.
  async function openPrompt(windowId, open = openPanel) {
    const port = sidePanelPorts.get(windowId);
    if (port) return port.postMessage({ type: "AUTODOM_SIDEPANEL_FOCUS" });
    focusPrompt.add(windowId);
    try {
      await open(windowId);
    } catch (err) {
      focusPrompt.delete(windowId); // or a panel opened later would take the cursor
      throw err;
    }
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
    if (what === "navigate" || what === "run_undo") return leave();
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

  // The tab does not name its store. Only an incognito window has one of its own.
  async function cookieStoreOf(tab) {
    if (!tab?.incognito) return undefined;
    const store = (await chrome.cookies.getAllCookieStores()).find(({ tabIds }) => tabIds.includes(tab.id));
    if (!store) throw new Error("the cookies of this incognito tab cannot be reached");
    return store.id;
  }

  // The other stores: "0" is the normal windows'.
  const isPrivateStore = (storeId) => storeId != null && storeId !== "0";

  globalThis.AutoDOMBrowser = {
    engine: "chromium",
    answersOpenDialog: true,
    name,
    get cdp() {
      return chrome.debugger;
    },
    can: { trustedInput: true, axTree: true, cspEval: true, tabSound: true, localFiles: true, showToCapture: true, scaledCapture: false, watchQuietly: false, sizeInCssPx: false, sizeOutlivesDebugger: false },
    keepAwake() {}, // the socket and the offscreen page do it
    panel: { toggle: togglePanel, open: openPanel, openPrompt, isOpen: () => sidePanelPorts.size > 0, needsGesture: false, otherWay: null },
    linkChanged() {},
    takeoverChanged() {},
    isDialogOpen: async () => true,
    dialogReported() {},
    dialogNotReported() {},
    dialogToAnswer() {},
    leavePage,
    captureSource: { console: "cdp", network: "cdp", recorded: "over the DevTools protocol", note: "" },
    consoleNote: () => "",
    networkRules: () => null,
    whyNotType: () => null,
    noteOnReply() {},
    giveBack: async () => {}, // it ended with the debugger
    giveBackMs: 2000,
    emulating: (_getTab, _clientId, work) => work(),
    emulationNote: ({ geolocation }) => (geolocation ? undefined : "Applied until emulate {reset:true}, the tab closes, or the debugger is detached."),
    tabSize: null,
    userIsAway: () => false,
    isViewportWindow: () => false,
    setupHint: null,
    restartAfterSetup: true,
    setupTakesId: true,
    siteAccess: () => chrome.permissions.contains({ origins: ["<all_urls>"] }),
    cookieStoreOf,
    get incognitoSetting() {
      const word = { "Microsoft Edge": "InPrivate", Brave: "Private" }[name()] || "Incognito";
      return `open the browser's extensions page (chrome://extensions), press Details at AutoDOM and turn on "Allow in ${word}".`;
    },
    isPrivateStore,
    captureVisible: (tab, options) => chrome.tabs.captureVisibleTab(tab.windowId, options),
    noAccess: null,
    toolRefusal: null,
    executeScript: (injection) => chrome.scripting.executeScript(injection),
    isRefusal: null,
    watchScripts: null,
    pageComes: null,
    closedFrame: null,
    unseenRequests: null,
    rulesReach: null,
    recorder: null,
    onRecording: null,
    updateNote: null,
    notPossible: (what, reason) => ({ error: `${what} is not possible in ${name()}: ${reason}` }),
  };
})();
