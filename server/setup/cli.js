#!/usr/bin/env node
// `autodom setup`: the guided part of `npm install -g @aswincodes/autodom && autodom setup`. The launcher has
// already copied server/ and extension/ into the AutoDOM folder; this claims the native helper,
// shows the extension folder in the file manager (selected) and copies its path, opens the
// browser's extensions page, prints the steps, then waits for the extension to link to the bridge.
//
//   node <app>/server/setup/cli.js [--port <n>] [--browser <id|none>] [--no-wait]
//
// Exit codes: 0 done (or --no-wait), 1 not installed, 2 the extension did not link in time.
// runSetup takes every outside effect as a parameter, so tests run it without opening windows,
// writing the clipboard or using a port. Commands always get an argument array, never a shell.
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, posix, win32 } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { appDir, ensureInstallMarker, ownedInstall } from "../app-home.js";
import { autodomHome } from "../automation-store.js";
import { queryBridgeStatus, readBridgeLock } from "../bridge-client.js";
import { ensureBroker } from "../broker-spawn.js";
import { loadState } from "../browser-registry.js";
import { installNativeHost, readNativeHostRegistration } from "../native-host-install.js";
import {
  BROWSERS,
  EXTENSIONS_PAGE,
  clipboardCommand,
  clipboardInput,
  detectBrowsers,
  extensionsPageCommand,
  revealCommand,
} from "./platform.js";

const DEFAULT_PORT = 9876;
const POLL_MS = 1000;
const WAIT_LIMIT_MS = 110000;
// After a cold start (or an unanswered first status), extensions that were already installed
// reconnect within their 30 s alarm; the baseline keeps collecting them this long. Only when an
// earlier extension may exist: on a fresh machine any new browser is the one being added.
const SETTLE_MS = 35000;
// The id the bridge links an extension under until its real id arrives (then renamed).
const PLACEHOLDER_ID = "legacy";

// The bridge's saved browser state for `port` (browser-registry.js), one file per port as
// server/index.js names it. Nothing saved when the data folder cannot be found (no home folder).
function savedBrowserState(env, port) {
  const file = port === DEFAULT_PORT ? "active-browser.json" : `active-browser-${port}.json`;
  try {
    return loadState(join(autodomHome(env), file));
  } catch {
    return { chosen: null, lastActive: null };
  }
}

// True when the helper was registered for a server folder other than this app's own (a clone or
// share bundle set up by setup.sh) that still has its native-host.js. The registration npm's
// postinstall writes names <app>/server and says nothing about an extension; one for a folder
// that was deleted since cannot serve an extension either.
function registeredElsewhere(env, home) {
  try {
    const reg = readNativeHostRegistration({ env });
    return reg !== null && reg.hostJsExists === true && ownedInstall(reg.serverDir, { env, home }).kind !== "owned";
  } catch {
    return false;
  }
}

function parseArgs(argv) {
  const out = { port: DEFAULT_PORT, browser: null, wait: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const [flag, inline] = a.startsWith("--") && a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined];
    const value = () => (inline !== undefined ? inline : argv[++i]);
    if (flag === "--port") {
      const n = Number.parseInt(value(), 10);
      if (n > 0 && n < 65536) out.port = n;
    } else if (flag === "--browser") {
      out.browser = String(value() ?? "").toLowerCase() || null;
    } else if (flag === "--no-wait") {
      out.wait = false;
    }
  }
  return out;
}

// `path` with the home folder written as ~ when it is inside it.
function shortPath(path, home, platform) {
  if (!home) return path;
  const p = platform === "win32" ? win32 : posix;
  const rel = p.relative(home, path);
  if (rel === "") return "~";
  if (rel.startsWith("..") || p.isAbsolute(rel)) return path;
  return `~${p.sep}${rel}`;
}

// The linked browsers a status lists, by instance id. An entry without one, or under the
// placeholder id, is skipped: it neither ends the wait nor joins the baseline.
function browsersOf(status) {
  const list = status && Array.isArray(status.browsers) ? status.browsers : [];
  return list.filter(
    (b) => b && typeof b.instanceId === "string" && b.instanceId !== "" && b.instanceId !== PLACEHOLDER_ID,
  );
}

