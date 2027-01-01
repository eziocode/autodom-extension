#!/usr/bin/env node
// `autodom setup`: the guided part of `npm install -g @aswincodes/autodom && autodom setup`. The launcher has
// already copied server/ and extension/ into the AutoDOM folder; this claims the native helper,
// offers to point old IDE entries (from a clone's setup.sh) at `autodom` and asks an old bridge to
// retire, shows the extension folder in the file manager (selected) and copies its path, opens the
// browser's extensions page, prints the steps, then waits for the extension to link to the bridge.
// Firefox gets the link of the signed add-on instead of the folder and the page, or the news that
// none is published yet; that check is setup's only request to another server.
//
//   node <app>/server/setup/cli.js [--port <n>] [--browser <id|none>] [--no-wait]
//
// Exit codes: 0 done (or --no-wait), 1 not installed, 2 the extension did not link in time (or
// there is none for Firefox yet),
// 130 a [Y/n] prompt was closed by Ctrl-C or Ctrl-D (setup stops there, changing nothing more).
// runSetup takes every outside effect as a parameter, so tests run it without opening windows,
// writing the clipboard or using a port. Commands always get an argument array, never a shell.
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, posix, win32 } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { appDir, ensureInstallMarker, ownedInstall } from "../app-home.js";
import { autodomHome } from "../automation-store.js";
import { queryBridgeStatus, readBridgeLock, retireBridge } from "../bridge-client.js";
import { runRevoke } from "./revoke.js";
import { ensureBroker } from "../broker-spawn.js";
import { loadState } from "../browser-registry.js";
import { installNativeHost, readNativeHostRegistration } from "../native-host-install.js";
import { compareExtensionVersions } from "../update-utils.js";
import { configLocations, findOldEntries, rewriteEntry } from "./ide-configs.js";
import {
  BROWSERS,
  EXTENSIONS_PAGE,
  FIREFOX_ADDON_MIN,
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
  const out = { port: DEFAULT_PORT, portGiven: false, browser: null, wait: true, revoke: false, extensionIds: [], browserDirs: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const [flag, inline] = a.startsWith("--") && a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined];
    const value = () => (inline !== undefined ? inline : argv[++i]);
    if (flag === "--port") {
      const n = Number.parseInt(value(), 10);
      if (n > 0 && n < 65536) Object.assign(out, { port: n, portGiven: true });
    } else if (flag === "--browser") {
      out.browser = String(value() ?? "").toLowerCase() || null;
    } else if (flag === "--extension-id") {
      out.extensionIds.push(String(value() ?? ""));
    } else if (flag === "--browser-dir") {
      out.browserDirs.push(String(value() ?? ""));
    } else if (flag === "--no-wait") {
      out.wait = false;
    } else if (flag === "--revoke") {
      out.revoke = true;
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

// An empty answer, y or yes (any case) is yes; anything else is no. Not a string (null: the
// prompt was closed by Ctrl-C or Ctrl-D) is no: an interrupt is not consent.
const isYes = (answer) => typeof answer === "string" && /^(y|yes)?$/i.test(answer.trim());

const errorText = (err) => (err && err.message ? err.message : String(err));

// Exit code for a prompt closed by Ctrl-C or Ctrl-D (128 + SIGINT, as a shell reports it).
const EXIT_INTERRUPTED = 130;

// The popup's snippet builder, extension/popup/mcp-snippets.js, so setup prints exactly what the
// Config tab shows. The npm package ships extension/ beside server/ and ~/AutoDOM holds both, so
// it is two folders up from here. It is a browser script (no module syntax, no browser globals at
// load), run in a fresh vm context. null when it cannot be loaded.
let popupSnippetsCache;
function popupSnippets() {
  if (popupSnippetsCache !== undefined) return popupSnippetsCache;
  try {
    const src = readFileSync(new URL("../../extension/popup/mcp-snippets.js", import.meta.url), "utf8");
    const ctx = {};
    vm.runInNewContext(src, ctx, { filename: "mcp-snippets.js" });
    popupSnippetsCache = ctx.AutoDOMSnippets && typeof ctx.AutoDOMSnippets.snippetFor === "function" ? ctx.AutoDOMSnippets : null;
  } catch {
    popupSnippetsCache = null;
  }
  return popupSnippetsCache;
}

// Setup's tool names (setup/ide-configs.js configLocations) → the popup's snippet ids.
const SNIPPET_IDS = {
  "Claude Code": "claude-code",
  "Claude Desktop": "claude-desktop",
  Codex: "codex",
  Cursor: "cursor",
  "VS Code": "vscode",
  "VS Code (user)": "vscode",
  "JetBrains (Copilot and AI Assistant)": "jetbrains",
  "Copilot (JetBrains)": "jetbrains",
  "Gemini CLI": "gemini",
  Windsurf: "windsurf",
};

const snippetPlatform = (platform) => (platform === "win32" ? "win" : platform === "darwin" ? "mac" : "linux");

// The entry to add by hand when a config file could not be read or rewritten: the popup's
// snippet for the tool (snippetFor: a command for Claude Code, TOML for Codex, JSON under
// `servers` with "type": "stdio" for VS Code, the Settings steps for JetBrains, JSON under
// `mcpServers` otherwise; `cmd /c autodom` on Windows, `--port <n>` for a port other than 9876).
// serversKey: the key the file already uses; a VS Code file under `mcpServers` (setup.sh wrote
// ~/.vscode/mcp.json so, and rewriteEntry keeps it) gets the snippet under that key instead, so
// it does not end up with both.
function ideSnippet(tool, platform, port, serversKey) {
  const id = SNIPPET_IDS[tool];
  const api = popupSnippets();
  const snippet = api && id ? api.snippetFor(id, { platform: snippetPlatform(platform), port: port || DEFAULT_PORT }) : null;
  if (!snippet) {
    const portArg = port && port !== DEFAULT_PORT ? ` --port ${port}` : "";
    return [`Set its command to: ${platform === "win32" ? "cmd /c autodom" : "autodom"}${portArg}`];
  }
  let text = String(snippet.text);
  if (id === "vscode" && serversKey === "mcpServers") {
    text = JSON.stringify({ mcpServers: JSON.parse(text).servers }, null, 2);
  }
  return text.split("\n");
}

// The servers key an entry's file uses, from the format it was read in.
const formatKey = (format) => (format === "json-servers" ? "servers" : format === "json-mcpServers" ? "mcpServers" : null);

// The install root of the bridge that answered `reply`: its status's install.root, else two
// folders up from the lock file's serverPath (<root>/server/index.js); null when neither says.
async function bridgeRoot(reply, readLock, port, platform) {
  const root = reply && reply.install && reply.install.root;
  if (typeof root === "string" && root !== "") return root;
  let lock = null;
  try {
    lock = await readLock(port);
  } catch {
    lock = null;
  }
  if (!lock || typeof lock.serverPath !== "string" || lock.serverPath === "") return null;
  const p = platform === "win32" ? win32 : posix;
  return p.dirname(p.dirname(lock.serverPath));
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
 * Whether the add-on that Mozilla's API describes at `url` is new enough to link: { published,
 * version }. published: true, false, or null when that cannot be told; version: the one on the page,
 * null when there is none or it is not known.
 */
export async function addonPublished(url, timeoutMs = 5000) {
  try {
    const res = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
    const addon = await res.json().catch(() => null);
    // For one that is not public Mozilla answers 401 or 403, and who turned it off.
    if (res.status === 404 || typeof addon?.is_disabled_by_mozilla === "boolean") return { published: false, version: null };
    const version = res.ok ? addon?.current_version?.version : null;
    if (!/^\d+(\.\d+){0,3}$/.test(version)) return { published: null, version: null };
    return { published: compareExtensionVersions(version, FIREFOX_ADDON_MIN) >= 0, version };
  } catch {
    return { published: null, version: null };
  }
}

// What to do in a browser that installs AutoDOM from its page (Firefox). See addonPublished.
function printAddonSteps(log, url, { published, version }) {
  log("");
  if (published === false) {
    log(`  AutoDOM ${FIREFOX_ADDON_MIN} for Firefox is not published yet, so there is nothing to install in Firefox today.`);
    if (version) log(`  Mozilla's page still has version ${version}, which does not work with this AutoDOM.`);
    log("  Run this again later, or run autodom setup and choose a Chromium-based browser.");
  } else {
    log(`  1. Open this page in Firefox and press Add to Firefox: ${url}`);
    if (published === null) log(`     (It has to be version ${FIREFOX_ADDON_MIN} or newer. An older one does not work with this AutoDOM.)`);
    log("     If AutoDOM is there already, open about:addons, press the gear button and choose Check for Updates.");
  }
  log("");
  log("  To develop AutoDOM, load it from a clone for one session: node scripts/dev-firefox.mjs");
  log("  An add-on loaded that way is gone after a restart of Firefox.");
  log("");
}

/**
 * @param {object} o
 * @param {string[]} o.argv
 * @param {object} o.env
 * @param {string} o.platform
 * @param {{ log(line: string): void, ask(question: string): Promise<string | null>, isTTY: boolean }} o.io
 *   ask resolves null when the prompt closes without an answer (Ctrl-C, Ctrl-D)
 * @param {(cmd: string, args: string[], options?: { input?: string | Buffer, detached?: boolean, verbatim?: boolean }) => Promise<boolean>} o.run
 *   true when the command exited 0 (detached: when it started); input (a string or a Buffer) is
 *   written to its stdin; verbatim: pass the arguments to a Windows program unescaped
 * @param {(ms: number) => Promise<void>} o.sleep
 * @param {(port: number) => Promise<{ ok: boolean, spawned: boolean } | void>} o.ensureBridge
 *   ensureBroker's result: spawned starts the baseline settle, ok:false adds a checklist line
 * @param {(port: number) => Promise<{ browsers: Array<{ instanceId: string, label: string }>, install?: { kind: string, root: string } } | null>} o.status
 *   BRIDGE_STATUS of the bridge on the port; asked once right after the helper is claimed (an
 *   old bridge?), then by the wait
 * @param {() => number} o.now
 * @param {(path: string) => boolean} [o.exists] probes for installed browsers
 * @param {(bin: string) => boolean} [o.has] true when an executable is on PATH
 * @param {string} [o.home] the home folder, for ~ in printed paths
 * @param {{ configLocations: Function, findOldEntries: Function, rewriteEntry: Function }} [o.ideConfigs]
 *   old AutoDOM entries in IDE settings (setup/ide-configs.js over node:fs)
 * @param {(url: string) => Promise<{ published: boolean | null, version: string | null }>} [o.isPublished] addonPublished; asked only when
 *   the browser is Firefox
 * @param {(port: number) => Promise<{ ok: boolean }>} [o.retire] asks the bridge to stop once idle
 *   (retireBridge)
 * @param {(port: number) => Promise<{ serverPath?: string } | null>} [o.readLock] the bridge lock
 *   (readBridgeLock), for the old bridge's folder when it does not retire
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
  ideConfigs = { configLocations, findOldEntries, rewriteEntry },
  isPublished = addonPublished,
  retire = retireBridge,
  readLock = readBridgeLock,
}) {
  const opts = parseArgs(argv);
  if (opts.revoke) return runRevoke({ port: opts.portGiven ? opts.port : null, log: (line) => io.log(line) });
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
    const { extensionIds, browserDirs } = opts;
    const n = installNativeHost({ serverDir: join(app, "server"), env, extensionIds, browserDirs }).registered.length;
    log(n > 0 ? `  ✓ Helper registered for ${n} browser${n === 1 ? "" : "s"}` : "  ! No browser found to register the helper for");
    if (extensionIds.length) {
      log(`  ! The AutoDOM server lets ${extensionIds.join(", ")} in only when AUTODOM_ALLOWED_EXTENSION_IDS names it (SECURITY.md)`);
    }
  } catch (err) {
    const asked = opts.extensionIds.length + opts.browserDirs.length > 0;
    log(`  ${asked ? "✗" : "!"} Could not register the helper: ${err && err.message ? err.message : err}`);
    if (asked) return 1; // what the user asked for is not done, and nothing else has begun
  }

  // The move from a clone or share bundle set up by setup.sh: its entries in IDE settings, asked
  // about one by one on a terminal and only named without one.
  let locations = [];
  let found = { entries: [], unreadable: [] };
  try {
    locations = ideConfigs.configLocations({ platform, home, env });
    found = ideConfigs.findOldEntries({ locations, appDir: app, platform });
  } catch {
    // nothing to offer
  }
  const settings = [...found.entries, ...found.unreadable];
  // A ~/.claude.json project entry names its project, so several of them read apart.
  const label = (s) => (typeof s.scope === "string" && s.scope !== "" ? `${s.tool} for ${show(s.scope)}` : s.tool);
  // The entries rewritten to autodom, and whether every entry offered was declined (no retire then).
  const rewritten = [];
  let declinedAll = false;
  if (settings.length > 0) {
    const n = settings.length;
    const counted = `${n} tool setting${n === 1 ? " that points" : "s that point"} at an old folder`;
    if (!io.isTTY) {
      log(`  Found AutoDOM in ${counted}. Run "autodom setup" in a terminal to update them, or change each to the command autodom.`);
      for (const s of settings) log(`    ${label(s)} (${show(s.file)})`);
    } else {
      log(`  Found AutoDOM in ${counted}:`);
      let restart = false;
      const addYourself = (lead, tool, port, serversKey) => {
        log(`${lead}. Add this yourself:`);
        for (const line of ideSnippet(tool, platform, port, serversKey)) log(`      ${line}`);
        restart = true;
      };
      // A closed prompt (null: Ctrl-C, Ctrl-D) stops setup: this entry and every later one stay
      // as they are, and nothing after this step runs.
      let closed = false;
      let accepted = 0;
      for (const entry of found.entries) {
        const answer = closed ? null : await io.ask(`  Use autodom in ${label(entry)} (${show(entry.file)})? [Y/n] `);
        if (answer === null || answer === undefined) closed = true;
        if (closed || !isYes(answer)) {
          log(`  - ${label(entry)} left as it is`);
          continue;
        }
        accepted += 1;
        try {
          const { backup } = ideConfigs.rewriteEntry(entry, { platform });
          log(`  ✓ ${label(entry)} now uses autodom (backup: ${show(backup)})`);
          rewritten.push(entry);
          restart = true;
        } catch (err) {
          addYourself(`  ! Could not update ${label(entry)} (${show(entry.file)}): ${errorText(err)}`, entry.tool, entry.port, formatKey(entry.format));
        }
      }
      if (closed) {
        if (restart) log("  Restart those tools to use the new setting.");
        return EXIT_INTERRUPTED;
      }
      declinedAll = found.entries.length > 0 && accepted === 0;
      for (const u of found.unreadable) {
        addYourself(`  ! Could not read ${show(u.file)}: ${u.error}`, u.tool, opts.port, u.serversKey);
      }
      if (restart) log("  Restart those tools to use the new setting.");
    }
  }

  // A bridge from another folder serving a port (no install field: from before it was reported)
  // is asked to stop once nothing uses it: setup's port, then each other port a rewritten entry
  // names (it now starts the new bridge there). Nothing answering: nothing to retire. Every old
  // entry declined: the old bridge stays, as the user chose. Returns true when a bridge from
  // another folder answered; stillRunning is set when one did not agree to retire.
  const pathApi = platform === "win32" ? win32 : posix;
  const failedRetire = new Set();
  const retireOld = async (port, onPort) => {
    let reply = null;
    try {
      reply = await status(port);
    } catch {
      reply = null;
    }
    const old = Boolean(reply) && !(reply.install && reply.install.kind === "owned");
    if (!old || declinedAll) return old;
    let retired = null;
    try {
      retired = await retire(port);
    } catch {
      retired = null;
    }
    const which = onPort ? `The old AutoDOM bridge on port ${port}` : "The old AutoDOM bridge";
    if (retired && retired.ok) {
      log(`  ✓ ${which} will stop once nothing is using it`);
      return old;
    }
    // Bridges from before BRIDGE_RETIRE ignore it and stay while a browser is linked. Stopping
    // one cuts off the AI tools still using it, so they are restarted first.
    failedRetire.add(port);
    const root = await bridgeRoot(reply, readLock, port, platform);
    const portArg = port === DEFAULT_PORT ? "" : ` --port ${port}`;
    log(
      root
        ? `  ! ${which} is still running. Restart your AI tools, then stop it: node "${pathApi.join(root, "server", "index.js")}" --stop${portArg}`
        : `  ! ${which} is still running. Restart your AI tools and browser, then run autodom setup again.`,
    );
    return old;
  };
  const oldBridge = await retireOld(opts.port, false);
  const otherPorts = [...new Set(rewritten.map((e) => e.port || DEFAULT_PORT))].filter((p) => p !== opts.port);
  for (const port of otherPorts) await retireOld(port, true);
  const moved = found.entries.length > 0 || oldBridge || registeredBefore;

  const safeRun = async (c, options = {}) => {
    try {
      return (await run(c.cmd, c.args, options)) === true;
    } catch {
      return false;
    }
  };

  let browser = null;
  let firefoxToo = false;
  if (opts.browser && opts.browser !== "none") {
    browser = BROWSERS.find((b) => b.id === opts.browser) || null;
  } else if (!opts.browser) {
    let found = detectBrowsers({ platform, exists, has, env });
    if (!io.isTTY) {
      // Nobody to ask: Firefox is only named.
      firefoxToo = found.some((b) => b.id === "firefox");
      found = found.filter((b) => b.id !== "firefox");
    } else if (found.length === 1 && found[0].id === "firefox") {
      // The Chromium browser in use may be one that setup does not know.
      found.push({ id: null, name: "Another one (Chromium-based)" });
    }
    if (found.length === 1) {
      browser = found[0];
    } else if (found.length >= 2 && io.isTTY) {
      const question = `  Which browser? ${found.map((b, i) => `[${i + 1}] ${b.name}`).join("  ")} `;
      const answer = String((await io.ask(question)) ?? "").trim();
      const n = /^\d+$/.test(answer) ? Number(answer) : 0;
      browser = found[n - 1]?.id ? found[n - 1] : null;
      firefoxToo = !browser && found[0].id === "firefox"; // asked about Firefox alone, and it was not taken
    }
  }
  const entry = browser && BROWSERS.find((b) => b.id === browser.id);
  // The Chromium steps: the folder in the file manager, the extensions page, what to do there.
  const openExtensionFolder = async () => {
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

    let pageOpened = false;
    if (browser) {
      const page = extensionsPageCommand(platform, entry, has, { env, exists });
      // A browser binary keeps running as the browser; `open` returns at once.
      if (page) pageOpened = await safeRun(page, page.cmd === "open" ? {} : { detached: true });
    }
    log(pageOpened ? `  ✓ ${browser.name} extensions page opened` : `  Open this page in your browser: ${EXTENSIONS_PAGE}`);

    log("");
    log("  1. Turn on Developer mode (top right)");
    log(
      moved
        ? '  2. Remove the AutoDOM you loaded from the old folder, then drag the highlighted "extension" folder onto the page'
        : '  2. Drag the highlighted "extension" folder onto the page',
    );
    log(`     (or press Load unpacked and paste: ${ext})`);
    if (moved) log("     (An AutoDOM installed by your company stays as it is.)");
    log("");
  };

  const addonUrl = entry ? entry.addonUrl : null;
  if (addonUrl) {
    const onPage = await isPublished(entry.addonApi);
    printAddonSteps(log, addonUrl, onPage);
    if (onPage.published === false) return opts.wait ? 2 : 0;
  } else {
    await openExtensionFolder();
  }
  if (firefoxToo) log("  For Firefox, run: autodom setup --browser firefox");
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
      // Some browsers (Ulaa) report only a generic brand; the browser the user picked names it better.
      const generic = !linked.label || /^(browser|chromium)( \d+)?$/i.test(String(linked.label).trim());
      const name = generic ? (browser ? browser.name : linked.label || "a browser") : linked.label;
      // An old bridge on setup's port that did not retire is the one serving this link.
      log(
        failedRetire.has(opts.port)
          ? `  ✓ Linked: ${name}, still through the old bridge. Stop it as shown above to finish.`
          : `  ✓ Linked: ${name}. You're done.`,
      );
      return 0;
    }
  }
  log(`  The ${addonUrl ? "add-on" : "extension"} has not linked yet. Check:`);
  if (bridge && bridge.ok === false) {
    log(`   - AutoDOM could not start its bridge on port ${opts.port}; another program may be using it`);
  }
  if (addonUrl) {
    log("   - AutoDOM is listed and turned on in about:addons");
    log("   - Firefox had been started once before this setup; if not, run setup again");
  } else {
    log(`   - Developer mode is on, and the "extension" folder from ${show(app)} is the one you added`);
    log('   - the AutoDOM popup: "Set up AutoDOM" means the browser needs a restart to see the helper');
  }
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
          if (!answered) resolve(null); // Ctrl-C or Ctrl-D: no answer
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
