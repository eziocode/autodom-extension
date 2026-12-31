#!/usr/bin/env node
// `autodom`: the command the npm package installs.
//
//   autodom [server args]   make sure ~/AutoDOM is there, then run ~/AutoDOM/server/index.js
//   autodom setup [...]     make sure ~/AutoDOM is there, then run its setup command
//   autodom --postinstall   npm's postinstall step: best effort, silent, always exits 0
//   autodom --version       launcher and installed app versions
//   autodom --help          usage
//
// IDEs start `autodom` over stdio, so on the server path stdout belongs to the MCP protocol:
// this file writes nothing there, only one-line notes to stderr.
//
// Only Node built-ins are imported statically. The launcher's own modules are loaded by load(),
// and nothing that can throw runs at module level, so --postinstall can wrap all of its work in
// one try and never fail an npm install (a missing home folder makes os.homedir() throw).
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The package root: bin/.. in the npm package (launcher/.. in the repository).
const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function readVersion(file) {
  try {
    const v = JSON.parse(readFileSync(file, "utf8")).version;
    return typeof v === "string" ? v : null;
  } catch {
    return null;
  }
}

const LAUNCHER_VERSION =
  readVersion(join(PACKAGE_ROOT, "package.json")) ||
  readVersion(join(PACKAGE_ROOT, "server", "package.json")) ||
  "0.0.0";

// Set by load().
let B = null; // ./bootstrap.mjs
let APP_DIR = null;
let SERVER_DIR = null;

async function load() {
  B = await import("./bootstrap.mjs");
  const { appDir } = await import("../server/app-home.js");
  APP_DIR = appDir(process.env);
  SERVER_DIR = join(APP_DIR, "server");
}

const note = (line) => process.stderr.write(`AutoDOM: ${line}\n`);

// Modules of the installed app are loaded from <app>/server at run time, by file URL (an absolute
// Windows path is not a valid import specifier).
function importFromApp(file) {
  return import(pathToFileURL(join(SERVER_DIR, file)).href);
}

function warnIfLauncherTooOld() {
  try {
    const pkg = JSON.parse(readFileSync(join(SERVER_DIR, "package.json"), "utf8"));
    const min = pkg && pkg.autodom && pkg.autodom.minLauncher;
    if (B.launcherTooOld(LAUNCHER_VERSION, min)) {
      note("this launcher is older than the installed app needs. Run: npm update -g @aswincodes/autodom");
    }
  } catch {
    // no readable package.json: nothing to compare
  }
}

// Copy a missing half of ~/AutoDOM from the package. True when the server is there afterwards.
async function prepareApp() {
  try {
    await B.ensureAppInstalled({ packageRoot: PACKAGE_ROOT, appDir: APP_DIR, launcherVersion: LAUNCHER_VERSION });
  } catch (err) {
    note(`could not prepare ${APP_DIR}: ${err && err.message ? err.message : err}`);
  }
  return existsSync(join(SERVER_DIR, "index.js"));
}

// Run `node <script> <args>` with inherited stdio and exit with its code. Node cannot exec-replace
// itself, so the child's orphan watchdog gets AUTODOM_LAUNCHER_PID (see server/cli.js).
// The child works in the app folder, not in server/: Windows will not rename a folder that is a
// running process's current folder, and the updater renames server/ first.
function runChild(script, args, { forwardSigint }) {
  const child = spawn(process.execPath, [script, ...args], {
    stdio: "inherit",
    cwd: APP_DIR,
    env: {
      ...process.env,
      AUTODOM_LAUNCHER_PID: String(process.pid),
      AUTODOM_LAUNCHER_VERSION: LAUNCHER_VERSION,
    },
  });
  const forwardSignal = (sig) => {
    try {
      child.kill(sig);
    } catch {
      // already gone
    }
  };
  // In a terminal, Ctrl-C already reaches the whole process group; an interactive child must
  // not get it twice. An IDE stopping the server signals only us, so there it is forwarded.
  process.on("SIGINT", () => {
    if (forwardSigint) forwardSignal("SIGINT");
  });
  process.on("SIGTERM", () => forwardSignal("SIGTERM"));
  // SIGHUP arrives on benign terminal/process-group changes while stdio is still valid.
  process.on("SIGHUP", () => {});
  child.on("exit", (code, signal) => {
    process.exit(code ?? (signal ? 1 : 0));
  });
  child.on("error", (err) => {
    note(`failed to start ${script}: ${err.message}`);
    process.exit(1);
  });
}

