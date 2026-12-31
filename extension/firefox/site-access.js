/**
 * AutoDOM on Firefox: may the add-on work on websites?
 *
 * The user can take the access away, for every site or for one, and give it back at any
 * time, so it is asked before each call that needs a page. Firefox's own refusal is the
 * same text for "no access" and for a page no add-on may touch; inWords() tells them apart.
 */
(function () {
  "use strict";

  const ALL = "<all_urls>";
  const ASK = 'Open the AutoDOM panel and choose "Allow access to websites".';
  const NO_ACCESS = `AutoDOM has no access to websites in Firefox. ${ASK}`;
  const OTHER_SITE = `AutoDOM has no access to this website in Firefox, only to some others. ${ASK}`;
  const otherFrame = (where) => `AutoDOM has no access to the site of ${where} in Firefox, only to some others. ${ASK}`;
  // tabs.captureTab needs <all_urls> itself, whatever site the tab shows.
  const SOME_SITES =
    `AutoDOM has access to some websites only, and Firefox lets it take a picture of a tab or record one only with access to all of them. ${ASK}`;
  // "Cannot inject" is what the waits look for to stop at once.
  const RESTRICTED =
    "Cannot inject script into this page: it is restricted. Firefox lets no add-on act on its own pages (about:, view-source:) or on Mozilla's add-on and account sites.";
  const OWN_PAGE =
    "Cannot inject script into this page: it is restricted. Firefox shows a page of its own at this address, on which no add-on may act: an error page because the address could not be opened, a blank page, or its PDF viewer.";
  const BLANK = "Cannot inject script into this page: the tab is blank (about:blank), there is no website in it yet. Call navigate first.";
  // No "Cannot inject": the waits go on.
  const COMING = "The website has not answered yet: this tab is still loading its page. Wait for it with wait_for_element or wait_for_text.";
  const CAME = "The page of this tab came only now, so this script was not run in it. Look at the page before you go on.";
  // "… for the tab", or "… for the tab or frames" when frames or documents were named.
  const FIREFOX_REFUSED = /Missing host permission/;

  // The browser's own work, what AutoDOM keeps itself, or steps that are asked about one by one.
  const NEEDS_NO_PAGE = new Set(
    `navigate open_new_tab list_tabs switch_tab close_tab wait_for_new_tab pin_tab unpin_tab get_pinned_tab finish_session
     list_popups switch_to_popup close_popup wait_for_popup handle_dialog list_downloads wait_for_download
     browser_navigate browser_navigate_back browser_tabs browser_close browser_handle_dialog
     har_status har_stop har_entries start_recording stop_recording get_recording get_session_summary
     workflow_list workflow_get workflow_save workflow_delete workflow_export workflow_from_recording workflow_record_stop
     set_viewport browser_resize batch_actions workflow_run workflow_run_many
     tab_recording_status tab_recording_stop approval_rules_get approval_rules_set takeover_set autodom_diagnostics`.split(/\s+/),
  );
  const NEEDS_PICTURE = new Set(["take_screenshot", "browser_take_screenshot", "tab_recording_start"]);
  const needsPage = (tool) => !NEEDS_NO_PAGE.has(tool) && !/^(__|run_|schedule_|shortcut_)/.test(tool);

  // extensions.webextensions.restrictedDomains, which an add-on cannot read.
  // The end-to-end suite compares this list with the one of the Firefox it runs.
  const RESTRICTED_HOSTS = new Set([
    "accounts-static.cdn.mozilla.net", "accounts.firefox.com", "addons.cdn.mozilla.net", "addons.mozilla.org",
    "api.accounts.firefox.com", "content.cdn.mozilla.net", "discovery.addons.mozilla.org", "oauth.accounts.firefox.com",
    "profile.accounts.firefox.com", "support.mozilla.org", "sync.services.mozilla.com",
  ]);

  function isRestricted(address) {
    let url;
    try {
      url = new URL(address);
    } catch (_) {
      return false;
    }
    if (url.protocol === "about:") return url.href !== "about:blank";
    if (["chrome:", "resource:", "moz-extension:", "view-source:"].includes(url.protocol)) return true;
    return RESTRICTED_HOSTS.has(url.hostname);
  }

  const has = (origin) => chrome.permissions.contains({ origins: [origin] }).catch(() => false);
  const siteAccess = () => has(ALL);
  const someAccess = async () => ((await chrome.permissions.getAll().catch(() => null))?.origins?.length ?? 0) > 0;
  const noPicture = async () => ((await someAccess()) ? SOME_SITES : NO_ACCESS);
  const noPage = async () => ((await someAccess()) ? OTHER_SITE : NO_ACCESS);

  /**
   * tabs.captureTab. Use this one only: when an add-on without site access as much as reads
   * chrome.tabs.captureTab, Firefox leaves it undefined until the background page restarts,
   * also when the access is back. Read before, it goes on working without access.
   */
  async function captureTab(tabId, options) {
    if (!(await siteAccess())) throw Object.assign(new Error(await noPicture()), { noAccess: true });
    return chrome.tabs.captureTab(tabId, options);
  }

  async function mayEnter(address) {
    if (await siteAccess()) return true;
    const { protocol, hostname } = URL.parse(address ?? "") ?? {};
    return /^https?:$/.test(protocol ?? "") && has(`${protocol}//${hostname}/*`);
  }

  const noAccess = async (address) => (isRestricted(address) || (await mayEnter(address)) ? null : noPage());

  // What is emulated can be ended without the page: most of it is not in there.
  const onlyEnds = (tool, params) => (tool === "emulate" && params?.reset === true) || (tool === "set_geolocation" && params?.clear === true);

  /** Before a tool runs: why it cannot, or null. On a restricted page the tool says so itself. */
  async function toolRefusal(tool, address, params, status) {
    if (NEEDS_PICTURE.has(tool)) return (await siteAccess()) ? null : noPicture();
    if (!needsPage(tool) || onlyEnds(tool, params)) return null;
    const refusal = await noAccess(address);
    if (!refusal || address !== "about:blank" || !(await someAccess())) return refusal;
    return status === "loading" ? null : BLANK; // see pageComes()
  }

  const isWebsite = (url) => /^https?:/i.test(url ?? "");
  // The end of a host name says whose it is.
  const hostOf = (url) => (URL.parse(url)?.hostname || url).replace(/^.+(?=.{50}$)/, "…");
  const framesOf = async (tabId) => (tabId == null ? null : await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null)) || [];

  // The address that decides about a frame: its own, or that of the frame around it when it
  // has none (about:blank, srcdoc). undefined: not known.
  function deciding(frames, frame) {
    while (frame && /^about:/i.test(frame.url)) frame = frames.find((f) => f.frameId === frame.parentFrameId);
    return frame?.url;
  }

  async function noFrame(address) {
    if (!(await someAccess())) return NO_ACCESS;
    return otherFrame(isWebsite(address) ? `this frame (${hostOf(address)})` : "a frame in this page");
  }

  // webRequest reports only requests to the sites that are allowed.
  const unseenRequests = async (so = "a request to another website may still be running") =>
    (await siteAccess()) ? null : `Firefox reports only requests to websites that AutoDOM has access to, and that is not all of them: ${so}. ${ASK}`;

  // The only host that a pattern of network_rules can match, or none: "https://host/…*". Without
  // a "*" it may be anywhere in an address.
  const hostIn = (pattern) => (pattern.includes("*") ? /^https?:\/\/([^/:*?#]+)(?::\d+)?\//i.exec(pattern)?.[1].toLowerCase() : undefined);

  /**
   * What the rules of network_rules cannot do where the access is partial: { error } when one of
   * `added` is only for a website without access, else { note }; null when nothing is missing. A
   * mock of the page's own calls needs no access: it is answered in the page.
   */
  async function rulesReach(added) {
    if (await siteAccess()) return null;
    for (const rule of added) {
      const host = rule.do !== "mock" && hostIn(rule.urlPattern);
      if (host && !(await has(`*://${host}/*`)) && !(await mayEnter(rule.urlPattern))) {
        return { error: `network_rules: AutoDOM has no access to ${host} in Firefox, so the rule for "${rule.urlPattern}" would do nothing. Nothing was applied. ${ASK}` };
      }
    }
    return { note: `Rules do not reach websites that AutoDOM has no access to, except mocks of the page's own calls. ${ASK}` };
  }

  /** That a frame of the page, none of the `open` ones, may not be entered; null when all may. */
  async function closedFrame(tabId, open = []) {
    if (await siteAccess()) return null;
    const frames = await framesOf(tabId);
    const closed = new Set(); // hosts
    for (const frame of frames) {
      if (!frame.frameId || open.includes(frame.frameId)) continue;
      const address = deciding(frames, frame);
      if (isWebsite(address) && !(await mayEnter(address))) closed.add(hostOf(address));
    }
    if (!closed.size) return null;
    if (!(await someAccess())) return NO_ACCESS;
    return otherFrame(`${closed.size === 1 ? "a frame" : "some frames"} in this page (${[...closed].slice(0, 3).join(", ")}${closed.size > 3 ? ` and ${closed.size - 3} more` : ""})`);
  }

  // Only a rejection of scripting.executeScript is Firefox's refusal. A page can throw the same words,
  // so no text that comes back from one is ever read for it.
  const refusals = new WeakSet(); // the errors made of those rejections
  const watches = new Set(); // { tabId, begun, refused }: of the scripts for a tab since watchScripts()

  function watchScripts(tabId) {
    const watch = { tabId, begun: 0, refused: 0, stop: () => watches.delete(watch) };
    watches.add(watch);
    return watch;
  }

  /** scripting.executeScript, but a refusal says what stands behind it. Such a script did not run. */
  async function executeScript(injection) {
    const { tabId, frameIds, documentIds } = injection.target;
    const mine = [...watches].filter((watch) => watch.tabId === tabId);
    for (const watch of mine) watch.begun++;
    try {
      return await chrome.scripting.executeScript(injection);
    } catch (err) {
      if (/^(no|invalid) (tab|frame|document)/i.test(err?.message)) refusals.add(err); // nor did this one run
      if (!FIREFOX_REFUSED.test(err?.message)) throw err;
      for (const watch of mine) watch.begun--, watch.refused++;
      const refusal = new Error(await inWords(err.message, tabId, { frameId: frameIds?.[0], documentId: documentIds?.[0] }));
      refusals.add(refusal);
      throw refusal;
    }
  }

  const isThere = (tabId) => Promise.race([
    chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: () => 1, injectImmediately: true }).then(() => true, () => false),
    new Promise((resolve) => setTimeout(resolve, 1000, true)), // not refused at least
  ]);

  /**
   * Firefox refuses a script while the page of a new tab is on its way: the tab still has its first
   * blank document. See browser-adapter.js.
   */
  async function pageComes(tabId, { tool, tries = 0, until = 0, signal } = {}) {
    if (!needsPage(tool)) return false;
    let tell = () => {};
    const changed = (id) => id === tabId && tell();
    const committed = (details) => details.frameId === 0 && changed(details.tabId);
    chrome.tabs.onUpdated.addListener(changed);
    chrome.tabs.onRemoved.addListener(changed);
    chrome.webNavigation.onCommitted.addListener(committed);
    const cancelled = () => tell();
    signal?.addEventListener("abort", cancelled);
    try {
      for (let looks = 0; ; looks++) {
        const change = new Promise((resolve) => (tell = resolve));
        const left = Math.max(0, until - Date.now());
        let timer;
        const orLate = (promise) =>
          Promise.race([promise, change, new Promise((resolve) => (timer = setTimeout(resolve, left)))]).finally(() => clearTimeout(timer));
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (!tab || signal?.aborted) return false;
        const mayCome = tab.url === "about:blank" ? await someAccess() : !isRestricted(tab.url) && (await mayEnter(tab.url));
        if (!mayCome) return false;
        // There at the first look: it came just now, or it was not the page that was refused.
        if (await isThere(tabId)) {
          if (looks === 0 && tries > 0) return false;
          // Firefox keeps a script until the page is parsed, and then runs it whatever happened since.
          // So that time is waited here.
          const isParsed = await orLate(chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: () => 1 }).then(() => true, () => false));
          if (signal?.aborted || Date.now() >= until) return false;
          if (isParsed) return true;
          continue; // it was left, or something changed: look again
        }
        if (tab.status !== "loading") return looks > 0; // it never came: another try says what is there
        if (left <= 0) return false;
        await orLate(change);
      }
    } finally {
      chrome.tabs.onUpdated.removeListener(changed);
      chrome.tabs.onRemoved.removeListener(changed);
      chrome.webNavigation.onCommitted.removeListener(committed);
      signal?.removeEventListener("abort", cancelled);
    }
  }

  /** What stands behind Firefox's refusal of a script. */
  async function inWords(message, tabId, { frameId, documentId }) {
    const tab = tabId == null ? null : await chrome.tabs.get(tabId).catch(() => null);
    let address = tab?.url;
    let isTop = true;
    if (/or frames/.test(message)) {
      const frames = await framesOf(tabId);
      const frame = frames.find((f) => (documentId !== undefined ? f.documentId === documentId : f.frameId === frameId));
      if (!frame && !(await siteAccess()) && (await mayEnter(address))) return noFrame();
      if (frame?.frameId) {
        isTop = false;
        address = deciding(frames, frame) ?? frame.url;
        if (!isRestricted(address) && !(await mayEnter(address))) return noFrame(address);
      }
    }
    const isBlank = address === "about:blank" && (await someAccess());
    if (!isBlank && !isRestricted(address) && !(await mayEnter(address))) return noPage();
    if (tab && isTop && !isRestricted(address)) {
      if (tab.status === "loading") return `${COMING} (${message})`;
      if (await isThere(tabId)) return `${CAME} (${message})`;
    }
    if (isBlank) return BLANK;
    return `${isRestricted(address) ? RESTRICTED : OWN_PAGE} (${message})`;
  }

  globalThis.AutoDOMFirefoxAccess = { ASK, siteAccess, someAccess, noAccess, hostOf, captureTab, toolRefusal, executeScript, isRefusal: (err) => refusals.has(err), watchScripts, pageComes, closedFrame, unseenRequests, rulesReach, isRestricted, RESTRICTED_HOSTS };
})();
