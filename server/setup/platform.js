// Per-platform tables for `autodom setup` (setup/cli.js): the command that reveals a folder in
// the file manager, the one that copies text (read from stdin) and the bytes it reads, the one
// that opens chrome://extensions in a given browser, and which browsers are installed. Pure: no
// I/O. What exists on this machine comes in through `exists(path)`, `has(bin)` (an executable on
// PATH) and, for Windows install folders, `env`. Every command is { cmd, args } for
// execFile/spawn without a shell.
import { posix, win32 } from "node:path";

export const EXTENSIONS_PAGE = "chrome://extensions";

// The add-on's page at Mozilla, and what Mozilla's public API says about it.
export const FIREFOX_ADDON_URL = "https://addons.mozilla.org/firefox/addon/autodom/";
export const FIREFOX_ADDON_API = "https://addons.mozilla.org/api/v5/addons/addon/autodom/";
// The first version on that page that can link: 2.1.0, the one before it, knows no helper.
export const FIREFOX_ADDON_MIN = "10.0.1";

// The browsers, in the order setup lists them. addonUrl: installs AutoDOM from this page instead
// of the extensions page (Firefox, which has no such page); addonApi: says which version is on it. macApp: the app name under /Applications
// (and for `open -a`); winPath: the executable under %LOCALAPPDATA%, %ProgramFiles% or
// %ProgramFiles(x86)%; winExe: its name, tried on PATH when it is in none of those; linuxBins:
// the commands that start it, first found wins. label: what the browser calls itself once it is linked
// (the server adds " 2" to a second one); noBrand: it may not say a name of its own at all.
export const BROWSERS = [
  {
    id: "chrome",
    name: "Google Chrome",
    label: /^(Google )?Chrome$/i,
    macApp: "Google Chrome",
    winPath: "Google\\Chrome\\Application\\chrome.exe",
    winExe: "chrome.exe",
    linuxBins: ["google-chrome", "google-chrome-stable"],
  },
  {
    id: "edge",
    name: "Microsoft Edge",
    label: /^(Microsoft )?Edge$/i,
    macApp: "Microsoft Edge",
    winPath: "Microsoft\\Edge\\Application\\msedge.exe",
    winExe: "msedge.exe",
    linuxBins: ["microsoft-edge", "microsoft-edge-stable"],
  },
  {
    id: "brave",
    name: "Brave",
    label: /^Brave/i,
    macApp: "Brave Browser",
    winPath: "BraveSoftware\\Brave-Browser\\Application\\brave.exe",
    winExe: "brave.exe",
    linuxBins: ["brave-browser", "brave"],
  },
  {
    id: "ulaa",
    name: "Ulaa",
    label: /^Ulaa$/i,
    noBrand: true,
    macApp: "Ulaa",
    winPath: "Zoho\\Ulaa\\Application\\ulaa.exe",
    winExe: "ulaa.exe",
    linuxBins: ["ulaa"],
  },
  {
    id: "vivaldi",
    name: "Vivaldi",
    label: /^Vivaldi$/i,
    macApp: "Vivaldi",
    winPath: "Vivaldi\\Application\\vivaldi.exe",
    winExe: "vivaldi.exe",
    linuxBins: ["vivaldi", "vivaldi-stable"],
  },
  {
    id: "chromium",
    name: "Chromium",
    label: /^Chromium$/i,
    macApp: "Chromium",
    winPath: "Chromium\\Application\\chrome.exe",
    linuxBins: ["chromium", "chromium-browser"],
  },
  { id: "arc", name: "Arc", label: /^Arc$/i, noBrand: true, macApp: "Arc" },
  {
    id: "firefox",
    name: "Firefox",
    label: /^Firefox$/i,
    macApp: "Firefox",
    winPath: "Mozilla Firefox\\firefox.exe",
    winExe: "firefox.exe",
    linuxBins: ["firefox"],
    addonUrl: FIREFOX_ADDON_URL,
    addonApi: FIREFOX_ADDON_API,
  },
];

const WINDOWS_ROOTS = ["LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)"];

// Windows environment names are case-insensitive, and a copied env keeps whatever case it had.
function envValue(env, name) {
  const key = Object.keys(env || {}).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

// The browser's executable in its usual Windows install folder, or null.
function windowsInstall(browser, env, exists) {
  if (!browser.winPath || !exists) return null;
  for (const root of WINDOWS_ROOTS) {
    const dir = envValue(env, root);
    if (!dir) continue;
    const file = win32.join(dir, browser.winPath);
    if (exists(file)) return file;
  }
  return null;
}

/** Show `path` in the file manager: selected on macOS and Windows, its parent folder on Linux. */
export function revealCommand(platform, path) {
  if (platform === "darwin") return { cmd: "open", args: ["-R", path] };
  // explorer parses its own command line: the path must be quoted inside the one /select,
  // argument, and the quotes must reach it as written (verbatim: the runner passes
  // windowsVerbatimArguments, so Node does not escape them), or a space splits the path.
  if (platform === "win32") return { cmd: "explorer", args: [`/select,"${path}"`], verbatim: true };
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

/**
 * What to write to the clipboard command's stdin. clip.exe reads piped bytes in the console's
 * code page unless they are UTF-16LE with a byte-order mark, so on Windows a path like
 * C:\Users\José\… is sent that way; the other tools read UTF-8 text.
 */
export function clipboardInput(platform, text) {
  return platform === "win32" ? Buffer.from(`\uFEFF${text}`, "utf16le") : text;
}

/**
 * Open chrome://extensions in `browser`; null when that cannot be done on this platform. On
 * Windows the browser is started by the full path of its usual install folder (`env`, `exists`),
 * else by name when it is on PATH.
 */
export function extensionsPageCommand(platform, browser, has, { env = {}, exists = null } = {}) {
  if (!browser || browser.addonUrl) return null;
  if (platform === "darwin") {
    return browser.macApp ? { cmd: "open", args: ["-a", browser.macApp, EXTENSIONS_PAGE] } : null;
  }
  if (platform === "win32") {
    const exe = windowsInstall(browser, env, exists) || (browser.winExe && has(browser.winExe) ? browser.winExe : null);
    return exe ? { cmd: exe, args: [EXTENSIONS_PAGE] } : null;
  }
  if (platform === "linux") {
    const bin = (browser.linuxBins || []).find((b) => has(b));
    return bin ? { cmd: bin, args: [EXTENSIONS_PAGE] } : null;
  }
  return null;
}

function installed(platform, browser, exists, has, env) {
  if (platform === "darwin") return Boolean(browser.macApp) && exists(`/Applications/${browser.macApp}.app`);
  if (platform === "win32") {
    return Boolean(windowsInstall(browser, env, exists)) || (Boolean(browser.winExe) && has(browser.winExe));
  }
  if (platform === "linux") return (browser.linuxBins || []).some((b) => has(b));
  return false;
}

/** The browsers installed on this machine, in table order. `env` gives the Windows folders. */
export function detectBrowsers({ platform, exists, has, env = {} }) {
  return BROWSERS.filter((b) => installed(platform, b, exists, has, env)).map(({ id, name }) => ({ id, name }));
}