async function runServer(args) {
  if (!(await prepareApp())) {
    note(`the server is missing from ${SERVER_DIR}. Reinstall: npm install -g @aswincodes/autodom`);
    process.exit(1);
  }
  warnIfLauncherTooOld();
  try {
    const { repairNativeHostIfMissing } = await importFromApp("native-host-install.js");
    repairNativeHostIfMissing({ serverDir: SERVER_DIR, env: process.env });
  } catch {
    // the helper is a convenience; the server runs without it
  }
  runChild(join(SERVER_DIR, "index.js"), args, { forwardSigint: true });
}

async function runSetup(args) {
  if (!(await prepareApp())) {
    note(`the server is missing from ${SERVER_DIR}. Reinstall: npm install -g @aswincodes/autodom`);
    process.exit(1);
  }
  warnIfLauncherTooOld();
  const cli = join(SERVER_DIR, "setup", "cli.js");
  if (!existsSync(cli)) {
    note(`setup is not available in ${SERVER_DIR} (setup/cli.js is missing). Update AutoDOM and try again.`);
    process.exit(1);
  }
  runChild(cli, args, { forwardSigint: false });
}

// Everything, including loading the launcher's own modules and finding the app folder, happens
// inside this one try: an npm install must never fail because of AutoDOM.
async function runPostinstall() {
  try {
    await load();
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (B.shouldRunPostinstall({ uid, env: process.env })) {
      await B.ensureAppInstalled({ packageRoot: PACKAGE_ROOT, appDir: APP_DIR, launcherVersion: LAUNCHER_VERSION });
      const { installNativeHost } = await importFromApp("native-host-install.js");
      installNativeHost({ serverDir: SERVER_DIR, env: process.env });
    }
  } catch (err) {
    // `autodom setup` does the same work and reports problems
    if (err?.code === "AUTODOM_TEST_GUARD") note(err.message); // a test's mistake must not be silent
  }
  process.exit(0);
}

function printVersion() {
  const app = readVersion(join(SERVER_DIR, "package.json")) || "not installed";
  process.stdout.write(`autodom ${LAUNCHER_VERSION} (app ${app})\n`);
}

function printHelp() {
  process.stdout.write(
    [
      `autodom ${LAUNCHER_VERSION}: let AI agents use your browser.`,
      "",
      "Install:",
      // Windows PowerShell 5.1 rejects `&&`: two commands there.
      ...(process.platform === "win32"
        ? ["  npm install -g @aswincodes/autodom", "  autodom setup"]
        : ["  npm install -g @aswincodes/autodom && autodom setup"]),
      "",
      "Usage:",
      "  autodom setup       prepare the AutoDOM folder, register the helper, add the extension",
      "  autodom revoke      cut off every program and browser that is linked; yours link again by themselves",
      "  autodom --version   show the launcher and installed app versions",
      "  autodom             start the MCP server over stdio (what your IDE runs)",
      "  autodom --stop      stop the server (add --port <n> for another port than 9876)",
      "",
      `AutoDOM folder: ${APP_DIR}`,
      "",
    ].join("\n"),
  );
}

const argv = process.argv.slice(2);
if (argv[0] === "--postinstall") {
  await runPostinstall();
} else {
  await load();
  const { kind, args } = B.resolveCommand(argv);
  if (kind === "version") printVersion();
  else if (kind === "help") printHelp();
  else if (kind === "setup") await runSetup(args);
  else await runServer(args);
}
