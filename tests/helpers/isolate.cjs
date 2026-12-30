// Gives a test process folders of its own, and removes them when it ends. Load it
// first, before anything that asks for the home or temp folder:
//
//   const box = require("../../tests/helpers/isolate.cjs");   // server/test/*.cjs
//   import box from "./helpers/isolate.cjs";                  // tests/*.test.mjs
//
// From then on the process and everything it starts see a home, a temp folder, an app
// data folder, AutoDOM's folders and a browser folder under box.root, a new folder each
// time. AUTODOM_TEST_ROOT names it: code that writes to the user's machine refuses any
// path outside (server/native-host-install.js). The folder goes when the process
// ends: passed, failed, crashed or stopped by a signal.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const name = path.basename(process.argv[1] || "test").replace(/^test-|(\.test)?\.[cm]?js$/g, "").slice(0, 24) || "test";
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `autodom-test-${name}-`)));
const box = {
  root,
  home: path.join(root, "home"),
  tmp: path.join(root, "tmp"),
  data: path.join(root, "data"),
  app: path.join(root, "app"),
  nativeHost: path.join(root, "native-host"),
  browser: path.join(root, "browser"),
};
for (const dir of [box.home, box.tmp, box.data, box.browser]) fs.mkdirSync(dir);

for (const key of Object.keys(process.env)) if (key.startsWith("AUTODOM_")) delete process.env[key];
Object.assign(process.env, {
  HOME: box.home,
  USERPROFILE: box.home,
  CFFIXED_USER_HOME: box.home, // macOS apps ignore HOME when they look for ~/Library
  XDG_CONFIG_HOME: path.join(box.home, ".config"),
  APPDATA: path.join(box.home, "AppData", "Roaming"),
  LOCALAPPDATA: path.join(box.home, "AppData", "Local"),
  TMPDIR: box.tmp + path.sep,
  TEMP: box.tmp,
  TMP: box.tmp,
  AUTODOM_HOME: box.data,
  AUTODOM_APP_DIR: box.app,
  AUTODOM_NATIVE_HOST_HOME: box.nativeHost,
  AUTODOM_BROWSER_DIRS: box.browser,
  AUTODOM_TEST_ROOT: root,
});

// `root` is this file's own constant: nothing a test changes can redirect the removal.
process.on("exit", () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
// A signal ends a process without "exit": turn it into one.
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) process.on(signal, () => process.exit(code));

module.exports = box;
