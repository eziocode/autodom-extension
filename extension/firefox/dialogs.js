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
 *   AutoDOMFirefoxDialogs = { linkChanged, takeoverChanged, isDialogOpen, dialogReported,
 *                             dialogNotReported, dialogToAnswer, leavePage }
 *   (see background/browser-adapter.js)
 */
(function () {
  "use strict";

  const { registerDomain, emit, onDetach } = AutoDOMFirefoxCdp;

  // In this order: the page's part takes the link that the hook leaves for it.
  const HOOK_FILE = "firefox/dialog-hook.js";
  const PAGE_FILE = "firefox/dialog-page.js";
  const HOOK_ID = "autodom-dialog-hook";
  const PAGE_ID = "autodom-dialog-page";
  const TYPES = ["alert", "confirm", "prompt"];
  const HOLD_MS = 5 * 60 * 1000;
  const MAX_IN_TAB = 5;
  const MAX_IN_ALL = 50;
  const MAX_TEXT = 10000;
  const ANSWER_MS = 1000; // a script in the page, and the page's thanks for an answer
  const SHOWN_AFTER_MS = 100; // a native dialog gone sooner was never on screen
  const CANCEL = { cancel: true };

  let linked = false;
  let goAway;
  const goingAway = new Promise((resolve) => (goAway = resolve)); // this page is
  let mode = "owned"; // the dialogWatch setting
  const takenOver = new Set(); // tabIds
  const watched = new Set(); // tabIds that sent Page.enable
  // tabId -> its open dialogs, the one tools see first:
  // { id, requestId, tabId, frameId, documentId, type, message, defaultPrompt, timer,
  //   release: ends the held request; null: the user's own dialog,
  //   onlyUser: why the agent cannot answer it }
  const open = new Map();
  const shown = new Map(); // tabId -> id of the dialog the service worker has as open
  // tabId -> { id, clientId, answered, unheard, before } of the last one named to an agent, to whose, and the
  // same of the one named before it. unheard: no reply that named it got there. Kept, also when it is gone, until
  // the tab is given back or closes.
  const reported = new Map();
  const asking = []; // tabIds of requests whose dialog is being read
  const answered = new Map(); // id -> function to call when the page has its answer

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
    AutoDOMTabGroup.onTabReleased(leaveTab);
    const [features] = await Promise.all([AutoDOMFeatures.get(), AutoDOMTabGroup.ready()]);
    mode = features.dialogWatch;
  }

  // The tabs whose dialogs AutoDOM may hold: those it opened and, with dialogWatch
  // "always", those it has adopted.
  const isOurs = (tabId) => AutoDOMTabGroup.isOwnedByAnyClient(tabId) || (mode === "always" && AutoDOMTabGroup.clientOwning(tabId) != null);
  const inTab = (tabId) => open.get(tabId) ?? [];
  const isHeld = (dialog) => Boolean(dialog.release);

  // Why a dialog of the tab is the user's. null: it is AutoDOM's to hold.
  function whyUser(tabId) {
    if (!linked) return "AutoDOM is not linked to its server";
    if (mode === "off") return "the dialogWatch setting is off";
    if (takenOver.has(tabId)) return "the user has taken over the tab";
    if (!isOurs(tabId)) return "AutoDOM did not open this tab";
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
    shown.set(tabId, dialog.id);
    emit(tabId, "Page.javascriptDialogOpening", { ...toTell(dialog), ...(dialog.onlyUser && { onlyUser: dialog.onlyUser }) });
  }

  const toTell = ({ id, type, message, defaultPrompt }) => ({ type, message, defaultPrompt, dialogId: id });

  function add(dialog) {
    const dialogs = inTab(dialog.tabId);
    open.set(dialog.tabId, dialogs);
    dialogs.push(dialog);
  }

  function remove(dialog) {
    take(dialog);
    letGo(dialog);
    showNext(dialog.tabId);
  }

  // Later: handle_dialog forgets the tab's dialog once its command has returned.
  function showNext(tabId) {
    if (inTab(tabId).length) setTimeout(show, 0, tabId);
  }

  function take(dialog) {
    const { tabId } = dialog;
    const dialogs = inTab(tabId);
    const at = dialogs.indexOf(dialog);
    if (at < 0) return;
    clearTimeout(dialog.timer);
    dialogs.splice(at, 1);
    if (!dialogs.length) open.delete(tabId);
    if (at > 0) return;
    shown.delete(tabId);
    emit(tabId, "Page.javascriptDialogClosed");
  }

  // An answer is for the dialog the agent knows, whatever has opened or gone since.
  // As long as no dialog of the tab has been named or answered, it is for the one that
  // is open when the call starts.
  function dialogReported(tabId, id, clientId = null) {
    const last = reported.get(tabId);
    if (last?.id === id && last.clientId === clientId) last.unheard = false;
    else if (id) reported.set(tabId, { id, clientId, before: last && { ...last, before: undefined } });
  }
  // One that is gone stays, so that the next one has to be named first.
  function dialogNotReported(tabId, id, clientId = null) {
    const last = reported.get(tabId);
    if (last?.id !== id || last.clientId !== clientId) return;
    last.unheard = true;
    if (!inTab(tabId).some((dialog) => dialog.id === id)) return;
    if (last.before) reported.set(tabId, last.before);
    else reported.delete(tabId);
  }
  // What one client was told is not known to another on the same tab: that one is told first.
  const NOT_TOLD = "not told"; // no dialog has this id
  function dialogToAnswer(tabId, clientId = null) {
    const last = reported.get(tabId);
    if (!last) return shown.get(tabId);
    return last.clientId === clientId ? last.id : NOT_TOLD;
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
    const run = chrome.scripting.executeScript({ target: { tabId, documentIds: [documentId] }, func, args, injectImmediately: true });
    const [frame] = await within(ANSWER_MS, run, []);
    return frame?.result;
  }

  // Firefox says nothing when a frame is removed from its page.
  async function dropGone(tabId) {
    for (const dialog of [...inTab(tabId)]) if (!(await isThere(dialog))) remove(dialog);
  }
  async function isThere({ tabId, frameId, documentId }) {
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => null);
    return frame?.documentId === documentId;
  }

  async function isDialogOpen(tabId) {
    await dropGone(tabId);
    show(tabId);
    return inTab(tabId).length > 0;
  }

  // What the hook says about a dialog, as far as it can be one.
  function checked(dialog) {
    if (!TYPES.includes(dialog?.type)) return null;
    const text = (value) => (typeof value === "string" ? value.slice(0, MAX_TEXT) : "");
    return { type: dialog.type, message: text(dialog.message), defaultPrompt: text(dialog.defaultPrompt) };
  }

  // Returns when the request may end. Tab, frame and document come from the browser.
  async function hold({ url, requestId, tabId, frameId, documentId }) {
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
      const held = { ...dialog, id, requestId, tabId, frameId, documentId, release };
      held.timer = setTimeout(giveUp, HOLD_MS, held, "nobody answered it for 5 minutes");
      add(held);
      if (inTab(tabId)[0] === held) show(tabId);
    });
  }

  const REQUESTS = { urls: ["*://*/__autodom_dialog__*"] };
  chrome.webRequest.onBeforeRequest.addListener(
    async (details) => {
      if (details.tabId >= 0 && details.type === "xmlhttprequest") await Promise.race([hold(details).catch(() => {}), goingAway]);
      return CANCEL;
    },
    REQUESTS,
    ["blocking"],
  );

  // It ended by itself, with its page or frame.
  chrome.webRequest.onErrorOccurred.addListener(({ tabId, requestId }) => {
    const dialog = inTab(tabId).find((held) => isHeld(held) && held.requestId === requestId);
    if (dialog) remove(dialog);
  }, REQUESTS);

  // The add-on is reloaded, updated or turned off: a request not ended by then would
  // go on to the site.
  addEventListener("unload", () => goAway());

  // The browser's own dialog opens in the page.
  function nativeOpened(tabId, { frameId, documentId }, { id, dialog }) {
    const known = inTab(tabId).find((other) => other.id === id);
    if (known) return giveUp(known, "the page did not wait for the answer");
    const shown = checked(dialog);
    if (!shown || !(isOurs(tabId) || watched.has(tabId))) return;
    const why = whyUser(tabId) ?? (isFull(tabId) ? "the page opened too many dialogs at once" : "the page's own security policy keeps AutoDOM from answering");
    const native = { ...shown, id, tabId, frameId, documentId, release: null, onlyUser: why };
    native.timer = setTimeout(showNative, SHOWN_AFTER_MS, native);
    add(native);
  }

  async function showNative(native) {
    // The page may have been left just before its message came.
    if (!(await isThere(native))) remove(native);
    else if (inTab(native.tabId)[0] === native) show(native.tabId);
  }

  async function onHookMessage(message, sender) {
    const tabId = sender.tab?.id; // none: the tab is already closed
    await ready();
    if (tabId == null) return;
    // A tab that a page of ours opened becomes AutoDOM's in a moment.
    if (message.type === "AUTODOM_DIALOG_HOOK") {
      const child = AutoDOMTabGroup.childOf(sender.tab);
      return isOurs(tabId) || watched.has(tabId) || (child !== null && (!child.asIs || mode === "always"));
    }
    if (message.type === "AUTODOM_DIALOG_NATIVE") return void nativeOpened(tabId, sender, message);
    answered.get(message.id)?.(true);
    const closed = inTab(tabId).find((dialog) => dialog.id === message.id);
    if (closed) remove(closed);
  }

  // Only from a script of ours in a web page (background/senders.js, which loads after this file).
  const isFromPage = (sender) => AutoDOMSenders.senderKind(sender, { extensionId: chrome.runtime.id, root: chrome.runtime.getURL("") }) === "page";
  chrome.runtime.onMessage.addListener((message, sender) => {
    if (!AutoDOMSenders.DIALOGS.includes(message?.type) || !isFromPage(sender)) return;
    if (message.type === "AUTODOM_LEAVING") leaving.get(message.id)?.told(message.asks);
    else return onHookMessage(message, sender);
  });

  chrome.webNavigation.onCommitted.addListener(({ tabId, frameId, documentId }) => {
    const gone = inTab(tabId).filter((dialog) => (frameId === 0 || dialog.frameId === frameId) && dialog.documentId !== documentId);
    gone.forEach(remove);
    if (frameId === 0) hasLeft(tabId);
    // With "off" no script is registered, and a dialog in a watched tab must still be told.
    if (watched.has(tabId) && mode === "off") addHook(tabId).catch(() => {});
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    [...inTab(tabId)].forEach(remove);
    takenOver.delete(tabId);
    watched.delete(tabId);
    reported.delete(tabId);
    hasLeft(tabId);
  });

  onDetach.addListener(({ tabId }) => watched.delete(tabId));

  // ─── The hook ───────────────────────────────────────────────

  // Into a tab that loaded without it, or was given back. Returns whether the page's
  // functions ask the hook: false when the page has its own in all three places, or
  // wrappers of an earlier run of the add-on.
  async function addHook(tabId) {
    const inject = (target, more) => chrome.scripting.executeScript({ target: { tabId, ...target }, injectImmediately: true, ...more });
    const first = await inject({ allFrames: true }, { files: [HOOK_FILE] });
    const missing = first.filter((frame) => frame.result === null).map((frame) => frame.frameId);
    if (missing.length) await inject({ frameIds: missing }, { files: [PAGE_FILE], world: "MAIN" });
    if (!missing.includes(0)) return first.find((frame) => frame.frameId === 0)?.result;
    const [top] = await inject({ frameIds: [0] }, { files: [HOOK_FILE] });
    return top?.result;
  }

  function _removeHook() {
    window.__autodomDialogs?.unhook();
  }

  // The tab is the user's again. The session goes too, so that the tab is watched
  // anew when it is adopted again.
  function leaveTab(tabId) {
    if (AutoDOMTabGroup.clientOwning(tabId) != null) return; // another client has it too
    giveToUser(tabId, "the session has ended");
    reported.delete(tabId);
    AutoDOMFirefoxCdp.detach({ tabId }).catch(() => {});
    chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: _removeHook, injectImmediately: true }).catch(() => {});
  }

  // New pages get the hook only while it is of use.
  let registering = Promise.resolve();
  function syncHook() {
    registering = registering.then(async () => {
      const wanted = linked && mode !== "off";
      const there = (await chrome.scripting.getRegisteredContentScripts({ ids: [HOOK_ID] })).length > 0;
      if (wanted === there) return;
      if (!wanted) return chrome.scripting.unregisterContentScripts({ ids: [HOOK_ID, PAGE_ID] });
      const everywhere = { matches: ["<all_urls>"], allFrames: true, matchOriginAsFallback: true, runAt: "document_start", persistAcrossSessions: false };
      await chrome.scripting.registerContentScripts([
        { id: HOOK_ID, js: [HOOK_FILE], ...everywhere },
        { id: PAGE_ID, js: [PAGE_FILE], world: "MAIN", ...everywhere },
      ]);
      // AutoDOM's tabs that loaded while there was no link.
      for (const { owned } of AutoDOMTabGroup.snapshot()) for (const tabId of owned) addHook(tabId).catch(() => {});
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

  // asIs: the tool gives this text and adds nothing.
  const asIs = (text) => Object.assign(new Error(text), { asIs: true });
  const notPossible = (what, why) => asIs(AutoDOMBrowser.notPossible(what, `${why}, and only the user can answer that`).error);

  // For an answer whose dialog, dialogId, is not there. It names the next one, for the reply
  // to report. The texts are those of the worker's _nameNextDialog.
  function noLongerOpen(tabId, dialogId) {
    const [next] = inTab(tabId);
    show(tabId);
    const last = reported.get(tabId);
    const wentAway = last?.id === dialogId && !last.answered && !last.unheard;
    const name = next && `${next.type} "${next.message.slice(0, 500)}"`;
    const how = next?.onlyUser ? `Only the user can answer it (${next.onlyUser})` : "Call handle_dialog again to answer it";
    let then = "No other dialog is open";
    if (next) then = wentAway ? `Another one is open: ${name}` : `A dialog is open that has not been reported yet: ${name}. ${how}`;
    const error = asIs(`${wentAway ? "The dialog that was reported is no longer open. " : ""}Nothing was answered. ${then}.`);
    return next ? Object.assign(error, { dialog: toTell(next) }) : error;
  }

  registerDomain("Page", {
    async enable(tabId) {
      const forHar = globalThis.AutoDOMFirefoxNet?.takeHarStart(tabId);
      await ready();
      watched.add(tabId);
      await dropGone(tabId);
      const hooked = inTab(tabId).length > 0 || (await within(ANSWER_MS, addHook(tabId).catch(() => null), null));
      // Nobody would report the page's dialogs. The caller then watches the page itself.
      if (hooked === false) {
        watched.delete(tabId);
        if (forHar) return;
        throw new Error("the page's own functions are in place of alert, confirm and prompt");
      }
      show(tabId);
    },

    // dialogId: from dialogToAnswer(), taken when the call of `clientId` began.
    async handleJavaScriptDialog(tabId, { accept, promptText, dialogId, clientId }) {
      await dropGone(tabId);
      const dialog = dialogId ? inTab(tabId).find((other) => other.id === dialogId) : inTab(tabId)[0];
      if (!dialog && dialogId) throw noLongerOpen(tabId, dialogId);
      if (!dialog) throw new Error("No dialog is showing");
      if (!isHeld(dialog)) throw notPossible("handle_dialog", dialog.onlyUser);
      // Out of the list first, so a second call cannot answer it too.
      take(dialog);
      const { id } = dialog;
      dialogReported(tabId, id, clientId ?? null); // it stays the one the agent knows: a second answer is not for the next
      const report = reported.get(tabId);
      const answer = { accept: accept === true, ...(promptText !== undefined && { text: String(promptText) }) };
      const goesOn = new Promise((resolve) => answered.set(id, resolve));
      try {
        const given = await inDocument(tabId, dialog.documentId, _answerDialog, [id, answer]).catch(() => false);
        letGo(dialog);
        if (!given) throw new Error("the page went away before it got the answer");
        report.answered = true;
        // Two pages of a site can wait at once, and only the last one can go on.
        if (!(await within(ANSWER_MS, goesOn, false))) {
          throw new Error("the page has the answer but is still waiting, probably for another open dialog of the same site, in this tab or another; answer that one next");
        }
      } finally {
        answered.delete(id);
        letGo(dialog);
        showNext(tabId);
      }
      // For the reply, which names it also when the tab was not watched.
      return { dialog: toTell(dialog) };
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

  globalThis.AutoDOMFirefoxDialogs = { linkChanged, takeoverChanged, isDialogOpen, dialogReported, dialogNotReported, dialogToAnswer, leavePage };
})();
