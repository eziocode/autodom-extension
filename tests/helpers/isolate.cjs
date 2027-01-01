// Gives a test process folders of its own, and removes them when it ends. Load it
// first, before anything that asks for the home or temp folder:
//
//   require("../../tests/helpers/isolate.cjs");   // server/test/*.cjs
//   import "./helpers/isolate.cjs";               // tests/*.test.mjs
//
// From then on the process and everything it starts see a home, a temp folder, an app
// data folder, AutoDOM's folders and a browser folder under box.root, a new folder each
// time. AUTODOM_TEST_ROOT names it: code that writes to the user's machine refuses any
// path outside (server/native-host-install.js). The folder, and any server the test left
// running, goes when the process ends: passed, failed, crashed or stopped by a signal.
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

// Playwright looks for its browsers in the home folder: keep pointing at the ones installed.
const caches = { darwin: path.join(os.homedir(), "Library", "Caches"), win32: process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local") };
process.env.PLAYWRIGHT_BROWSERS_PATH ||= path.join(caches[process.platform] || process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "ms-playwright");

// AUTODOM_TEST_* are switches a person sets for a test; the rest would lead to their own AutoDOM.
// Nor may a variable that moves a client's settings lead to the real ones.
const MOVES = ["JETBRAINS_CONFIG_DIR", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "GEMINI_CLI_HOME", "COPILOT_HOME"];
for (const key of Object.keys(process.env)) {
  if ((key.startsWith("AUTODOM_") && !key.startsWith("AUTODOM_TEST_")) || MOVES.includes(key)) delete process.env[key];
}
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
  AUTODOM_TOOL_ERROR_LOG: path.join(root, "tool-errors.log"), // else one file in /tmp for the whole machine
  AUTODOM_TEST_ROOT: root,
});

// `root` is this file's own constant: nothing a test changes can redirect the removal.
// A bridge's broker outlives it by minutes and holds the test's port, and a test that fails early
// leaves the bridge itself. They are found by this folder's name in their environment, which only
// processes this test started have.
// Windows does not show environments: see windows-processes.cjs.
const windows = process.platform === "win32" && require("./windows-processes.cjs");
function stopServers() {
  const left = windows ? leftOnWindows() : processes().filter(([, text]) => text.includes(root)).map(([pid]) => pid);
  for (const pid of left) {
    if (pid === process.pid) continue;
    try { process.kill(pid, "SIGKILL"); } catch { /* it has stopped by itself */ }
  }
}
function leftOnWindows() {
  const locks = fs.readdirSync(box.tmp).filter((name) => /^autodom-bridge-\d+\.json$/.test(name)).map((name) => {
    try { return JSON.parse(fs.readFileSync(path.join(box.tmp, name), "utf8")).pid; } catch { return 0; }
  });
  const children = windows.started();
  if (!children.length && !locks.length) return []; // PowerShell takes about a second to start
  return windows.leftovers(windows.list(), { self: process.pid, since: Date.now() - process.uptime() * 1000, children, locks });
}
// [pid, environment] of every process this user may read.
function processes() {
  if (process.platform === "linux") {
    return fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name)).map((name) => {
      try { return [Number(name), fs.readFileSync(`/proc/${name}/environ`, "latin1")]; } catch { return [0, ""]; }
    });
  }
  const { stdout } = require("node:child_process").spawnSync("ps", ["-axEwwo", "pid=,command="], { encoding: "utf8", maxBuffer: 1 << 28 });
  return (stdout || "").split("\n").map((line) => [parseInt(line, 10), line]);
}
const remove = () => {
  try { stopServers(); } catch { /* the folder goes in any case */ }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
};
process.on("exit", remove);
// Last of all: a test's own clean-up may still read files here, such as the lock that names its server.
process.on("newListener", (event, listener) => {
  if (event === "exit" && listener !== remove) queueMicrotask(() => process.off("exit", remove).on("exit", remove));
});
// A signal ends a process without "exit": turn it into one.
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) process.on(signal, () => process.exit(code));

module.exports = box;
