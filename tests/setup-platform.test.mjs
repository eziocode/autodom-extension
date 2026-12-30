// The tables behind `autodom setup` (server/setup/platform.js): which command reveals a folder,
// copies text, or opens chrome://extensions on each platform, and which browsers are installed.
// Pure functions; nothing here runs a command or reads the disk.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  BROWSERS,
  clipboardCommand,
  detectBrowsers,
  extensionsPageCommand,
  revealCommand,
} from "../server/setup/platform.js";
import * as setupPlatform from "../server/setup/platform.js";

const browser = (id) => BROWSERS.find((b) => b.id === id);

test("reveal", () => {
  assert.deepEqual(revealCommand("darwin", "/h/Auto DOM/extension"), {
    cmd: "open",
    args: ["-R", "/h/Auto DOM/extension"],
  });
  // explorer splits its command line itself: the path is quoted inside the one argument and Node
  // must pass it verbatim (no escaping of those quotes), so a space in the path survives.
  assert.deepEqual(revealCommand("win32", "C:\\Users\\José Silva\\AutoDOM\\extension"), {
    cmd: "explorer",
    args: ['/select,"C:\\Users\\José Silva\\AutoDOM\\extension"'],
    verbatim: true,
  });
  assert.deepEqual(revealCommand("linux", "/h/AutoDOM/extension"), { cmd: "xdg-open", args: ["/h/AutoDOM"] });
  assert.equal(revealCommand("aix", "/h/AutoDOM/extension"), null);
});

test("clipboard", () => {
  const none = () => false;
  assert.deepEqual(clipboardCommand("darwin", none), { cmd: "pbcopy", args: [] });
  assert.deepEqual(clipboardCommand("win32", none), { cmd: "clip", args: [] });
  assert.deepEqual(clipboardCommand("linux", (b) => b === "wl-copy" || b === "xclip"), { cmd: "wl-copy", args: [] });
  assert.deepEqual(clipboardCommand("linux", (b) => b === "xclip"), {
    cmd: "xclip",
    args: ["-selection", "clipboard"],
  });
  assert.equal(clipboardCommand("linux", none), null);
});

test("extensions page", () => {
  const all = () => true;
  assert.deepEqual(extensionsPageCommand("darwin", browser("chrome"), all), {
    cmd: "open",
    args: ["-a", "Google Chrome", "chrome://extensions"],
  });
  // Arc has a macOS app only.
  assert.equal(extensionsPageCommand("linux", browser("arc"), all), null);
  assert.equal(extensionsPageCommand("win32", browser("arc"), all), null);
  assert.equal(extensionsPageCommand("aix", browser("chrome"), all), null);
  // On Linux the browser's own binary opens the page, when it is on PATH.
  assert.deepEqual(extensionsPageCommand("linux", browser("chromium"), (b) => b === "chromium-browser"), {
    cmd: "chromium-browser",
    args: ["chrome://extensions"],
  });
  assert.equal(extensionsPageCommand("linux", browser("chromium"), () => false), null);
});

test("detectBrowsers returns only what exists, in table order", () => {
  assert.deepEqual(
    BROWSERS.map((b) => b.id),
    ["chrome", "edge", "brave", "ulaa", "vivaldi", "chromium", "arc", "firefox"],
  );
  const apps = new Set(["/Applications/Ulaa.app", "/Applications/Google Chrome.app"]);
  assert.deepEqual(detectBrowsers({ platform: "darwin", exists: (p) => apps.has(p), has: () => false }), [
    { id: "chrome", name: "Google Chrome" },
    { id: "ulaa", name: "Ulaa" },
  ]);
  assert.deepEqual(
    detectBrowsers({ platform: "linux", exists: () => false, has: (b) => b === "vivaldi" || b === "brave-browser" }).map(
      (b) => b.id,
    ),
    ["brave", "vivaldi"],
  );
  assert.deepEqual(detectBrowsers({ platform: "aix", exists: () => true, has: () => true }), []);
});

test("Firefox is found, and chrome://extensions is never opened in it", () => {
  const firefox = [{ id: "firefox", name: "Firefox" }];
  const none = () => false;
  assert.deepEqual(detectBrowsers({ platform: "darwin", exists: (p) => p === "/Applications/Firefox.app", has: none }), firefox);
  assert.deepEqual(detectBrowsers({ platform: "linux", exists: none, has: (b) => b === "firefox" }), firefox);
  const env = { ProgramFiles: "C:\\Program Files" };
  const exists = (p) => p === "C:\\Program Files\\Mozilla Firefox\\firefox.exe";
  assert.deepEqual(detectBrowsers({ platform: "win32", exists, has: none, env }), firefox);
  for (const platform of ["darwin", "linux", "win32"]) {
    assert.equal(extensionsPageCommand(platform, browser("firefox"), () => true, { env, exists }), null);
  }
});

test("Windows finds browsers in their usual install folders", () => {
  // Windows environment names are case-insensitive; a copied env keeps whatever case it had.
  const env = {
    LOCALAPPDATA: "C:\\Users\\José\\AppData\\Local",
    ProgramFiles: "C:\\Program Files",
    "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
  };
  const chromeExe = "C:\\Users\\José\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe";
  const edgeExe = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
  const files = new Set([chromeExe, edgeExe]);
  const exists = (p) => files.has(p);
  const none = () => false;
  assert.deepEqual(detectBrowsers({ platform: "win32", exists, has: none, env }), [
    { id: "chrome", name: "Google Chrome" },
    { id: "edge", name: "Microsoft Edge" },
  ]);
  assert.deepEqual(extensionsPageCommand("win32", browser("chrome"), none, { env, exists }), {
    cmd: chromeExe,
    args: ["chrome://extensions"],
  });
  assert.deepEqual(extensionsPageCommand("win32", browser("edge"), none, { env, exists }), {
    cmd: edgeExe,
    args: ["chrome://extensions"],
  });
  // Not in a usual folder and not on PATH: nothing to run.
  assert.equal(extensionsPageCommand("win32", browser("brave"), none, { env, exists }), null);
});

test("the Windows clipboard gets UTF-16 with a byte-order mark", () => {
  const { clipboardInput } = setupPlatform;
  const path = "C:\\Users\\José\\AutoDOM\\extension";
  const input = clipboardInput("win32", path);
  assert.ok(Buffer.isBuffer(input));
  assert.deepEqual([...input.subarray(0, 2)], [0xff, 0xfe]);
  assert.equal(input.toString("utf16le"), `\uFEFF${path}`);
  // Elsewhere the clipboard tools read UTF-8 text.
  assert.equal(clipboardInput("darwin", "/h/José/AutoDOM/extension"), "/h/José/AutoDOM/extension");
  assert.equal(clipboardInput("linux", "/h/José/AutoDOM/extension"), "/h/José/AutoDOM/extension");
});