/**
 * @param {object} o
 * @param {string[]} o.argv
 * @param {object} o.env
 * @param {string} o.platform
 * @param {{ log(line: string): void, ask(question: string): Promise<string>, isTTY: boolean }} o.io
 * @param {(cmd: string, args: string[], options?: { input?: string | Buffer, detached?: boolean, verbatim?: boolean }) => Promise<boolean>} o.run
 *   true when the command exited 0 (detached: when it started); input (a string or a Buffer) is
 *   written to its stdin; verbatim: pass the arguments to a Windows program unescaped
 * @param {(ms: number) => Promise<void>} o.sleep
 * @param {(port: number) => Promise<{ ok: boolean, spawned: boolean } | void>} o.ensureBridge
 *   ensureBroker's result: spawned starts the baseline settle, ok:false adds a checklist line
 * @param {(port: number) => Promise<{ browsers: Array<{ instanceId: string, label: string }> } | null>} o.status
 * @param {() => number} o.now
 * @param {(path: string) => boolean} [o.exists] probes for installed browsers
 * @param {(bin: string) => boolean} [o.has] true when an executable is on PATH
 * @param {string} [o.home] the home folder, for ~ in printed paths
 * @returns {Promise<number>} the exit code
 */
export async function runSetup({
  argv = [],
  env = process.env,
  platform = process.platform,
  io,
  run,
  sleep,
  ensureBridge,
  status,
  now = Date.now,
  exists = existsSync,
  has = () => false,
  home = homedir(),
}) {
  const opts = parseArgs(argv);
  const app = appDir(env, home);
  const ext = join(app, "extension");
  const show = (p) => shortPath(p, home, platform);
  const log = (line) => io.log(line);

  log("AutoDOM setup");
  if (!existsSync(join(ext, "manifest.json"))) {
    log(`  ✗ AutoDOM is not installed in ${show(app)}. Run: npm install -g @aswincodes/autodom`);
    return 1;
  }
  ensureInstallMarker(app);
  log(`  ✓ Installed to ${show(app)}`);

  // Read before this run claims the helper: a registration for another server folder means an
  // AutoDOM extension may already be installed.
  const registeredBefore = registeredElsewhere(env, home);
  // Installing claims the helper, even from another checkout that registered it.
  try {
    const n = installNativeHost({ serverDir: join(app, "server"), env }).registered.length;
    log(n > 0 ? `  ✓ Helper registered for ${n} browser${n === 1 ? "" : "s"}` : "  ! No Chromium browser found to register the helper for");
  } catch (err) {
    log(`  ! Could not register the helper: ${err && err.message ? err.message : err}`);
  }

  const safeRun = async (c, options = {}) => {
    try {
      return (await run(c.cmd, c.args, options)) === true;
    } catch {
      return false;
    }
  };

  const reveal = revealCommand(platform, ext);
  // explorer.exe exits 1 even when it opened the window: starting it is the success.
  const revealOptions = {
    ...(platform === "win32" ? { detached: true } : {}),
    ...(reveal && reveal.verbatim ? { verbatim: true } : {}),
  };
  const opened = reveal ? await safeRun(reveal, revealOptions) : false;
  const clip = clipboardCommand(platform, has);
  const copied = clip ? await safeRun(clip, { input: clipboardInput(platform, ext) }) : false;
  if (opened && copied) log("  ✓ Folder opened, path copied");
  else if (opened) log("  ✓ Folder opened");
  else if (copied) log("  ✓ Path copied");

  let browser = null;
  if (opts.browser && opts.browser !== "none") {
    browser = BROWSERS.find((b) => b.id === opts.browser) || null;
  } else if (!opts.browser) {
    const found = detectBrowsers({ platform, exists, has, env });
    if (found.length === 1) {
      browser = found[0];
    } else if (found.length >= 2 && io.isTTY) {
      const question = `  Which browser? ${found.map((b, i) => `[${i + 1}] ${b.name}`).join("  ")} `;
      const answer = String((await io.ask(question)) ?? "").trim();
      const n = /^\d+$/.test(answer) ? Number(answer) : 0;
      browser = found[n - 1] || null;
    }
  }
  let pageOpened = false;
  if (browser) {
    const entry = BROWSERS.find((b) => b.id === browser.id);
    const page = extensionsPageCommand(platform, entry, has, { env, exists });
    // A browser binary keeps running as the browser; `open` returns at once.
    if (page) pageOpened = await safeRun(page, page.cmd === "open" ? {} : { detached: true });
  }
  log(pageOpened ? "  ✓ Chrome extensions page opened" : `  Open this page in your browser: ${EXTENSIONS_PAGE}`);

  log("");
  log("  1. Turn on Developer mode (top right)");
  log('  2. Drag the highlighted "extension" folder onto the page');
  log(`     (or press Load unpacked and paste: ${ext})`);
  log("");
  if (!opts.wait) return 0;

  log("  Waiting for the extension…");
  let bridge = null;
  try {
    bridge = await ensureBridge(opts.port);
  } catch {
    // the wait below reports it if nothing ever links
  }
  const askStatus = async () => {
    try {
      return await status(opts.port);
    } catch {
      return null;
    }
  };
  // Browsers linked before the user added the extension: compared by instance id, so a remove
  // and re-add in the same browser (a new id, same label) still counts as new.
  const first = await askStatus();
  const before = new Set(browsersOf(first).map((b) => b.instanceId));
  const state = savedBrowserState(env, opts.port);
  const earlierExtension = registeredBefore || Boolean(state.chosen || state.lastActive);
  if (earlierExtension && ((bridge && bridge.spawned) || first === null)) {
    const settleStart = now();
    while (now() - settleStart < SETTLE_MS) {
      await sleep(POLL_MS);
      for (const b of browsersOf(await askStatus())) before.add(b.instanceId);
    }
  }
  const start = now();
  while (now() - start < WAIT_LIMIT_MS) {
    await sleep(POLL_MS);
    const linked = browsersOf(await askStatus()).find((b) => !before.has(b.instanceId));
    if (linked) {
      log(`  ✓ Linked: ${linked.label || "a browser"}. You're done.`);
      return 0;
    }
  }
  log("  The extension has not linked yet. Check:");
  if (bridge && bridge.ok === false) {
    log(`   - AutoDOM could not start its bridge on port ${opts.port}; another program may be using it`);
  }
  log(`   - Developer mode is on, and the "extension" folder from ${show(app)} is the one you added`);
  log('   - the AutoDOM popup: "Set up AutoDOM" means the browser needs a restart to see the helper');
  log('  Run "autodom setup" again at any time.');
  return 2;
}

