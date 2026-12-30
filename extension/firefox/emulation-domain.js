/**
 * AutoDOM — emulation in Firefox (cdp-shim.js)
 *
 * User agent, location and network conditions of one tab, and the size of its page.
 *
 *   header, offline, latency, speed   webRequest listeners for that tab only
 *   what a page asks its window       emulation-page.js, put into each document while
 *                                     its content is held back, so before its scripts
 *   size                              the tab moves to a popup window of its own, and back
 *
 * All of it lasts until it is reset, the tab closes or an adopted tab is given back;
 * a detach does not end it.
 *
 *   AutoDOMFirefoxEmulation = { isViewportWindow, leavePage }   (see background/browser-adapter.js)
 */
(function () {
  "use strict";

  const { registerDomain, refusal } = AutoDOMFirefoxCdp;
  const PAGE_FILE = "firefox/emulation-page.js";
  const STORAGE_KEY = "__autodom_firefox_emulation";
  const HOLD_MS = 1000; // for a document that never begins: a download, an empty answer
  const PAGE_MS = 2000; // for any call into a page: it may be busy, or wait in a dialog
  const LOST_MS = 500; // for the request of a navigation that nobody waits for
  const RESIZE_MS = 400;
  const RESIZE_TRIES = 5;
  const REDIRECTS = [301, 302, 303, 307, 308];
  const DIALOG_CALL = "/__autodom_dialog__?"; // dialogs.js: not a request of the page

  // tabId -> { userAgent, geolocation, network: { offline, latency, download: bytes/s }, viewport }.
  // Kept, empty, after a reset: "back" can bring up a document that still has the old values.
  const tabs = new Map();
  const listening = new Map(); // tabId -> function that removes its listeners
  const leaving = new Map(); // tabId -> functions to call when a page does not load because it is offline
  const coming = new Map(); // "tabId/frameId" -> { begun, ready }, functions for its next document

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // A script in a page. After PAGE_MS an error with `late`: it may still run later.
  function runInPage(target, more) {
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error("the page does not respond"), { late: true })), PAGE_MS);
    });
    return Promise.race([chrome.scripting.executeScript({ target, injectImmediately: true, ...more }), late]).finally(() => clearTimeout(timer));
  }

  // Kept while Firefox suspends this page: a tab must find the way back to its window.
  const save = () => chrome.storage.session.set({ [STORAGE_KEY]: [...tabs] }).catch(() => {});

  // First used after all background files have loaded.
  let readyPromise = null;
  const ready = () => (readyPromise ??= start());
  async function start() {
    AutoDOMTabGroup.onTabReleased(giveBack);
    const saved = (await chrome.storage.session.get(STORAGE_KEY).catch(() => null))?.[STORAGE_KEY] ?? [];
    for (const [tabId, state] of saved) {
      if (!(await chrome.tabs.get(tabId).catch(() => null))) continue;
      tabs.set(tabId, state);
      listen(tabId);
    }
  }
  addEventListener("load", ready);

  // ─── In the page ────────────────────────────────────────────

  function pageValues(tabId) {
    const { userAgent, geolocation, network } = tabs.get(tabId) ?? {};
    const values = { ...(userAgent && { userAgent }), ...(geolocation && { geolocation }), ...(network?.offline && { offline: true }) };
    return Object.keys(values).length ? values : null;
  }

  // Runs in the add-on's own world, which keeps the function emulation-page.js leaves.
  // false: that file has not run in this document.
  function _emulateInPage(json) {
    const page = window.wrappedJSObject;
    const link = "__autodomEmulationLink";
    if (page[link]) {
      window.__autodomEmulate = page[link];
      delete page[link];
    }
    window.__autodomEmulate?.(json);
    return Boolean(window.__autodomEmulate);
  }

  // Tells the documents of `target` what holds now. Returns the frames reached.
  async function tellPage(target, values) {
    const json = JSON.stringify({ ...values, own: navigator.userAgent });
    const told = await runInPage(target, { func: _emulateInPage, args: [json] });
    const without = told.filter((frame) => frame.result === false).map((frame) => frame.documentId);
    if (!values || !without.length) return told;
    target = { tabId: target.tabId, documentIds: without };
    await runInPage(target, { files: [PAGE_FILE], world: "MAIN" });
    return runInPage(target, { func: _emulateInPage, args: [json] });
  }

  chrome.webNavigation.onCommitted.addListener(async ({ tabId, frameId, documentId }) => {
    if (!tabs.has(tabId)) return;
    const document = coming.get(`${tabId}/${frameId}`);
    document?.begun();
    await tellPage({ tabId, documentIds: [documentId] }, pageValues(tabId)).catch(() => {}); // already gone, or a page no add-on reaches
    document?.ready();
  });

  // The document that an answer brings. held: until it has its values. The wait for one that
  // may never begin starts with its content, so what delays the answer does not count.
  function nextDocument({ tabId, frameId }) {
    const key = `${tabId}/${frameId}`;
    const next = {};
    next.held = new Promise((resolve) => {
      let timer;
      next.begun = () => clearTimeout(timer);
      next.ready = () => {
        clearTimeout(timer);
        if (coming.get(key) === next) coming.delete(key);
        resolve();
      };
      next.contentComes = () => (timer = setTimeout(next.ready, HOLD_MS));
    });
    coming.set(key, next);
    return next;
  }

  // ─── The tab's requests ─────────────────────────────────────

  const contentType = (headers) => headers?.find(({ name }) => name.toLowerCase() === "content-type")?.value ?? "";
  // Only these can run a script.
  const bringsScripts = ({ type, responseHeaders }) => ["main_frame", "sub_frame"].includes(type) && /^$|html|xml/i.test(contentType(responseHeaders));

  function listen(tabId) {
    const state = tabs.get(tabId);
    const wanted = Boolean(state && (state.userAgent || state.network || state.geolocation));
    if (wanted === listening.has(tabId)) return;
    if (!wanted) {
      listening.get(tabId)();
      listening.delete(tabId);
      return;
    }

    const sentAt = new Map(); // requestId -> time
    let free = 0; // when the line has passed on all it was given
    const now = () => tabs.get(tabId) ?? {};

    function onBeforeRequest({ url, type }) {
      if (!now().network?.offline || url.includes(DIALOG_CALL)) return;
      if (type === "main_frame") leaving.get(tabId)?.forEach((lost) => lost());
      return { cancel: true };
    }
    function onBeforeSendHeaders({ requestId, requestHeaders }) {
      const { userAgent, network } = now();
      if (network?.latency) sentAt.set(requestId, performance.now());
      if (!userAgent) return;
      return { requestHeaders: [...requestHeaders.filter(({ name }) => name.toLowerCase() !== "user-agent"), { name: "User-Agent", value: userAgent }] };
    }
    async function onHeadersReceived(answer) {
      const { requestId, statusCode } = answer;
      const { latency, download } = now().network ?? {};
      if (!REDIRECTS.includes(statusCode)) {
        const holds = pageValues(tabId) && bringsScripts(answer);
        if (holds || download) passOn(requestId, holds ? nextDocument(answer) : null);
      }
      const left = latency && sentAt.has(requestId) ? sentAt.get(requestId) + latency - performance.now() : 0;
      sentAt.delete(requestId);
      if (left > 0) await sleep(left);
    }
    const onErrorOccurred = ({ requestId }) => sentAt.delete(requestId);

    // Hands the content on when the document is ready, and no faster than the tab's line.
    function passOn(requestId, document) {
      const filter = chrome.webRequest.filterResponseData(requestId);
      let turn = document?.held ?? Promise.resolve();
      if (document) {
        filter.onstart = document.contentComes;
        filter.onerror = document.ready;
      }
      const next = (work) => (turn = turn.then(work).catch(() => {})); // the request was given up
      filter.ondata = ({ data }) =>
        next(async () => {
          for (let at = 0; at < data.byteLength; ) {
            const { download } = now().network ?? {};
            const size = download ? Math.max(512, Math.round(download / 10)) : data.byteLength;
            const part = data.slice(at, at + size);
            if (download) {
              free = Math.max(free, performance.now()) + (part.byteLength / download) * 1000;
              await sleep(free - performance.now());
            }
            filter.write(part);
            at += size;
          }
        });
      filter.onstop = () => next(() => filter.close());
    }

    const filter = { urls: ["<all_urls>"], tabId };
    const { webRequest } = chrome;
    webRequest.onBeforeRequest.addListener(onBeforeRequest, filter, ["blocking"]);
    webRequest.onBeforeSendHeaders.addListener(onBeforeSendHeaders, filter, ["blocking", "requestHeaders"]);
    webRequest.onHeadersReceived.addListener(onHeadersReceived, filter, ["blocking", "responseHeaders"]);
    webRequest.onErrorOccurred.addListener(onErrorOccurred, filter);
    listening.set(tabId, () => {
      webRequest.onBeforeRequest.removeListener(onBeforeRequest);
      webRequest.onBeforeSendHeaders.removeListener(onBeforeSendHeaders);
      webRequest.onHeadersReceived.removeListener(onHeadersReceived);
      webRequest.onErrorOccurred.removeListener(onErrorOccurred);
    });
  }

  // Chrome shows an error page when the tab is offline. Firefox stays on the page before,
  // which must not be taken for the new one.
  async function leavePage(what, tabId, leave) {
    if (["close_tab", "finish_session"].includes(what) || !tabs.get(tabId)?.network?.offline) return leave();
    let isLost = false;
    let lost;
    const losing = new Promise((resolve) => (lost = () => resolve((isLost = true))));
    const mine = leaving.get(tabId) ?? new Set();
    leaving.set(tabId, mine.add(lost));
    try {
      const reply = await leave();
      if (reply?.error) return reply;
      if (!isLost) await Promise.race([losing, sleep(LOST_MS)]);
      return isLost ? { error: `${what}: the tab is offline (emulate network), so the page did not load. The one before is still shown.` } : reply;
    } finally {
      mine.delete(lost);
      if (!mine.size) leaving.delete(tabId);
    }
  }

  // Sets one value of the tab, for its requests and for the page it shows now.
  async function change(tabId, name, value) {
    await ready();
    const before = tabs.get(tabId);
    if (!before && value == null) return;
    const inPage = JSON.stringify(pageValues(tabId));
    const state = { ...before };
    if (value == null) delete state[name];
    else state[name] = value;
    tabs.set(tabId, state);
    listen(tabId);
    if (JSON.stringify(pageValues(tabId)) !== inPage) {
      try {
        await tellPage({ tabId, allFrames: true }, pageValues(tabId));
      } catch (err) {
        const tab = await chrome.tabs.get(tabId);
        // A page that is just coming gets the values when it begins; a blank one has no scripts.
        if (value != null && tab.status !== "loading" && tab.url !== "about:blank") {
          tabs.set(tabId, before ?? {});
          listen(tabId);
          throw new Error(`the page cannot be reached: ${err.message}`);
        }
      }
    }
    save();
  }

  function onlyOptions(method, params, known) {
    const unknown = Object.keys(params).find((name) => !known.includes(name));
    if (unknown) throw refusal(`${method} ${unknown}`, `${method}.${unknown}`);
  }

  // ─── The size of the page ───────────────────────────────────
  // state.viewport = { windowId, width, height, home } once AutoDOM has set the size.
  // home: where the tab was, { windowId, index, pinned, groupId, group, blankId, inFront }.
  // null: the tab had this popup window before; `was` is then the window's own size.

  // One at a time: each looks which window has the focus and gives it back.
  let turn = Promise.resolve();
  const inTurn = (work) => {
    const mine = turn.then(work);
    turn = mine.catch(() => {});
    return mine;
  };

  const lastFocused = () => chrome.windows.getLastFocused().catch(() => null);
  async function focusAgain(win) {
    if (win && win.state !== "minimized") await chrome.windows.update(win.id, { focused: true }).catch(() => {});
  }

  const isViewportWindow = (windowId) => [...tabs.values()].some(({ viewport }) => viewport?.windowId === windowId);

  // Runs in the page. { width, height, settled }, at once when that is the size wanted, else
  // after `ms`, or with `any` as soon as it has settled. Not settled: the window (`outer`)
  // has another size already, and the page follows in a moment. Its own outerWidth does too.
  function _innerSize(width, height, ms, any, outer) {
    const isWanted = () => innerWidth === width && innerHeight === height;
    const borders = () => [outer.width - innerWidth * outer.zoom, outer.height - innerHeight * outer.zoom];
    const isSettled = () => borders().every((px) => px > -2 && px <= 200);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        removeEventListener("resize", look);
        resolve({ width: innerWidth, height: innerHeight, settled: isSettled() });
      };
      const look = () => (isWanted() || (any && isSettled())) && done();
      const timer = setTimeout(done, ms);
      addEventListener("resize", look);
      look();
    });
  }
  async function innerSize(tabId, width, height, outer, any = false) {
    try {
      const [frame] = await chrome.scripting.executeScript({ target: { tabId }, func: _innerSize, args: [width, height, RESIZE_MS, any, outer], injectImmediately: true });
      if (frame?.result) return frame.result;
    } catch (_) {} // a page no add-on reaches
    await sleep(RESIZE_MS);
    const tab = await chrome.tabs.get(tabId);
    return { width: tab.width, height: tab.height, settled: true };
  }

  // The window's borders differ per system, so what is missing is added until it fits.
  async function fit(tabId, windowId, width, height, tries = RESIZE_TRIES) {
    const isIt = () => inner.width === width && inner.height === height;
    const zoom = await chrome.tabs.getZoom(tabId);
    const outer = async () => {
      const win = await chrome.windows.get(windowId);
      return { width: win.width, height: win.height, zoom };
    };
    let inner = await innerSize(tabId, width, height, await outer(), true);
    for (let i = 0; i < tries && !isIt(); i++) {
      if (inner.settled) {
        const now = await outer();
        await chrome.windows.update(windowId, {
          width: now.width + Math.round((width - inner.width) * zoom),
          height: now.height + Math.round((height - inner.height) * zoom),
        });
      }
      inner = await innerSize(tabId, width, height, await outer());
    }
    if (isIt()) return;
    throw new Error(`Firefox made the page ${inner.width}×${inner.height} instead of ${width}×${height}. The window may be too large for this screen, or too small for Firefox`);
  }

  // Into a popup window of its own. Returns the new state.viewport.
  async function moveOut(tab, width, height) {
    const windowId = tab.windowId;
    const win = await chrome.windows.get(windowId);
    if (win.type === "popup") {
      if (!AutoDOMTabGroup.isOwnedByAnyClient(tab.id)) throw new Error("the tab is a popup window of the user's, and AutoDOM does not resize the user's windows");
      return { windowId, home: null, was: { width: win.width, height: win.height } };
    }
    const home = { windowId, index: tab.index, pinned: tab.pinned, groupId: tab.groupId ?? -1 };
    if (home.groupId !== -1) {
      const group = await chrome.tabGroups.get(home.groupId).catch(() => null);
      if (group) home.group = { title: group.title, color: group.color, collapsed: group.collapsed };
    }
    const focused = await lastFocused();
    // Without its only tab the user's window would close.
    if ((await chrome.tabs.query({ windowId })).length === 1) {
      home.blankId = (await chrome.tabs.create({ windowId, url: "about:blank", active: false })).id;
    }
    const popup = await chrome.windows.create({ tabId: tab.id, type: "popup", width, height, focused: false });
    // Without tab isolation AutoDOM works on the tab the user looks at, and that is still this one.
    const userLooksAtIt = tab.active && focused?.id === windowId && AutoDOMTabGroup.clientOwning(tab.id) == null;
    await focusAgain(userLooksAtIt ? popup : focused);
    return { windowId: popup.id, home: { ...home, inFront: userLooksAtIt } };
  }

  // Back to its window and group, not in front of what the user looks at there.
  async function moveBack(tabId, { windowId, home, was }) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab || tab.windowId !== windowId) return; // closed, or the user has moved it
    if (!home) return void (await chrome.windows.update(windowId, was));

    const alive = (id) => (id == null || id === -1 ? null : chrome.tabGroups.get(id).catch(() => null));
    const client = AutoDOMTabGroup.clientOwning(tabId);
    const group = await alive(client ? AutoDOMTabGroup.list(client).groupId : home.groupId);
    const windows = await chrome.windows.getAll({ windowTypes: ["normal"] });
    const place = [group?.windowId, home.windowId, (await lastFocused())?.id, windows[0]?.id].find((id) => windows.some((win) => win.id === id));
    if (place == null) {
      const focused = await lastFocused();
      await chrome.windows.create({ tabId, type: "normal", focused: false });
      await focusAgain(focused);
    } else {
      // A page keeps its size in a tab that is not shown, so it gets the size of its place now.
      const [shown] = await chrome.tabs.query({ windowId: place, active: true });
      if (shown) await fit(tabId, windowId, shown.width, shown.height, 1).catch(() => {});
      // First the move: grouped from another window, a tab comes to the front.
      const move = () => chrome.tabs.move(tabId, { windowId: place, index: place === home.windowId ? home.index : -1 });
      await move();
      if (home.pinned) await chrome.tabs.update(tabId, { pinned: true });
      else if (client) await AutoDOMTabGroup.regroupTab(client, tabId);
      else if (group) await chrome.tabs.group({ groupId: group.id, tabIds: [tabId] });
      else if (home.group) await chrome.tabGroups.update(await chrome.tabs.group({ tabIds: [tabId] }), home.group);
      if (home.pinned || !client) await move(); // pinning and grouping change its place
      if (home.inFront) await chrome.tabs.update(tabId, { active: true });
    }
    await removeBlank(home);
  }

  // The tab that kept the user's window open, unless the user has used it since.
  async function removeBlank({ blankId, windowId }) {
    const blank = blankId != null && (await chrome.tabs.get(blankId).catch(() => null));
    if (!blank || blank.url !== "about:blank" || blank.windowId !== windowId) return;
    if ((await chrome.tabs.query({ windowId })).length > 1) await chrome.tabs.remove(blankId).catch(() => {});
  }

  const setViewport = (tabId, width, height) =>
    inTurn(async () => {
      const tab = await chrome.tabs.get(tabId);
      const before = tabs.get(tabId)?.viewport;
      const isThere = before?.windowId === tab.windowId;
      const viewport = isThere ? { ...before } : await moveOut(tab, width, height);
      const keep = (value) => {
        const { viewport: _, ...state } = tabs.get(tabId) ?? {};
        tabs.set(tabId, value ? { ...state, viewport: value } : state);
        return save();
      };
      await keep(viewport); // also before the size is right, so that the tab finds its way back
      try {
        await fit(tabId, viewport.windowId, width, height);
      } catch (err) {
        if (isThere) await fit(tabId, viewport.windowId, before.width, before.height).catch(() => {});
        else {
          await moveBack(tabId, viewport);
          await keep(null);
        }
        throw err;
      }
      await keep({ ...viewport, width, height });
    });

  const clearViewport = (tabId) =>
    inTurn(async () => {
      const { viewport, ...state } = tabs.get(tabId) ?? {};
      if (!viewport) return;
      await moveBack(tabId, viewport);
      if (tabs.has(tabId)) tabs.set(tabId, state);
      await save();
    });

  // ─── The end ────────────────────────────────────────────────

  function forget(tabId) {
    if (!tabs.delete(tabId)) return;
    listen(tabId);
    save();
  }
  chrome.tabs.onRemoved.addListener((tabId) => {
    const { viewport } = tabs.get(tabId) ?? {};
    forget(tabId);
    if (viewport?.home) removeBlank(viewport.home).catch(() => {});
  });

  // A tab the user opened is theirs again. tab-isolation.js waits for this, then puts it
  // where it was before AutoDOM took it.
  async function giveBack(tabId) {
    if (!tabs.has(tabId) || AutoDOMTabGroup.clientOwning(tabId) != null) return;
    await clearViewport(tabId);
    for (const name of ["userAgent", "geolocation", "network"]) await change(tabId, name, null);
    forget(tabId);
  }

  // ─── The protocol ───────────────────────────────────────────

  registerDomain("Emulation", {
    async setUserAgentOverride(tabId, params) {
      onlyOptions("Emulation.setUserAgentOverride", params, ["userAgent"]);
      await change(tabId, "userAgent", params.userAgent || null);
    },
    async setGeolocationOverride(tabId, params) {
      onlyOptions("Emulation.setGeolocationOverride", params, ["latitude", "longitude", "accuracy"]);
      const { latitude, longitude, accuracy = 1 } = params;
      await change(tabId, "geolocation", { latitude, longitude, accuracy });
    },
    clearGeolocationOverride: (tabId) => change(tabId, "geolocation", null),

    async setDeviceMetricsOverride(tabId, params) {
      const method = "Emulation.setDeviceMetricsOverride";
      onlyOptions(method, params, ["width", "height", "deviceScaleFactor", "mobile"]);
      // 0 and 1 are what the tools send when nobody asked for another one.
      if (![undefined, 0, 1].includes(params.deviceScaleFactor)) throw refusal(`${method} deviceScaleFactor`, `${method}.deviceScaleFactor`);
      if (params.mobile) throw refusal(`${method} mobile`, `${method}.mobile`);
      await ready();
      await setViewport(tabId, params.width, params.height);
    },
    async clearDeviceMetricsOverride(tabId) {
      await ready();
      await clearViewport(tabId);
    },
  });

  registerDomain("Network", {
    async emulateNetworkConditions(tabId, params) {
      const method = "Network.emulateNetworkConditions";
      onlyOptions(method, params, ["offline", "latency", "downloadThroughput", "uploadThroughput"]);
      const { offline = false, latency = 0, downloadThroughput = -1, uploadThroughput = -1 } = params;
      if (uploadThroughput > 0) throw refusal(`${method} uploadThroughput`, `${method}.uploadThroughput`);
      const download = downloadThroughput > 0 ? downloadThroughput : 0;
      await change(tabId, "network", offline || latency > 0 || download ? { offline, latency, download } : null);
    },
  });

  globalThis.AutoDOMFirefoxEmulation = { isViewportWindow, leavePage };
})();
