// Per-platform tables for `autodom setup` (setup/cli.js): the command that reveals a folder in
// the file manager, the one that copies text (read from stdin), the one that opens
// chrome://extensions in a given browser, and which browsers are installed. Pure: no I/O. What
// exists on this machine comes in through `exists(path)` and `has(bin)` (an executable on PATH).
// Every command is { cmd, args } for execFile/spawn without a shell.
import { posix } from "node:path";

export const EXTENSIONS_PAGE = "chrome://extensions";

// Chromium browsers, in the order setup lists them. macApp: the app name under /Applications
// (and for `open -a`); winExe: the executable, when it is on PATH; linuxBins: the commands that
// start it, first found wins.
export const BROWSERS = [
  {
    id: "chrome",
    name: "Google Chrome",
    macApp: "Google Chrome",
    winExe: "chrome.exe",
    linuxBins: ["google-chrome", "google-chrome-stable"],
  },
  {
    id: "edge",
    name: "Microsoft Edge",
    macApp: "Microsoft Edge",
    winExe: "msedge.exe",
    linuxBins: ["microsoft-edge", "microsoft-edge-stable"],
  },
  { id: "brave", name: "Brave", macApp: "Brave Browser", winExe: "brave.exe", linuxBins: ["brave-browser", "brave"] },
  { id: "ulaa", name: "Ulaa", macApp: "Ulaa", winExe: "ulaa.exe", linuxBins: ["ulaa"] },
  { id: "vivaldi", name: "Vivaldi", macApp: "Vivaldi", winExe: "vivaldi.exe", linuxBins: ["vivaldi", "vivaldi-stable"] },
  { id: "chromium", name: "Chromium", macApp: "Chromium", linuxBins: ["chromium", "chromium-browser"] },
  { id: "arc", name: "Arc", macApp: "Arc" },
];

/** Show `path` in the file manager: selected on macOS and Windows, its parent folder on Linux. */
export function revealCommand(platform, path) {
  if (platform === "darwin") return { cmd: "open", args: ["-R", path] };
  // explorer parses "/select,<path>" as one argument, spaces included.
  if (platform === "win32") return { cmd: "explorer", args: [`/select,${path}`] };
  if (platform === "linux") return { cmd: "xdg-open", args: [posix.dirname(path)] };
  return null;
}

/** A command that puts its stdin on the clipboard, or null when there is none. */
export function clipboardCommand(platform, has) {
  if (platform === "darwin") return { cmd: "pbcopy", args: [] };
  if (platform === "win32") return { cmd: "clip", args: [] };
  if (platform === "linux") {
    if (has("wl-copy")) return { cmd: "wl-copy", args: [] };
    if (has("xclip")) return { cmd: "xclip", args: ["-selection", "clipboard"] };
  }
  return null;
}

/** Open chrome://extensions in `browser`; null when that cannot be done on this platform. */
export function extensionsPageCommand(platform, browser, has) {
  if (!browser) return null;
  if (platform === "darwin") {
    return browser.macApp ? { cmd: "open", args: ["-a", browser.macApp, EXTENSIONS_PAGE] } : null;
  }
  if (platform === "win32") {
    return browser.winExe && has(browser.winExe) ? { cmd: browser.winExe, args: [EXTENSIONS_PAGE] } : null;
  }
  if (platform === "linux") {
    const bin = (browser.linuxBins || []).find((b) => has(b));
    return bin ? { cmd: bin, args: [EXTENSIONS_PAGE] } : null;
  }
  return null;
}

function installed(platform, browser, exists, has) {
  if (platform === "darwin") return Boolean(browser.macApp) && exists(`/Applications/${browser.macApp}.app`);
  if (platform === "win32") return Boolean(browser.winExe) && has(browser.winExe);
  if (platform === "linux") return (browser.linuxBins || []).some((b) => has(b));
  return false;
}

/** The browsers installed on this machine, in table order. */
export function detectBrowsers({ platform, exists, has }) {
  return BROWSERS.filter((b) => installed(platform, b, exists, has)).map(({ id, name }) => ({ id, name }));
}
