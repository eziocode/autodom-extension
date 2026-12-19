/**
 * AutoDOM — link status
 *
 * Chooses the one status word the popup shows for this browser's link to the
 * local bridge. Pure: the service worker gathers the facts and calls
 * linkStatus(); nothing here touches chrome.* or timers.
 *
 *   AutoDOMLinkStatus.linkStatus({
 *     linked, unlinkedForMs, everLinked, helper, browserState, inUse, problem,
 *     setupHint,
 *   }) -> { word, detail, button }
 *
 * word is one of "Ready", "In use", "Standby", "Set up AutoDOM", "Problem".
 * button is "active" (this browser is the active one), "use" (offer to make
 * it active) or null. setupHint is the "Set up AutoDOM" detail (the worker
 * picks it from the install kind and platform); SETUP_HINT, the npm line,
 * when not given.
 *
 *   AutoDOMLinkStatus.setupHintFor(platform) -> string
 *
 * The npm line for a platform: SETUP_HINT_WINDOWS on "win" (Windows
 * PowerShell 5.1 rejects `&&`, so it names the two commands), else SETUP_HINT.
 */
(function () {
  "use strict";

  // A drop shorter than this (bridge restart, worker hiccup) shows nothing.
  const LINK_BLIP_GRACE_MS = 10000;
  // How long a first start may take before it counts as a problem.
  const START_GRACE_MS = 30000;
  const SETUP_HINT = "Run: npm install -g @aswincodes/autodom && autodom setup";
  const SETUP_HINT_WINDOWS = "Run npm install -g @aswincodes/autodom, then autodom setup";

  function setupHintFor(platform) {
    return platform === "win" ? SETUP_HINT_WINDOWS : SETUP_HINT;
  }

  function linkStatus(facts = {}) {
    const {
      linked = false,
      unlinkedForMs = 0,
      everLinked = false,
      helper = "unknown",
      browserState = null,
      inUse = false,
      problem = null,
      setupHint = null,
    } = facts;

    if (problem) return { word: "Problem", detail: String(problem), button: null };

    if (linked || (everLinked && unlinkedForMs < LINK_BLIP_GRACE_MS)) {
      if (browserState && browserState.state === "standby") {
        return { word: "Standby", detail: `${browserState.activeLabel} is active`, button: "use" };
      }
      if (inUse) return { word: "In use", detail: "", button: "active" };
      return { word: "Ready", detail: "", button: "active" };
    }

    if (helper === "missing") return { word: "Set up AutoDOM", detail: setupHint || SETUP_HINT, button: null };

    if (unlinkedForMs < START_GRACE_MS) return { word: "Ready", detail: "Starting AutoDOM…", button: null };

    return { word: "Problem", detail: "AutoDOM did not start. Open Bridge check.", button: null };
  }

  const api = {
    linkStatus,
    setupHintFor,
    LINK_BLIP_GRACE_MS,
    START_GRACE_MS,
    SETUP_HINT,
    SETUP_HINT_WINDOWS,
  };
  if (typeof globalThis !== "undefined") globalThis.AutoDOMLinkStatus = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
