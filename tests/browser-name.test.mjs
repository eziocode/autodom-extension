import test from "node:test";
import assert from "node:assert/strict";
import { browserNameFromChain, detectBrowserName } from "../server/browser-name.js";

// pid -> parent, as `ps -axo pid=,ppid=,command=` lists them.
const MAC = [
  { pid: 1, ppid: 0, command: "/sbin/launchd" },
  { pid: 100, ppid: 1, command: "/Applications/Ulaa.app/Contents/MacOS/Ulaa --flag" },
  { pid: 101, ppid: 100, command: "/Applications/Ulaa.app/Contents/Frameworks/Ulaa Helper.app/Contents/MacOS/Ulaa Helper --type=renderer" },
  { pid: 200, ppid: 100, command: "/bin/sh /Users/me/AutoDOM/server/native-host.sh chrome-extension://abc/" },
  { pid: 201, ppid: 200, command: "/opt/homebrew/bin/node /Users/me/AutoDOM/server/native-host.js" },
];

test("macOS: the helper's browser is the nearest app bundle above the wrapper", () => {
  assert.equal(browserNameFromChain(MAC, 200, { platform: "darwin" }), "Ulaa");
  // started without a wrapper, straight from the browser
  assert.equal(browserNameFromChain(MAC, 100, { platform: "darwin" }), "Ulaa");
});

test("macOS: an app name with spaces is kept whole", () => {
  const rows = [{ pid: 5, ppid: 1, command: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" }];
  assert.equal(browserNameFromChain(rows, 5, { platform: "darwin" }), "Brave Browser");
});

test("Linux: the executable's name, skipping shell and runtime wrappers", () => {
  const rows = [
    { pid: 1, ppid: 0, command: "/sbin/init" },
    { pid: 50, ppid: 1, command: "/opt/ulaa/ulaa --no-sandbox" },
    { pid: 60, ppid: 50, command: "/bin/sh /home/me/AutoDOM/server/native-host.sh x" },
    { pid: 61, ppid: 60, command: "/usr/bin/node /home/me/AutoDOM/server/native-host.js" },
  ];
  assert.equal(browserNameFromChain(rows, 60, { platform: "linux" }), "Ulaa");
});

test("no browser in the chain, a missing parent, and a loop all give null", () => {
  const rows = [
    { pid: 10, ppid: 1, command: "/bin/sh x" },
    { pid: 20, ppid: 30, command: "/bin/sh y" },
    { pid: 30, ppid: 20, command: "/usr/bin/env z" },
  ];
  assert.equal(browserNameFromChain(rows, 10, { platform: "linux" }), null);
  assert.equal(browserNameFromChain(rows, 999, { platform: "linux" }), null);
  assert.equal(browserNameFromChain(rows, 20, { platform: "linux" }), null, "a loop ends at the depth limit");
  assert.equal(browserNameFromChain(MAC, 200, { platform: "win32" }), null);
});

test("detectBrowserName never throws and skips Windows", async () => {
  assert.equal(await detectBrowserName({ platform: "darwin", ppid: 200, listProcesses: async () => MAC }), "Ulaa");
  assert.equal(await detectBrowserName({ platform: "darwin", ppid: 200, listProcesses: async () => { throw new Error("ps failed"); } }), null);
  let called = false;
  assert.equal(await detectBrowserName({ platform: "win32", ppid: 200, listProcesses: async () => { called = true; return MAC; } }), null);
  assert.equal(called, false, "Windows does not list processes");
});