// ─── The real effects ────────────────────────────────────────

// Run without a shell. input (a string or a Buffer) goes to its stdin. Resolves true on exit 0;
// with detached, true once the process started (it is left running); with verbatim, the
// arguments reach a Windows program exactly as written (windowsVerbatimArguments). Never rejects.
function runCommand(cmd, args, { input, detached = false, verbatim = false } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        stdio: [input !== undefined ? "pipe" : "ignore", "ignore", "ignore"],
        detached,
        windowsHide: true,
        ...(verbatim ? { windowsVerbatimArguments: true } : {}),
      });
    } catch {
      resolve(false);
      return;
    }
    child.once("error", () => resolve(false));
    if (detached) {
      child.once("spawn", () => {
        child.unref();
        resolve(true);
      });
      return;
    }
    child.once("exit", (code) => resolve(code === 0));
    if (input !== undefined) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
  });
}

function onPath(env, platform) {
  const dirs = (env.PATH || env.Path || "").split(delimiter).filter(Boolean);
  const exts = platform === "win32" ? (env.PATHEXT || ".EXE;.CMD;.BAT").split(";").filter(Boolean) : [];
  return (bin) => {
    const names = platform === "win32" && !/\.[a-z0-9]+$/i.test(bin) ? exts.map((e) => bin + e) : [bin];
    return dirs.some((d) =>
      names.some((n) => {
        try {
          const file = join(d, n);
          accessSync(file, constants.X_OK);
          return statSync(file).isFile();
        } catch {
          return false;
        }
      }),
    );
  };
}

function terminalIo() {
  return {
    isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    log: (line) => process.stdout.write(`${line}\n`),
    ask: (question) =>
      new Promise((resolve) => {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        let answered = false;
        rl.question(question, (answer) => {
          answered = true;
          rl.close();
          resolve(answer);
        });
        rl.once("close", () => {
          if (!answered) resolve("");
        });
      }),
  };
}

async function bridgeStatus(port) {
  const lock = await readBridgeLock(port);
  if (!lock || !lock.token) return null;
  return queryBridgeStatus(port, lock.token);
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  const env = process.env;
  const indexJs = join(appDir(env), "server", "index.js");
  runSetup({
    argv: process.argv.slice(2),
    env,
    platform: process.platform,
    io: terminalIo(),
    run: runCommand,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    ensureBridge: (port) => ensureBroker({ indexJs, port }),
    status: bridgeStatus,
    now: Date.now,
    exists: existsSync,
    has: onPath(env, process.platform),
  }).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`AutoDOM setup failed: ${err && err.stack ? err.stack : err}\n`);
      process.exit(1);
    },
  );
}
