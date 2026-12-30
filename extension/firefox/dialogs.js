/**
 * AutoDOM — page dialogs in Firefox
 *
 * Chromium reports alert, confirm and prompt through chrome.debugger and lets it
 * answer them. Here dialog-hook.js, in the page, makes a synchronous request that
 * is held while the dialog is open; this file answers with the same events and
 * command (Page.javascriptDialogOpening, …Closed, Page.handleJavaScriptDialog).
 *
 * The request never reaches the site: every one is cancelled, whoever made it.
 * One that AutoDOM does not want is cancelled at once, and the hook then opens the
 * browser's own dialog. Pages keep the hook after the link ended and while this
 * page sleeps, so the listener is always there.
 *
 *   AutoDOMFirefoxDialogs = { linkChanged, takeoverChanged, leavePage }
 *   (see background/browser-adapter.js)
 */
(function () {
  "use strict";

  const { registerDomain, emit, onDetach } = AutoDOMFirefoxCdp;

  const HOOK_FILE = "firefox/dialog-hook.js";
  const HOOK_ID = "autodom-dialog-hook";
  const TYPES = ["alert", "confirm", "prompt"];
  const HOLD_MS = 5 * 60 * 1000;
  const MAX_IN_TAB = 5;
  const MAX_IN_ALL = 50;
  const MAX_TEXT = 10000;
  const SHOWN_AFTER_MS = 100; // a native dialog gone sooner was never on screen
  const CANCEL = { cancel: true };

  let linked = false;
  let mode = "owned"; // the dialogWatch setting
  const takenOver = new Set(); // tabIds
  const watched = new Set(); // tabIds that sent Page.enable
  // tabId -> its open dialogs, the one tools see first:
  // { id, tabId, frameId, documentId, type, message, defaultPrompt, timer,
  //   release: ends the held request; null: the user's own dialog,
  //   onlyUser: why the agent cannot answer it }
  const open = new Map();
  let asking = []; // tabIds of requests whose dialog is being read

  const within = (ms, promise, otherwise) => {
    let timer;
    const late = new Promise((resolve) => (timer = setTimeout(resolve, ms, otherwise)));
    return Promise.race([promise, late]).finally(() => clearTimeout(timer));
  };

  // ─── Whose dialog it is ─────────────────────────────────────

  // One promise for all, so what waits for it goes on in the order it came.
  // First used after all background files have loaded.
  let readyPromise = null;
  const ready = () => (readyPromise ??= start());
  async function start() {
    AutoDOMTabGroup.onRelease((clientId) => {
      for (const tabId of AutoDOMTabGroup.managedTabIds(clientId)) giveToUser(tabId, "the session has ended");
    });
    const [features] = await Promise.all([AutoDOMFeatures.get(), AutoDOMTabGroup.ready()]);
    mode = features.dialogWatch;
  }

  const isOwned = (tabId) => AutoDOMTabGroup.isOwnedByAnyClient(tabId);
  const inTab = (tabId) => open.get(tabId) ?? [];
  const isHeld = (dialog) => Boolean(dialog.release);

  // Why a dialog of the tab is the user's. null: it is AutoDOM's to hold.
  function whyUser(tabId) {
    if (!linked) return "AutoDOM is not linked to its server";
    if (mode === "off") return "the dialogWatch setting is off";
    if (takenOver.has(tabId)) return "the user has taken over the tab";
    if (!isOwned(tabId)) return "AutoDOM did not open this tab";
    return null;
  }

  function isFull(tabId) {
    const all = [...open.values()].flat().filter(isHeld).map((dialog) => dialog.tabId).concat(asking);
    return all.length >= MAX_IN_ALL || all.filter((id) => id === tabId).length >= MAX_IN_TAB;
  }

  // ─── The open dialogs ───────────────────────────────────────

  function show(tabId) {
    const [dialog] = inTab(tabId);
    if (!dialog || !watched.has(tabId)) return;
    const { type, message, defaultPrompt, onlyUser } = dialog;
    emit(tabId, "Page.javascriptDialogOpening", { type, message, defaultPrompt, ...(onlyUser && { onlyUser }) });
  }

  function add(dialog) {
    const dialogs = inTab(dialog.tabId);
    open.set(dialog.tabId, dialogs);
    dialogs.push(dialog);
  }

  function remove(dialog) {
    const { tabId } = dialog;
    const dialogs = inTab(tabId);
    const at = dialogs.indexOf(dialog);
    if (at < 0) return;
    clearTimeout(dialog.timer);
    dialogs.splice(at, 1);
    if (!dialogs.length) open.delete(tabId);
    letGo(dialog);
    if (at > 0) return;
    emit(tabId, "Page.javascriptDialogClosed");
    // Later: handle_dialog forgets the tab's dialog once its command has returned.
    if (dialogs.length) setTimeout(show, 0, tabId);
  }

  function letGo(dialog) {
    dialog.release?.();
    dialog.release = null;
  }

  // The hook opens the browser's own dialog, which stays open until the user answers.
  function giveUp(dialog, reason) {
    if (!isHeld(dialog)) return;
    clearTimeout(dialog.timer);
    dialog.onlyUser = reason;
    letGo(dialog);
    if (inTab(dialog.tabId)[0] === dialog) show(dialog.tabId);
  }

  const giveToUser = (tabId, reason) => [...inTab(tabId)].forEach((dialog) => giveUp(dialog, reason));

  // After a change of link, setting or takeover.
  function recheck() {
    for (const tabId of [...open.keys()]) {
      const reason = whyUser(tabId);
      if (reason) giveToUser(tabId, reason);
    }
  }

  // ─── From the pages ─────────────────────────────────────────

  // Both run in the hook's world, where only the add-on can write.
  function _readDialog(id) {
    return window.__autodomDialogs?.read(id) ?? null;
  }
  function _answerDialog(id, answer) {
    return window.__autodomDialogs?.answer(id, answer) ?? false;
  }

  // At once, not when the page has loaded: a dialog can hold up the loading.
  async function inDocument(tabId, documentId, func, args) {
    const [frame] = await chrome.scripting.executeScript({ target: { tabId, documentIds: [documentId] }, func, args, injectImmediately: true });
    return frame?.result;
  }

  // What the hook says about a dialog, as far as it can be one.
  function checked(dialog) {
    if (!TYPES.includes(dialog?.type)) return null;
    const text = (value) => (typeof value === "string" ? value.slice(0, MAX_TEXT) : "");
    return { type: dialog.type, message: text(dialog.message), defaultPrompt: text(dialog.defaultPrompt) };
  }

  // Returns when the request may end. Tab, frame and document come from the browser.
  async function hold({ url, tabId, frameId, documentId }) {
    await ready();
    if (whyUser(tabId) || isFull(tabId)) return;
    const id = new URL(url).search.slice(1);
    asking.push(tabId);
    let dialog = null;
    try {
      // A page can make such a request itself; then no call is waiting in the hook.
      dialog = checked(await inDocument(tabId, documentId, _readDialog, [id]));
    } finally {
      asking.splice(asking.indexOf(tabId), 1);
    }
    if (!dialog || whyUser(tabId) || inTab(tabId).some((other) => other.id === id)) return;
    await new Promise((release) => {
      const held = { ...dialog, id, tabId, frameId, documentId, release };
      held.timer = setTimeout(giveUp, HOLD_MS, held, "nobody answered it for 5 minutes");
      add(held);
      if (inTab(tabId)[0] === held) show(tabId);
    });
  }

  chrome.webRequest.onBeforeRequest.addListener(
    async (details) => {
      if (details.tabId >= 0 && details.type === "xmlhttprequest") await hold(details).catch(() => {});
      return CANCEL;
    },
    { urls: ["*://*/__autodom_dialog__*"] },
    ["blocking"],
  );

  // The browser's own dialog opens in the page.
  function nativeOpened(tabId, { frameId, documentId }, { id, dialog }) {
    const known = inTab(tabId).find((other) => other.id === id);
    if (known) return giveUp(known, "the page did not wait for the answer");
    const shown = checked(dialog);
    if (!shown || !(isOwned(tabId) || watched.has(tabId))) return;
    const why = whyUser(tabId) ?? (isFull(tabId) ? "the page opened too many dialogs at once" : "the page's own security policy keeps AutoDOM from answering");
    const native = { ...shown, id, tabId, frameId, documentId, release: null, onlyUser: why };
    native.timer = setTimeout(showNative, SHOWN_AFTER_MS, native);
    add(native);
  }

  async function showNative(native) {
    const { tabId, frameId, documentId } = native;
    // The page may have been left just before its message came.
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => null);
    if (frame?.documentId !== documentId) remove(native);
    else if (inTab(tabId)[0] === native) show(tabId);
  }

  async function onHookMessage(message, sender) {
    const tabId = sender.tab?.id; // none: the tab is already closed
    await ready();
    if (tabId == null) return;
    if (message.type === "AUTODOM_DIALOG_HOOK") return isOwned(tabId) || watched.has(tabId) || openedByOwned(sender.tab);
    if (message.type === "AUTODOM_DIALOG_NATIVE") return void nativeOpened(tabId, sender, message);
    const closed = inTab(tabId).find((dialog) => dialog.id === message.id);
    if (closed) remove(closed);
  }

  // A page of ours opened it: it becomes AutoDOM's in a moment (tab-isolation.js).
  const openedByOwned = (tab) => tab.openerTabId != null && isOwned(tab.openerTabId);

  chrome.runtime.onMessage.addListener((message, sender) => {
    if (message?.type === "AUTODOM_LEAVING") leaving.get(message.id)?.told(message.asks);
    else if (/^AUTODOM_DIALOG_(HOOK|NATIVE|CLOSED)$/.test(message?.type)) return onHookMessage(message, sender);
  });

  chrome.webNavigation.onCommitted.addListener(({ tabId, frameId, documentId }) => {
    const gone = inTab(tabId).filter((dialog) => (frameId === 0 || dialog.frameId === frameId) && dialog.documentId !== documentId);
    gone.forEach(remove);
    if (frameId === 0) hasLeft(tabId);
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    [...inTab(tabId)].forEach(remove);
    takenOver.delete(tabId);
    watched.delete(tabId);
    hasLeft(tabId);
  });

  onDetach.addListener(({ tabId }) => watched.delete(tabId));

  // ─── The hook ───────────────────────────────────────────────

  const addHook = (tabId) =>
    chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: [HOOK_FILE], injectImmediately: true }).catch(() => {});

  // New pages get the hook only while it is of use.
  let registering = Promise.resolve();
  function syncHook() {
    registering = registering.then(async () => {
      const wanted = linked && mode !== "off";
      const there = (await chrome.scripting.getRegisteredContentScripts({ ids: [HOOK_ID] })).length > 0;
      if (wanted === there) return;
      if (!wanted) return chrome.scripting.unregisterContentScripts({ ids: [HOOK_ID] });
      await chrome.scripting.registerContentScripts([
        { id: HOOK_ID, js: [HOOK_FILE], matches: ["<all_urls>"], allFrames: true, matchOriginAsFallback: true, runAt: "document_start", persistAcrossSessions: false },
      ]);
      // AutoDOM's tabs that loaded while there was no link.
      for (const { owned } of AutoDOMTabGroup.snapshot()) owned.forEach(addHook);
    }).catch((err) => console.warn("[AutoDOM] Dialog hook:", err?.message || err));
  }

  function changed() {
    recheck();
    syncHook();
  }

  async function linkChanged(on) {
    linked = on;
    await ready();
    changed();
  }

  async function takeoverChanged(tabId, on) {
    if (on) takenOver.add(tabId);
    else takenOver.delete(tabId);
    await ready();
    recheck();
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    const features = area === "local" && changes[AutoDOMFeatures.KEY];
    if (!features) return;
    // Not from get(): its cache may still hold the old value.
    ready().then(() => {
      mode = AutoDOMFeatures.normalize(features.newValue).dialogWatch;
      changed();
    });
  });

  // ─── The protocol ───────────────────────────────────────────

  const notPossible = (what, why) =>
    Object.assign(new Error(AutoDOMBrowser.notPossible(what, `${why}, and only the user can answer that`).error), { notPossible: true });

  registerDomain("Page", {
    async enable(tabId) {
      await ready();
      watched.add(tabId);
      // Not in Firefox's own dialog: scripts wait there until it is answered.
      if (!inTab(tabId).length) await within(1000, addHook(tabId));
      show(tabId);
    },

    async handleJavaScriptDialog(tabId, { accept, promptText }) {
      const [dialog] = inTab(tabId);
      if (!dialog) throw new Error("No dialog is showing");
      if (!isHeld(dialog)) throw notPossible("handle_dialog", dialog.onlyUser);
      // Out of the list first, so a second call cannot answer it too.
      const { release } = dialog;
      dialog.release = null;
      remove(dialog);
      const answer = { accept: accept === true, ...(promptText !== undefined && { text: String(promptText) }) };
      const taken = await inDocument(tabId, dialog.documentId, _answerDialog, [dialog.id, answer]).catch(() => false);
      release();
      if (!taken) throw new Error("the page went away before it got the answer");
    },
  });

  // ─── "Leave this page?" ─────────────────────────────────────
  // Firefox asks the user when the page wants it and the user has used the page.
  // Add-ons can neither see nor answer that question, and the call that leaves
  // the page then never ends. So the page is asked, just before, to tell.

  const leaving = new Map(); // id -> { tabId, told(asks), done() }
  const LEAVE_MS = 500;

  function hasLeft(tabId) {
    for (const leave of leaving.values()) if (leave.tabId === tabId) leave.done();
  }

  // Runs in every frame, in the add-on's world. Added last, so it runs after the page's own.
  function _watchLeave(id) {
    const tell = (e) => {
      if (!e.isTrusted) return;
      removeEventListener("beforeunload", tell);
      const asks = Boolean((e.defaultPrevented || e.returnValue) && navigator.userActivation.hasBeenActive);
      chrome.runtime.sendMessage({ type: "AUTODOM_LEAVING", id, asks }).catch(() => {});
    };
    addEventListener("beforeunload", tell);
  }

  async function leavePage(what, tabId, leave) {
    const id = crypto.randomUUID();
    const watch = chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: _watchLeave, args: [id], injectImmediately: true });
    let silent = (await within(LEAVE_MS, watch.catch(() => []), [])).length;
    if (!silent) return leave();
    try {
      const decided = new Promise((resolve) => {
        const told = (asks) => {
          if (asks || --silent === 0) resolve(asks);
        };
        leaving.set(id, { tabId, told, done: () => resolve(false) });
      });
      const left = leave();
      const asks = await Promise.race([decided, left.then(() => within(LEAVE_MS, decided, false))]);
      if (!asks) return await left;
      left.catch(() => {}); // it goes on, or not, when the user answers
      return { error: notPossible(what, "the page asks before it is left").message };
    } finally {
      leaving.delete(id);
    }
  }

  globalThis.AutoDOMFirefoxDialogs = { linkChanged, takeoverChanged, leavePage };
})();
