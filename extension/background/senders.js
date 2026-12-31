/**
 * AutoDOM: which part of the extension may send which message to the worker.
 *
 *   panel      the side panel, and the settings page inside it. The only senders that
 *              may change settings, call tools or answer a prompt. An extension page
 *              opened in a tab, or framed by a site, is not one: an agent can click there.
 *   offscreen  offscreen.html
 *   page       a script of ours in a web page. The page shares that process, so what
 *              it may ask for is what a page could cause anyway.
 *
 * A type that is not listed is refused. In Firefox, firefox/dialogs.js listens by itself to
 * what a page's dialogs send (DIALOGS), and takes it from a page only. blocked-popups.js does
 * the same with what a page tried to open (OPENS), and that the user did something there (INPUT);
 * firefox/page-hooks.js and fetch-domain.js with what the scripts in captured and mocked tabs
 * send (HOOKS).
 * Exposed as globalThis.AutoDOMSenders.
 */
(function () {
  const TYPES = {
    offscreen: ["SW_KEEPALIVE"],
    page: [
      "AUTODOM_TAKEOVER", "AUTODOM_TAKEOVER_QUERY", // the pill on the session border, for its own tab
      "AUTODOM_WF_STEP", "USER_ACTION", // recorders the worker started in that tab
      "AUTODOM_WF_ACT", // a workflow step asks whether its run still goes on; the token names the step
      "STOP_AGENT_RUN", // Stop on the run indicator
      "AUTODOM_USER_INPUT", // the user acts in a tab AutoDOM created (tab-guard.js)
    ],
    panel: [
      // chat
      "CHAT_AI_MESSAGE", "CHAT_TOOL_CALL", "ABORT_AI_CHAT", "STOP_AGENT_RUN", "GET_ACTIVE_RUN", "PANEL_LOADED_RESET_RUN",
      "PLAN_APPROVAL_RESPONSE", "ACTION_GATE_DECISION", "APPROVALS_LIST", "APPROVAL_DECIDE", "CONFIRM_SUBMIT_ACTION",
      "CANCEL_SUBMIT_ACTION", "DOWNLOAD_LAST_RECORDING", "ACTIVITY_LOG_APPEND", "TOGGLE_CHAT_PANEL", "OPEN_POPUP",
      // settings
      "ACTION_GATE_GET_STATE", "ACTION_GATE_UPDATE_SETTINGS", "ACTION_GATE_REVOKE_ORIGIN", "ACTION_GATE_CLEAR_PERMISSIONS",
      "ACTION_GATE_CLEAR_AUDIT", "GET_GUARDRAILS_STATUS", "UPDATE_GUARDRAILS", "GET_STICKY_TABS", "SET_STICKY_TABS",
      "SET_AI_PROVIDER", "TEST_AI_PROVIDER", "LIST_PROVIDER_MODELS", "SCAN_CLIS", "LIST_CLI_MODELS", "TEST_CLI",
      "CHECK_CLI_BINARY", "INSTALL_CLI_PACKAGE",
      // link and status
      "GET_STATUS", "SITE_ACCESS", "GET_INSTALL_INFO", "START_MCP", "STOP_MCP", "SET_AUTO_CONNECT", "USE_THIS_BROWSER", "CONNECTIVITY_CHECK",
      "GET_TOOL_LOGS", "CLEAR_TOOL_LOGS", "AUTODOM_BRIDGE_CHECK", "AUTODOM_BRIDGE_FIX",
      // storage and updates
      "AUTODOM_STORAGE_USAGE", "AUTODOM_CLEAR_STORAGE", "AUTODOM_CLEAR_EXTENSION_CACHE", "AUTODOM_SET_OFFSCREEN_KEEPALIVE",
      "AUTODOM_SELF_UPDATE", "AUTODOM_UPDATE_AVAILABLE", "AUTODOM_CHECK_FOR_UPDATE", "AUTODOM_SET_AUTO_UPDATE",
      "AUTODOM_SET_PERIODIC_UPDATE_CHECKS", "AUTODOM_APPLY_UPDATE", "AUTODOM_GET_UPDATE_DIAGNOSTICS",
    ],
  };
  const DIALOGS = ["AUTODOM_DIALOG_HOOK", "AUTODOM_DIALOG_NATIVE", "AUTODOM_DIALOG_CLOSED", "AUTODOM_LEAVING"];
  const OPENS = "AUTODOM_BLOCKED_OPENS";
  const INPUT = "AUTODOM_PAGE_INPUT";
  const HOOKS = { log: "AUTODOM_PAGE_LOG", mock: "AUTODOM_MOCK_ASK" };
  const PANEL_PAGES = ["sidepanel/index.html", "popup/popup.html"];
  const allowed = new Map(Object.entries(TYPES).map(([kind, types]) => [kind, new Set(types)]));
  const known = new Set(Object.values(TYPES).flat());

  /** root: chrome.runtime.getURL(""), "chrome-extension://<id>/". */
  function senderKind(sender, { extensionId, root }) {
    if (!sender || !extensionId || sender.id !== extensionId) return null;
    if (sender.tab) return String(sender.url || "").startsWith(root) ? null : "page";
    const path = String(sender.url || "").split(/[?#]/)[0];
    if (PANEL_PAGES.some((page) => path === root + page)) return "panel";
    return path === `${root}offscreen.html` ? "offscreen" : null;
  }

  const isKnown = (type) => known.has(type);
  const mayHandle = (type, kind) => allowed.get(kind)?.has(type) === true;

  globalThis.AutoDOMSenders = { TYPES, DIALOGS, OPENS, INPUT, HOOKS, senderKind, isKnown, mayHandle };
})();
