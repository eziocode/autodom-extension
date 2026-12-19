/**
 * AutoDOM — popup notices
 *
 * Decides which notices the popup shows, from the status the service worker
 * sends (GET_STATUS) and what the person has already dismissed, so popup.js
 * only draws the result and makes no notice decisions of its own.
 *
 *   AutoDOMNotices.notices({ status, dismissed, now, platform }) -> Array<Notice>
 *   AutoDOMNotices.installLine(platform) -> string
 *
 * - status: { linked, install: { bridge, extension, launcherUpdate },
 *             serverVersion, extensionVersion, setupCommand }
 * - dismissed: { migrate?: { until } | { forever: true },
 *                elsewhere?: { version } }
 * - platform: "win", "mac" or "linux" (popup.js detectPlatform). On "win" the
 *   install command is two lines, INSTALL_LINES_WINDOWS: Windows PowerShell 5.1
 *   rejects `&&`. Anything else gets the one line, INSTALL_LINE.
 * - Notice: { id, tone, title, detail, command, actions }, most important
 *   first, at most one of each id. Order: migrate, elsewhere, launcher, skew.
 * - A missing or malformed status returns [] and never throws.
 *
 * Versions compare numerically per part, so 8.10.0 is newer than 8.9.0.
 *
 * Loaded by popup.html before popup.js; no dependencies.
 */
(function () {
  const REMIND_LATER_MS = 7 * 24 * 60 * 60 * 1000;
  const INSTALL_LINE = "npm install -g @aswincodes/autodom && autodom setup";
  const INSTALL_LINES_WINDOWS = "npm install -g @aswincodes/autodom\nautodom setup";
  const LAUNCHER_COMMAND = "npm update -g @aswincodes/autodom";
  const OLD_BRIDGES = ["clone", "bundle", "unknown"];

  function isObject(x) {
    return x !== null && typeof x === "object";
  }

  function parts(version) {
    return String(version)
      .split(".")
      .map(function (p) {
        const n = parseInt(p, 10);
        return isNaN(n) ? 0 : n;
      });
  }

  // -1 when a is older than b, 1 when newer, 0 when equal.
  function compareVersions(a, b) {
    const pa = parts(a);
    const pb = parts(b);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
      const x = pa[i] || 0;
      const y = pb[i] || 0;
      if (x < y) return -1;
      if (x > y) return 1;
    }
    return 0;
  }

  function installLine(platform) {
    return platform === "win" ? INSTALL_LINES_WINDOWS : INSTALL_LINE;
  }

  function migrateDismissed(entry, now) {
    if (!isObject(entry)) return false;
    if (entry.forever === true) return true;
    return typeof entry.until === "number" && entry.until > now;
  }

  function notices(input) {
    const args = isObject(input) ? input : {};
    const status = args.status;
    if (!isObject(status) || !isObject(status.install)) return [];
    const install = status.install;
    const dismissed = isObject(args.dismissed) ? args.dismissed : {};
    const now = typeof args.now === "number" ? args.now : Date.now();
    const out = [];

    if (
      status.linked === true &&
      OLD_BRIDGES.indexOf(install.bridge) !== -1 &&
      !migrateDismissed(dismissed.migrate, now)
    ) {
      out.push({
        id: "migrate",
        tone: "info",
        title: "AutoDOM now installs with npm and updates itself.",
        detail:
          "Your browser is using AutoDOM from a downloaded folder. Moving takes a minute and keeps your settings.",
        command: installLine(args.platform),
        actions: ["show-how", "remind-later", "never"],
      });
    }

    if (install.bridge === "owned" && install.extension === "elsewhere") {
      const seen = isObject(dismissed.elsewhere)
        ? dismissed.elsewhere.version
        : undefined;
      if (seen !== status.extensionVersion) {
        out.push({
          id: "elsewhere",
          tone: "info",
          title: "This copy of AutoDOM is updated by hand.",
          detail:
            "It was loaded from a folder other than ~/AutoDOM/extension, so updates do not reach it.",
          command: null,
          actions: ["how-to-switch", "dismiss"],
        });
      }
    }

    if (install.launcherUpdate === true) {
      out.push({
        id: "launcher",
        tone: "warn",
        title: "Update the AutoDOM command.",
        detail:
          "This AutoDOM needs a newer launcher than the one npm installed.",
        command: LAUNCHER_COMMAND,
        actions: [],
      });
    }

    const s = status.serverVersion;
    const e = status.extensionVersion;
    if (
      typeof s === "string" &&
      s &&
      typeof e === "string" &&
      e &&
      compareVersions(s, e) !== 0
    ) {
      const appOlder = compareVersions(s, e) < 0;
      const selfFixing =
        install.bridge === "owned" && install.extension === "owned";
      out.push({
        id: "skew",
        tone: "warn",
        title: appOlder
          ? "The AutoDOM app (v" + s + ") is older than this extension (v" + e + ")."
          : "This extension (v" + e + ") is older than the AutoDOM app (v" + s + ").",
        detail: selfFixing
          ? "It updates itself shortly."
          : "Update both from the same release: " + String(status.setupCommand || ""),
        command: null,
        actions: [],
      });
    }

    return out;
  }

  const api = {
    notices,
    installLine,
    REMIND_LATER_MS,
    INSTALL_LINE,
    INSTALL_LINES_WINDOWS,
  };
  if (typeof globalThis !== "undefined") globalThis.AutoDOMNotices = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
