/**
 * AutoDOM — popup link view
 *
 * Turns the service worker's `link` and `browsers` (GET_STATUS / STATUS_UPDATE)
 * into what the Status tab shows, so popup.js only writes the result into
 * the DOM and makes no status decisions of its own.
 *
 *   AutoDOMLinkView.linkView({ link, browsers }) ->
 *     { dot, word, detail, button, showBrowsers, rows }
 *
 * - dot: "green" (Ready, In use), "grey" (Standby), "amber" (Set up AutoDOM),
 *   "red" (Problem).
 * - button: null, { label: "Active", disabled: true } or
 *   { label: "Use this browser", disabled: false }.
 * - showBrowsers: true when two or more browsers are linked.
 * - A missing link, or a word this file does not know, is a Problem.
 *
 * Loaded by popup.html before popup.js; no dependencies.
 */
(function () {
  const DOTS = {
    Ready: "green",
    "In use": "green",
    Standby: "grey",
    "Set up AutoDOM": "amber",
    Problem: "red",
  };

  function linkView(status) {
    const link = status && status.link;
    const word = link && typeof link.word === "string" ? link.word : "";
    if (!Object.prototype.hasOwnProperty.call(DOTS, word)) {
      return {
        dot: "red",
        word: "Problem",
        detail: "AutoDOM is not responding. Reload the extension.",
        button: null,
        showBrowsers: false,
        rows: [],
      };
    }
    const browsers = Array.isArray(status.browsers) ? status.browsers : [];
    let button = null;
    if (link.button === "active") button = { label: "Active", disabled: true };
    else if (link.button === "use")
      button = { label: "Use this browser", disabled: false };
    return {
      dot: DOTS[word],
      word,
      detail: typeof link.detail === "string" ? link.detail : "",
      button,
      showBrowsers: browsers.length >= 2,
      rows: browsers.map((b) => ({ label: b.label, state: b.state })),
    };
  }

  const api = { linkView };
  if (typeof globalThis !== "undefined") globalThis.AutoDOMLinkView = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
