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

const browser = (id) => BROWSERS.find((b) => b.id === id);

test("reveal", () => {
  assert.deepEqual(revealCommand("darwin", "/h/Auto DOM/extension"), {
    cmd: "open",
    args: ["-R", "/h/Auto DOM/extension"],
  });
  assert.deepEqual(revealCommand("win32", "C:\\Users\\José\\AutoDOM\\extension"), {
    cmd: "explorer",
    args: ["/select,C:\\Users\\José\\AutoDOM\\extension"],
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
    ["chrome", "edge", "brave", "ulaa", "vivaldi", "chromium", "arc"],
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
