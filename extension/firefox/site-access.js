/**
 * AutoDOM on Firefox: may the add-on work on websites?
 *
 * The user can take the access away, for every site or for one, and give it back at any
 * time, so it is asked before each call that needs a page. Firefox's own refusal is the
 * same text for "no access" and for a page no add-on may touch; pageRefusal() tells them apart.
 */
(function () {
  "use strict";

  const ALL = "<all_urls>";
  const NO_ACCESS = 'AutoDOM has no access to websites in Firefox. Open the AutoDOM panel and choose "Allow access to websites".';
  const OTHER_SITE = 'AutoDOM has no access to this website in Firefox, only to some others. Open the AutoDOM panel and choose "Allow access to websites".';
  // tabs.captureTab needs <all_urls> itself, whatever site the tab shows.
  const SOME_SITES =
    'AutoDOM has access to some websites only, and Firefox lets it take a picture of a tab or record one only with access to all of them. Open the AutoDOM panel and choose "Allow access to websites".';
  // "Cannot inject" is what the waits look for to stop at once.
  const SAID = "Cannot inject script into this page: it is restricted";
  const RESTRICTED =
    "Cannot inject script into this page: it is restricted. Firefox lets no add-on act on its own pages (about:, view-source:) or on Mozilla's add-on and account sites.";
  const OWN_PAGE =
    "Cannot inject script into this page: it is restricted. Firefox shows a page of its own at this address, on which no add-on may act: an error page because the address could not be opened, a blank page, or its PDF viewer.";
  const FIREFOX_REFUSED = /Missing host permission/;

  // The browser's own work, what AutoDOM keeps itself, or steps that are asked about one by one.
  const NEEDS_NO_PAGE = new Set(
    `navigate open_new_tab list_tabs switch_tab close_tab wait_for_new_tab pin_tab unpin_tab get_pinned_tab finish_session
     list_popups switch_to_popup close_popup wait_for_popup handle_dialog list_downloads wait_for_download
     browser_navigate browser_navigate_back browser_tabs browser_close browser_handle_dialog
     har_status har_stop har_entries start_recording stop_recording get_recording get_session_summary
     workflow_list workflow_get workflow_save workflow_delete workflow_export workflow_from_recording workflow_record_stop
     batch_actions workflow_run workflow_run_many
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

  const addressOf = async (tabId) => (tabId == null ? undefined : (await chrome.tabs.get(tabId).catch(() => null))?.url);

  /** Before a tool runs: why it cannot, or null. On a restricted page the tool says so itself. */
  async function toolRefusal(tool, address) {
    if (NEEDS_PICTURE.has(tool)) return (await siteAccess()) ? null : noPicture();
    if (!needsPage(tool) || isRestricted(address) || (await mayEnter(address))) return null;
    return noPage();
  }

  /** What stands behind Firefox's refusal of a script, or null for any other error. */
  async function pageRefusal(message, tabId) {
    if (!FIREFOX_REFUSED.test(message) || message.includes(SAID)) return null;
    const address = await addressOf(tabId);
    if (!isRestricted(address) && !(await mayEnter(address))) return noPage();
    return `${isRestricted(address) ? RESTRICTED : OWN_PAGE} (${message})`;
  }

  globalThis.AutoDOMFirefoxAccess = { siteAccess, someAccess, captureTab, toolRefusal, pageRefusal, isRestricted, RESTRICTED_HOSTS };
})();
