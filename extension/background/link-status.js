/**
 * AutoDOM — link status
 *
 * Chooses the one status word the popup shows for this browser's link to the
 * local bridge. Pure: the service worker gathers the facts and calls
 * linkStatus(); nothing here touches chrome.* or timers.
 *
 *   AutoDOMLinkStatus.linkStatus({
 *     linked, unlinkedForMs, everLinked, helper, browserState, inUse, problem,
 *   }) -> { word, detail, button }
 *
 * word is one of "Ready", "In use", "Standby", "Set up AutoDOM", "Problem".
 * button is "active" (this browser is the active one), "use" (offer to make
 * it active) or null.
 */
(function () {
  "use strict";

  // A drop shorter than this (bridge restart, worker hiccup) shows nothing.
  const LINK_BLIP_GRACE_MS = 10000;
  // How long a first start may take before it counts as a problem.
  const START_GRACE_MS = 30000;
  const SETUP_HINT = "Run setup.sh (setup.ps1 on Windows) in your AutoDOM folder, then reopen this popup.";

  function linkStatus(facts = {}) {
    const {
      linked = false,
      unlinkedForMs = 0,
      everLinked = false,
      helper = "unknown",
      browserState = null,
      inUse = false,
      problem = null,
    } = facts;

    if (problem) return { word: "Problem", detail: String(problem), button: null };

    if (linked || (everLinked && unlinkedForMs < LINK_BLIP_GRACE_MS)) {
      if (browserState && browserState.state === "standby") {
        return { word: "Standby", detail: `${browserState.activeLabel} is active`, button: "use" };
      }
      if (inUse) return { word: "In use", detail: "", button: "active" };
      return { word: "Ready", detail: "", button: "active" };
    }

    if (helper === "missing") return { word: "Set up AutoDOM", detail: SETUP_HINT, button: null };

    if (unlinkedForMs < START_GRACE_MS) return { word: "Ready", detail: "Starting AutoDOM…", button: null };

    return { word: "Problem", detail: "AutoDOM did not start. Open Bridge check.", button: null };
  }

  const api = { linkStatus, LINK_BLIP_GRACE_MS, START_GRACE_MS, SETUP_HINT };
  if (typeof globalThis !== "undefined") globalThis.AutoDOMLinkStatus = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
