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
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { appDir } from "../server/app-home.js";
import { ensureAppInstalled, launcherTooOld, resolveCommand, shouldRunPostinstall } from "./bootstrap.mjs";

// The package root: bin/.. in the npm package (launcher/.. in the repository).
const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const APP_DIR = appDir(process.env);
const SERVER_DIR = join(APP_DIR, "server");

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
    if (launcherTooOld(LAUNCHER_VERSION, min)) {
      note("this launcher is older than the installed app needs. Run: npm update -g autodom");
    }
  } catch {
    // no readable package.json: nothing to compare
  }
}

// Copy a missing half of ~/AutoDOM from the package. True when the server is there afterwards.
async function prepareApp() {
  try {
    await ensureAppInstalled({ packageRoot: PACKAGE_ROOT, appDir: APP_DIR, launcherVersion: LAUNCHER_VERSION });
  } catch (err) {
    note(`could not prepare ${APP_DIR}: ${err && err.message ? err.message : err}`);
  }
  return existsSync(join(SERVER_DIR, "index.js"));
}

// Run `node <script> <args>` with inherited stdio and exit with its code. Node cannot exec-replace
// itself, so the child's orphan watchdog gets AUTODOM_LAUNCHER_PID (see server/cli.js).
function runChild(script, args, { forwardSigint }) {
  const child = spawn(process.execPath, [script, ...args], {
    stdio: "inherit",
    cwd: SERVER_DIR,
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
    note(`the server is missing from ${SERVER_DIR}. Reinstall: npm install -g autodom`);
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
    note(`the server is missing from ${SERVER_DIR}. Reinstall: npm install -g autodom`);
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

async function runPostinstall() {
  try {
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (shouldRunPostinstall({ uid, env: process.env })) {
      await ensureAppInstalled({ packageRoot: PACKAGE_ROOT, appDir: APP_DIR, launcherVersion: LAUNCHER_VERSION });
      const { installNativeHost } = await importFromApp("native-host-install.js");
      installNativeHost({ serverDir: SERVER_DIR, env: process.env });
    }
  } catch {
    // never fail an npm install: `autodom setup` does the same work and reports problems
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
      `autodom ${LAUNCHER_VERSION}: let AI agents drive your Chromium browser.`,
      "",
      "Install:",
      "  npm install -g autodom && autodom setup",
      "",
      "Usage:",
      "  autodom setup       prepare the AutoDOM folder, register the helper, add the extension",
      "  autodom --version   show the launcher and installed app versions",
      "  autodom             start the MCP server over stdio (what your IDE runs)",
      "",
      `AutoDOM folder: ${APP_DIR}`,
      "",
    ].join("\n"),
  );
}

const { kind, args } = resolveCommand(process.argv.slice(2));
if (kind === "version") printVersion();
else if (kind === "help") printHelp();
else if (kind === "postinstall") await runPostinstall();
else if (kind === "setup") await runSetup(args);
else await runServer(args);
