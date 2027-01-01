// `autodom setup`, `autodom status` and `autodom uninstall`: find out what is there, ask, show every
// file that will change, do it, guide through what only the user can do in a browser, and check. It
// works on the list of areas (areas.js) and knows nothing of any single browser or client.
//
// Every outside effect is a parameter (cli.js gives the real ones), so tests run all of it without a
// window, the clipboard, a port or the real home folder.
import { existsSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { ensureInstallMarker, ownedInstall } from "../app-home.js";
import { autodomHome } from "../automation-store.js";
import { loadState } from "../browser-registry.js";
import { guardTest, readNativeHostRegistration } from "../native-host-install.js";
import { AREAS, keyOf } from "./areas.js";
import { EXAMPLE, helpText, parseArgs, Usage } from "./args.js";
import { ANY_BROWSER, linkedIn } from "./browser-areas.js";
import { openDevFirefox } from "./firefox-dev.js";
import { npmLaunch } from "./ide-configs.js";
import { openRecord } from "./record.js";

const DEFAULT_PORT = 9876;
const POLL_MS = 1000;
const WAIT_LIMIT_MS = 110000;
// After a cold start, extensions that were already installed link again within their 30 s alarm.
const SETTLE_MS = 35000;
// Enter means "I am done": the link may still be a moment away.
const AFTER_ENTER_MS = 5000;

export const EXIT = { ready: 0, failed: 1, action: 2, usage: 3, interrupted: 130 };
const SIGN = { ready: "✓", action: "!", failed: "✗" };
const KINDS = [
  ["browser", "Browsers"],
  ["client", "AI tools that may use the browser"],
  ["skill", "Skill files, which teach an AI tool how to use AutoDOM"],
];

// A clone has no command autodom: there it is the script in its folder.
const FLAG = { setup: "", status: " --status", uninstall: " --uninstall", firefox: " --firefox" };
const commands = (platform, { owned }, text) =>
  owned ? text : text.replace(/\bautodom (setup|status|uninstall|firefox)\b/g, (_m, c) => `${platform === "win32" ? "powershell -ExecutionPolicy Bypass -File .\\setup.ps1" : "./setup.sh"}${FLAG[c]}`);

// A skill file has the name of the AI tool it is for.
const titleOf = (area) => (area.kind === "skill" ? `${area.name}, skill file` : area.name);

const errorText = (err) => (err?.message ? err.message : String(err));

/**
 * @param {object} o
 * @param {string[]} o.argv
 * @param {{ root: string, owned: boolean }} o.install   this AutoDOM: the npm install's folder, or a clone
 * @param {{ isTTY: boolean, log(line: string): void, prompt: object }} o.io   prompt: see prompt.js
 * @param {(cmd: string, args: string[], options?: object) => Promise<boolean>} o.run
 *   starts a program without a shell; true when it worked. options: input (for its stdin), detached, verbatim
 * @param {(port: number) => Promise<{ ok: boolean, spawned: boolean }>} o.ensureBridge
 * @param {(port: number) => Promise<object | null>} o.status   the server's BRIDGE_STATUS, null when none runs
 * @param {(port: number) => Promise<{ ok: boolean }>} o.retire   asks a server to stop once it is idle
 * @param {(port: number) => Promise<{ serverPath?: string } | null>} o.readLock
 * @param {(wrapper: string) => Promise<object | null>} o.askHelper   the helper's answer to "version"
 * @param {object} o.files   and findSigned, fetchSigned, buildFirefox: for Firefox, see browser-areas.js
 * @returns {Promise<number>} the exit code (EXIT)
 */
export async function runFlow(o) {
  const { argv, io, areas = AREAS } = o;
  let opts;
  try {
    opts = parseArgs(argv, areas);
    if (opts.mode === "help") {
      helpText(areas).forEach((line) => io.log(commands(o.platform, o.install, line)));
      return EXIT.ready;
    }
    if (opts.mode === "revoke") return await o.revoke({ port: opts.portGiven ? opts.port : null, log: io.log });
    needs(opts, io);
    const ctx = context(o, opts);
    if (opts.check) return EXIT.ready;
    if (opts.mode === "status") return await status(o, opts, ctx);
    if (opts.mode === "firefox") return (await openDevFirefox(ctx, o.run)) ? EXIT.ready : EXIT.failed;
    return await (opts.mode === "uninstall" ? uninstall : setup)(o, opts, ctx);
  } catch (err) {
    if (!(err instanceof Usage)) throw err;
    io.log(commands(o.platform, o.install, `AutoDOM: ${err.message}`));
    const copied = o.env.AUTODOM_JUST_COPIED === o.install.root;
    io.log(commands(o.platform, o.install, `${copied ? `Nothing else was changed: AutoDOM was copied to ${o.install.root}.` : "Nothing was changed."} See: autodom setup --help`));
    return EXIT.usage;
  }
}

// What can be said before anything is read or changed: setup.sh asks it (--check) before it installs.
function needs(opts, io) {
  const given = opts.all || Object.keys(opts.lists).length > 0;
  const sure = opts.yes || opts.dryRun;
  if (opts.mode === "setup") {
    if (!io.isTTY && opts.only === undefined && !(given && sure)) {
      throw new Usage(`there is no terminal to ask in. Say what to set up, and --yes. For example:\n  ${EXAMPLE}`);
    }
    if (opts.extensionIds.length && given && sure && !opts.lists.browser?.length) throw new Usage("--extension-id is for a browser: name one with --browsers");
  }
  if (opts.mode === "uninstall" && !io.isTTY && !(given && sure)) throw new Usage("there is no terminal to ask in. Say what to take out, and --yes. For example:\n  autodom uninstall --browsers firefox --clients cursor --yes");
}

function context(o, opts) {
  const { env, platform, home, install, io } = o;
  const here = resolve(o.cwd);
  const holdsHome = resolve(home) === here || resolve(home).startsWith(here.endsWith(sep) ? here : here + sep);
  const isProject = !holdsHome && here !== resolve(install.root) && existsSync(join(here, ".git"));
  if (opts.scope === "project" && (holdsHome || here === resolve(install.root))) throw new Usage(`--scope project is for a project's folder, and this is ${here}`);
  // The home folder as ~, in each way it may be written: as given, tidied up, and without links.
  let real = home;
  try {
    real = realpathSync(home);
  } catch {
    // not there: then no path is in it
  }
  const homes = [...new Set([home, resolve(home), real])].filter((h) => h.length > 1).sort((a, b) => b.length - a.length);
  const show = (text) => homes.reduce((t, h) => t.replaceAll(h.endsWith(sep) ? h : h + sep, `~${sep}`), String(text));
  return {
    platform, home, env, install,
    root: install.root,
    extensionDir: join(install.root, "extension"),
    owned: install.owned,
    launch: install.owned ? npmLaunch(platform) : { command: "node", args: [join(install.root, "server", "index.js")] },
    port: opts.port, portGiven: opts.portGiven, name: opts.name,
    scope: opts.scope ?? "user",
    project: opts.scope === "project" || isProject ? here : null,
    browserDirs: opts.browserDirs, extensionIds: opts.extensionIds,
    record: openRecord(autodomHome(env), env),
    picked: new Set(), replace: new Set(), repoint: new Set(), links: new Map(), moved: false, bridge: null,
    has: o.has, exists: o.exists, local: o.local ?? ((p) => p), reg: o.reg, askHelper: o.askHelper,
    files: o.files, findSigned: o.findSigned, fetchSigned: o.fetchSigned, buildFirefox: o.buildFirefox, firefoxMode: opts.firefoxMode, dryRun: opts.dryRun,
    show,
    // The npm command makes the AutoDOM folder before setup starts, when there is none.
    unchanged: env.AUTODOM_JUST_COPIED === install.root ? `Nothing else was changed: AutoDOM was copied to ${show(install.root)}.` : "Nothing was changed.",
    log: (line = "") => io.log(commands(platform, install, line)),
    say: (line) => io.log(commands(platform, install, show(line))),
  };
}

// The server's status, null when none answers.
const ask = async (o, port) => {
  try {
    return await o.status(port);
  } catch {
    return null;
  }
};

const worst = (results) => (results.some((r) => r.state === "failed") ? EXIT.failed : results.some((r) => r.state === "action") ? EXIT.action : EXIT.ready);

function report(ctx, area, { state, text, fix = [] }) {
  ctx.say(`  ${SIGN[state]} ${titleOf(area)}: ${text}`);
  for (const line of fix) ctx.say(`      ${line}`);
}

// An area's own check must not end the others'.
async function verify(area, ctx) {
  try {
    return await area.verify(ctx);
  } catch (err) {
    return { state: "failed", text: errorText(err) };
  }
}

// ─── setup ───────────────────────────────────────────────────

async function setup(o, opts, ctx) {
  const { io, areas = AREAS } = o;
  const { log, say } = ctx;
  const old = opts.only !== undefined; // the way of calling it before 10.1: one browser, no questions
  const given = Object.keys(opts.lists).length > 0;
  log("AutoDOM setup");
  log(`  ${{ darwin: "macOS", win32: "Windows", linux: "Linux" }[ctx.platform] ?? ctx.platform}, Node.js ${process.version.slice(1)}, AutoDOM ${ctx.owned ? "from npm" : "from a clone"} in ${ctx.show(ctx.root)}`);
  if (!existsSync(join(ctx.extensionDir, "manifest.json"))) {
    if (!opts.dryRun) {
      say(`  ✗ AutoDOM is not installed in ${ctx.root}. Run: npm install -g @aswincodes/autodom`);
      return EXIT.failed;
    }
    say(`  AutoDOM would be copied to ${ctx.root} first`);
  }

  const found = new Map(areas.map((a) => [a, a.detect(ctx)]));
  const oldClients = areas.filter((a) => a.kind === "client" && found.get(a).state === "old");
  const registeredBefore = registeredElsewhere(ctx);

  const picked = await choose(o, opts, ctx, found, { old, given });
  if (picked === null) return stopped(ctx);
  if (!picked.length) {
    log(`  Nothing was chosen. ${ctx.unchanged}`);
    return EXIT.ready;
  }
  if (opts.extensionIds.length && !picked.some((a) => a.kind === "browser")) throw new Usage("--extension-id is for a browser: name one with --browsers");
  if (opts.firefoxMode && !picked.some((a) => a.ask)) throw new Usage("--firefox-mode is for Firefox: name it with --browsers firefox");
  for (const a of picked) ctx.picked.add(keyOf(a));
  // What an area has to know before it can say what it will change.
  for (const a of picked.filter((x) => x.ask)) {
    const ok = await a.ask(ctx, { prompt: io.isTTY && !opts.yes && !old ? io.prompt : null, old });
    if (!ok) return stopped(ctx);
  }

  // An entry of our name that runs something else goes only with a yes of its own.
  const results = new Map();
  // Cursor needs no skill file when Claude Code's is there: one that is not made does not count.
  const out = (a, result) => {
    results.set(a, result);
    ctx.picked.delete(keyOf(a));
  };
  for (const a of picked.filter((x) => found.get(x)?.state === "odd")) out(a, await verify(a, ctx));
  for (const a of picked.filter((x) => found.get(x)?.state === "foreign")) {
    const yes = a.kind === "client" && io.isTTY && !opts.yes ? await io.prompt.confirm(`${ctx.show(found.get(a).detail)}. Replace it?`, false) : false;
    if (yes === null) return stopped(ctx);
    if (yes) ctx.replace.add(keyOf(a));
    else out(a, await verify(a, ctx));
  }
  // An old entry of another name, such as autodom-dev, was somebody's own choice.
  const asides = [];
  for (const a of picked.filter((x) => !results.has(x))) {
    for (const other of found.get(a)?.others ?? []) {
      if (other.odd) {
        asides.push(`${a.name}: "${other.name}" in ${other.file} starts an AutoDOM in a way setup does not change. It is left as it is`);
        continue;
      }
      const which = `"${other.name}"${other.scope === null ? "" : ` of the project ${other.scope}`} in ${other.file}`;
      const yes = io.isTTY && !opts.yes ? await io.prompt.confirm(`${ctx.show(`${a.name}: ${which} starts the AutoDOM of another folder`)}. Let it start this one?`, false) : false;
      if (yes === null) return stopped(ctx);
      if (yes) ctx.repoint.add(other.id);
      else asides.push(`${a.name}: ${which} starts the AutoDOM of another folder. It is left as it is`);
    }
  }
  for (const a of picked.filter((x) => found.get(x)?.state === "unreadable")) out(a, await verify(a, ctx));

  // Servers of an old folder: on setup's port, and on those of the entries that will start this one.
  const taken = oldClients.filter((a) => picked.includes(a));
  // Only when an AI tool is set up: else the ones that use the old server stay as they are.
  const leaveOld = !picked.some((a) => a.kind === "client") || (oldClients.length > 0 && !taken.length);
  const repointed = picked.flatMap((a) => found.get(a)?.others ?? []).filter((e) => ctx.repoint.has(e.id));
  const oldServers = [];
  for (const port of ctx.owned ? new Set([opts.port, ...taken.flatMap((a) => found.get(a).ports ?? []), ...repointed.map((e) => e.port)]) : []) {
    const answer = await ask(o, port);
    if (answer !== null && answer.install?.kind !== "owned") oldServers.push({ port, status: answer });
  }
  ctx.moved = ctx.owned && (oldClients.length > 0 || oldServers.length > 0 || registeredBefore);

  log();
  log("  What will be changed:");
  const todo = [];
  const shown = new Set(); // the file that starts the helper is the same for all browsers
  for (const a of picked.filter((x) => !results.has(x))) {
    try {
      const plan = a.plan(ctx);
      const changes = plan.filter((p) => p.do !== "none");
      if (changes.length) todo.push(a);
      say(`   ${titleOf(a)}${changes.length ? "" : `: ${plan.find((p) => /^no/.test(p.what))?.what ?? "nothing, it is set up"}`}`);
      for (const p of changes.filter((c) => !shown.has(c.target) && shown.add(c.target))) say(`     ${{ create: "new file", change: "change", register: "register" }[p.do]}: ${p.target} (${p.what})`);
    } catch (err) {
      out(a, { state: "failed", text: errorText(err) });
    }
  }
  for (const a of results.keys()) say(`   ${titleOf(a)}: nothing, ${opts.dryRun ? "see below" : "see the result"}`);
  for (const line of asides) say(`  ! ${line}`);
  if (oldServers.length && !leaveOld) log("   The server of the old AutoDOM folder will be asked to stop once nothing uses it.");
  if (todo.some((a) => a.kind !== "browser")) say(`   A file that is changed gets a backup beside it. What was added is noted in ${ctx.record.file}.`);
  const others = oldClients.filter((a) => !picked.includes(a));
  for (const a of others) say(`  ! ${a.name} still starts an old AutoDOM folder. To change that, run "autodom setup" in a terminal, or: autodom setup --clients ${a.id} --yes`);

  if (ctx.record.isDamaged()) say(`  ! ${DAMAGED(ctx)}. It is kept under another name, and a new one begun`);

  if (opts.dryRun) {
    log();
    for (const [a, r] of results) report(ctx, a, r);
    log("  This was a dry run: nothing was changed.");
    return EXIT.ready;
  }
  if (todo.length && !opts.yes && !old) {
    const yes = await io.prompt.confirm("Go on?");
    if (yes === null) return stopped(ctx);
    if (!yes) {
      log(`  ${ctx.unchanged}`);
      return EXIT.ready;
    }
  }

  log();
  if (ctx.owned) {
    guardTest([join(ctx.root, "install.json"), join(ctx.extensionDir, "install-marker.json")], ctx.env, false, "write into the AutoDOM folder of this machine");
    ensureInstallMarker(ctx.root);
  }
  const changed = [];
  for (const a of picked.filter((x) => !results.has(x))) {
    try {
      const done = a.apply(ctx).changed;
      if (done.length) changed.push(a);
      const backups = done.map((c) => c.backup).filter(Boolean);
      say(`  ✓ ${titleOf(a)}: ${done.length ? `done${backups.length ? ` (backup: ${backups.join(", ")})` : ""}` : "nothing to change"}`);
    } catch (err) {
      if (err?.code === "AUTODOM_TEST_GUARD") throw err; // a test's mistake must not look like a failed area
      out(a, { state: "failed", text: errorText(err), ...(!err?.kept && { fix: ["Its files are as they were"] }) });
      say(`  ✗ ${titleOf(a)}: not done, see the result`);
    }
  }
  if (opts.extensionIds.length) log(`  ! The AutoDOM server lets ${opts.extensionIds.join(", ")} in only when AUTODOM_ALLOWED_EXTENSION_IDS names it (SECURITY.md)`);
  if (!leaveOld) for (const server of oldServers) await retireOld(o, ctx, server);

  const browsers = picked.filter((a) => a.kind === "browser" && !results.has(a));
  const unfinished = browsers.length ? await guide(o, opts, ctx, browsers, { old, earlier: registeredBefore || savedBrowser(ctx) || browsers.some((a) => (found.get(a)?.state ?? "none") !== "none") }) : new Map();
  if (unfinished === null) return stopped(ctx, true);

  ctx.bridge = await ask(o, opts.port);
  log();
  log("  Result:");
  for (const a of picked) {
    const why = unfinished.get(a);
    let r = results.get(a) ?? (why ? { state: "failed", text: why } : await verify(a, ctx));
    if (unfinished.has(a) && r.state === "ready") r = { state: "action", text: "the helper works. The extension still has to be added: the steps are above" };
    results.set(a, r);
    report(ctx, a, r);
  }
  const restart = changed.filter((a) => a.kind === "client");
  if (restart.length) log(`  Restart these so that they load AutoDOM: ${restart.map((a) => a.name).join(", ")}`);
  log("  To look again later: autodom status");
  // A call of the old form that does not wait never said whether the browser had linked.
  return worst([...results].filter(([a, r]) => !(old && !opts.wait && unfinished.has(a) && r.state === "action")).map(([, r]) => r));
}

function stopped(ctx, begun = false) {
  ctx.log();
  ctx.log(begun ? "  Stopped. What is set up so far stays: run autodom setup again to go on, or autodom status to look." : `  Stopped. ${ctx.unchanged}`);
  return EXIT.interrupted;
}

// The areas to set up; null when a question was broken off.
async function choose(o, opts, ctx, found, { old, given }) {
  const { io, areas = AREAS } = o;
  if (old) return [opts.only === "none" ? ANY_BROWSER : opts.only, ...folders(areas, opts)];
  const out = [];
  for (const [kind, title] of KINDS) {
    const all = areas.filter((a) => a.kind === kind);
    const list = opts.lists[kind];
    // An AI tool that only has an old entry of another name is not ticked either.
    const suggested = (a) => found.get(a).present && !["foreign", "odd", "unreadable"].includes(found.get(a).state) && !(found.get(a).state === "none" && found.get(a).others);
    if (list !== undefined) out.push(...(list === "all" ? all.filter((a) => found.get(a).present) : list));
    else if (opts.yes) out.push(...(given ? [] : all.filter(suggested)));
    else if (io.isTTY) {
      if (kind === "skill" && ctx.project && !opts.scope) {
        const only = await io.prompt.confirm(`Skill files: only for this project (${ctx.show(ctx.project)})? No means for all projects.`, false);
        if (only === null) return null;
        ctx.scope = only ? "project" : "user";
        for (const a of all) found.set(a, a.detect(ctx));
      }
      // What is on this computer first. A folder of the user's own is no name to choose.
      const shown = all.filter((a) => a.id !== "folder" || found.get(a).present).sort((a, b) => found.get(b).present - found.get(a).present);
      const answer = await io.prompt.checkbox(title, shown.map((a) => ({ label: a.name, checked: suggested(a), hint: hint(found.get(a), kind) })));
      if (answer === null) return null;
      out.push(...answer.map((i) => shown[i]));
    }
  }
  return [...new Set([...out, ...folders(areas, opts)])];
}

const DAMAGED = (ctx) => `${ctx.record.file} cannot be read: what setup added before is not known`;

const folders = (areas, opts) => (opts.browserDirs.length ? areas.filter((a) => a.kind === "browser" && a.id === "folder") : []);

function hint({ present, state, others, hint: own }, kind) {
  if (own) return own;
  if (state === "none" && others) return `has "${others[0].name}", which starts another AutoDOM`;
  const known = { current: "is set up", old: "starts an old AutoDOM: will be changed", odd: "starts AutoDOM in a way setup does not change", foreign: "has another entry of this name", unreadable: "its settings cannot be read" }[state];
  if (known) return kind === "browser" && state === "old" ? "needs its helper renewed" : known;
  return present ? undefined : "not found on this computer";
}

// True when the helper was registered for a server folder other than this one that still has its
// native-host.js: its extension may be in a browser. One for a folder that is gone cannot serve any.
function registeredElsewhere({ env, home, platform, root }) {
  const reg = readNativeHostRegistration({ env, home, platform });
  return reg?.hostJsExists === true && ownedInstall(reg.serverDir, { env, home }).root !== root;
}

// The server remembers the browser in use, one file per port as server/index.js names it.
function savedBrowser({ env, port }) {
  const state = loadState(join(autodomHome(env), port === DEFAULT_PORT ? "active-browser.json" : `active-browser-${port}.json`));
  return Boolean(state.chosen || state.lastActive);
}

async function retireOld(o, ctx, { port, status }) {
  const which = `The old AutoDOM server${port === ctx.port ? "" : ` on port ${port}`}`;
  const answer = await o.retire(port).catch(() => null);
  if (answer?.ok) return ctx.log(`  ✓ ${which} will stop once nothing is using it`);
  // Servers from before BRIDGE_RETIRE stay while a browser is linked. Stopping one cuts off the AI
  // tools that still use it, so they are restarted first.
  const path = status.install?.root ? join(status.install.root, "server", "index.js") : (await o.readLock(port).catch(() => null))?.serverPath;
  const onPort = port === DEFAULT_PORT ? "" : ` --port ${port}`;
  ctx.log(`  ! ${which} is still running. Restart your AI tools, then ${path ? `stop it: node "${path}" --stop${onPort}` : "run autodom setup again"}`);
}

// The steps in one browser after the other. Returns the areas whose extension is not linked, each with what
// went wrong or null, or null when the user stopped.
async function guide(o, opts, ctx, browsers, { old, earlier }) {
  const { io } = o;
  const { log } = ctx;
  const unfinished = new Map();
  let server = null;
  if (opts.wait) {
    server = await o.ensureBridge(opts.port).catch(() => null);
    if (server && !server.ok) log(`  ! AutoDOM could not start its server on port ${opts.port}; another program may be using it`);
  }
  const look = async () => (ctx.bridge = await ask(o, opts.port));
  const known = new Map(); // instanceId → how it is installed, when the browser says it
  const note = () => linkedIn(ctx.bridge).forEach((b) => known.set(b.instanceId, b.install));
  await look();
  if (server?.ok && earlier && (server.spawned || ctx.bridge === null)) {
    log("  Looking for browsers that have AutoDOM already (up to half a minute)…");
    for (const end = o.now() + SETTLE_MS; o.now() < end; await look()) {
      // After a move the old extensions are to be known, so that none of them counts as the new one.
      if (!ctx.moved && browsers.every((b) => b.isDone(ctx))) break;
      note();
      await o.sleep(POLL_MS);
    }
  }
  for (const area of browsers) {
    await look();
    if (area === browsers[0]) note();
    const g = await area.guide(ctx);
    if (!g) continue;
    log();
    log(`  ${area.name}`);
    // A file that goes again after the wait (done) is of no use without one.
    for (const c of (io.isTTY || old) && (opts.wait || !g.done) ? g.open : []) {
      const worked = await o.run(c.cmd, c.args, c.options).catch(() => false);
      if (worked) log(`  ✓ ${c.ok}`);
    }
    for (const line of g.lines) log(`   ${line}`);
    unfinished.set(area, g.failed ?? null);
    try {
      if (opts.wait && !g.blocked && (await waitFor(area)) === null) return null;
    } finally {
      g.done?.();
    }
  }
  return unfinished;

  // null when the user stopped.
  async function waitFor(area) {
    // One link is enough, and it must be new: compared by id, so taking the extension out and adding
    // it again in the same browser counts. So does one that is installed in another way now.
    const fresh = async () => {
      const b = linkedIn(await look()).find((x) => (!known.has(x.instanceId) || known.get(x.instanceId) !== x.install) && area.isLink(x));
      if (b) ctx.links.set(area.id, b.instanceId);
      return b;
    };
    const until = async (ms, asked = { over: false }) => {
      for (const end = o.now() + ms; !asked.over && o.now() < end; ) {
        const b = await fresh();
        if (b) return b;
        await o.sleep(POLL_MS);
      }
      return null;
    };
    let link = null;
    if (io.isTTY) {
      const asked = { over: false };
      const linked = until(Number.POSITIVE_INFINITY, asked).then((b) => (link = b));
      const answer = await io.prompt.wait("Waiting for the link… (Enter: done, s: skip this browser)", linked);
      asked.over = true;
      if (answer === null) return null;
      if (answer === "done") link ??= await until(AFTER_ENTER_MS);
    } else {
      log("  Waiting for the extension…");
      link = await until(WAIT_LIMIT_MS);
    }
    note();
    if (link) {
      unfinished.delete(area);
      log(`  ✓ Linked: ${/^(browser|chromium)?( \d+)?$/i.test(String(link.label ?? "").trim()) ? area.name : link.label}`);
    } else log("  Not linked yet");
    return link !== null;
  }
}

// ─── status ──────────────────────────────────────────────────

// The same area once for all projects and once for the project here.
function* scopes(ctx, areas, scope = null) {
  for (const a of areas) {
    if (a.kind !== "skill") yield [a, ctx];
    else for (const s of scope ? [scope] : ["user", ...(ctx.project ? ["project"] : [])]) yield [s === "project" ? { ...a, name: `${a.name}, this project` } : a, { ...ctx, scope: s }];
  }
}

async function status(o, opts, ctx) {
  const { areas = AREAS } = o;
  const { log, say } = ctx;
  log("AutoDOM status");
  const there = existsSync(join(ctx.root, "server", "index.js"));
  say(there ? `  In ${ctx.root}` : `  ! AutoDOM is not installed in ${ctx.root}. Run: npm install -g @aswincodes/autodom && autodom setup`);
  if (ctx.record.isDamaged()) say(`  ! ${DAMAGED(ctx)}`);
  ctx.bridge = await ask(o, opts.port);
  log(`  ${ctx.bridge ? `A server runs on port ${opts.port}` : `No server runs on port ${opts.port} now: it starts with the first AI tool that uses it`}`);
  const results = there ? [] : [{ state: "action" }];
  for (const [kind, title] of KINDS) {
    const lines = [];
    const browsers = [];
    for (const [a, c] of scopes(ctx, areas.filter((x) => x.kind === kind))) {
      const { present, state, detail } = a.detect(c);
      // A skill file is noted for all projects or for one: what is set up there is not missed here.
      const noted = ctx.record.of(keyOf(a)).some((n) => kind !== "skill" || (n.scope === c.scope && (c.scope !== "project" || n.target.startsWith(join(c.project, sep)))));
      if (state === "none" && !noted && (!present || c.scope === "project")) continue;
      // Not set up is no fault. Neither is a file that cannot be read, or an entry of somebody else's,
      // where setup never added anything.
      if (state === "none" && !noted) lines.push(() => log(`  - ${a.name}: not set up (autodom setup --${kind}s ${a.id})`));
      else if (["unreadable", "foreign"].includes(state) && !noted) lines.push(() => say(`  - ${a.name}: not set up. ${detail}`));
      else {
        const r = await verify(a, c);
        if (kind === "browser") browsers.push({ a, r, present });
        else {
          results.push(r);
          lines.push(() => report(ctx, a, r));
        }
      }
    }
    // Versions before 10.1 registered the helper for every browser folder, and a browser may just be closed. Neither
    // is a fault, unless no browser is linked at all.
    const linked = browsers.some(({ r }) => r.state === "ready");
    const absent = browsers.filter(({ r, present }) => r.idle && !present && (linked || browsers.some((b) => b.present)));
    for (const b of browsers.filter((x) => !absent.includes(x))) {
      if (b.r.idle && linked) lines.push(() => log(`  - ${b.a.name}: ${b.r.text} at the moment`));
      else {
        results.push(b.r);
        lines.push(() => report(ctx, b.a, b.r));
      }
    }
    if (absent.length) {
      lines.push(() => log(`  - Not found on this computer, but the helper is registered for it: ${absent.map(({ a }) => a.name).join(", ")}. That does no harm (to take it out: autodom uninstall --browsers ${absent.map(({ a }) => a.id).join(",")})`));
    }
    if (!lines.length) continue;
    log();
    log(`  ${title}`);
    for (const line of lines) line();
  }
  return worst(results);
}

// ─── uninstall ───────────────────────────────────────────────

async function uninstall(o, opts, ctx) {
  const { io, areas = AREAS } = o;
  const { log, say } = ctx;
  const given = opts.all || Object.keys(opts.lists).length > 0;
  log("AutoDOM uninstall");
  if (ctx.record.isDamaged()) say(`  ! ${DAMAGED(ctx)}. Only browsers can be taken out`);
  const wanted = (a) => opts.all || opts.lists[a.kind] === "all" || opts.lists[a.kind]?.includes(a);
  const list = [];
  for (const a of areas) {
    if (given && !wanted(a)) continue;
    for (const [named, c] of scopes(ctx, [a], opts.scope)) {
      try {
        const { removed, left } = named.remove({ ...c, dry: true });
        if (removed.length || left.length || opts.lists[a.kind]?.includes?.(a)) list.push({ area: named, c, removed, left });
      } catch (err) {
        list.push({ area: named, c, removed: [], left: [], error: errorText(err) });
      }
    }
  }
  let chosen = list;
  if (!given) {
    const removable = list.filter((x) => x.removed.length);
    if (removable.length) {
      const answer = await io.prompt.checkbox("What to take out", removable.map((x) => ({ label: `${x.area.name}${{ browser: " (browser)", skill: " (skill file)" }[x.area.kind] ?? ""}` })));
      if (answer === null) return stopped(ctx);
      chosen = answer.map((i) => removable[i]);
      if (!chosen.length) {
        log(`  Nothing was chosen. ${ctx.unchanged}`);
        return EXIT.ready;
      }
    } else chosen = list;
  }
  for (const x of chosen) {
    if (x.removed.length) {
      say(`   ${titleOf(x.area)}`);
      for (const t of x.removed) say(`     take out of: ${t}`);
    }
  }
  const any = chosen.some((x) => x.removed.length);
  if (!any) log("  There is nothing that setup added.");
  if (any && opts.dryRun) log("  This was a dry run: nothing was changed.");
  if (any && !opts.dryRun && !opts.yes) {
    const yes = await io.prompt.confirm("Take these out?", false);
    if (yes === null) return stopped(ctx);
    if (!yes) {
      log(`  ${ctx.unchanged}`);
      return EXIT.ready;
    }
  }
  const results = [];
  for (const x of chosen) {
    let { left, error } = x;
    if (!opts.dryRun && !error) {
      try {
        const done = x.area.remove(x.c);
        left = done.left;
        if (done.removed.length) say(`  ✓ ${titleOf(x.area)}: taken out${done.backups.length ? ` (backup: ${done.backups.join(", ")})` : ""}`);
      } catch (err) {
        if (err?.code === "AUTODOM_TEST_GUARD") throw err;
        error = errorText(err);
      }
    }
    if (error) {
      say(`  ✗ ${titleOf(x.area)}: ${error}`);
      results.push({ state: "failed" });
    }
    for (const l of left) {
      say(`  ! ${titleOf(x.area)}: ${l.target} was left: ${l.why}`);
      results.push({ state: "action" });
    }
  }
  if (any && !opts.dryRun && chosen.some((x) => x.area.kind === "browser" && x.removed.length)) log("  The extension itself is taken out in the browser, on its page for extensions.");
  if (opts.all && ctx.owned && !opts.dryRun) say(`  The program stays: npm uninstall -g @aswincodes/autodom, then delete ${ctx.root}`);
  return opts.dryRun ? EXIT.ready : worst(results);
}
