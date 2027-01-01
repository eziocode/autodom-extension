// End-to-end suite: MCP client → AutoDOM server → extension → page, in a real
// browser that shares nothing with the user's own.
//
//   node tests/e2e/run.mjs --browser chrome|firefox [--group a,b] [--case text]
//     [--headed] [--extension-dir <built extension>] [--jobs <sessions at once>]
//     [--idle <seconds>] [--compare <results.json>] [--list] [--verbose] [--noop]
//     [--incognito]
//
// Writes dist/e2e/<browser>.json, or <browser>-<group>.json for a part of the suite.
// Exits 1 when a case fails or, with --compare, when a case is worse than in that
// file or did not run. CHROME_BIN and FIREFOX_BIN choose the browsers.
//
// --noop checks the checks: it replaces the tool under test by one that does
// nothing and says it worked. A case that still passes proves nothing.
//
// --incognito runs the cases in a private window: the user has one in front, so sessions work
// there. After each lane of cases it looks for the address of the pages, and for what they
// say, in the extension's storage and in every file of the server. A case can say what is
// different there: see `incognito` in cases.mjs.
//
// On an overloaded machine calls run into their timeout: two suites at once need
// a lower --jobs.
import "../helpers/isolate.cjs"; // first: own home, temp and data folders
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { cases, GROUPS } from "./cases.mjs";
import * as chrome from "./chrome.mjs";
import { buildExtensions, copyForPort } from "./extension.mjs";
import * as firefox from "./firefox.mjs";
import { startFixtureServer } from "./fixture-server.mjs";
import { sessionTag } from "../../server/sessions.js";
import { freePort, McpClient, readResult, ToolTimeout } from "./mcp-client.mjs";
import { removeDir, tempDir, track } from "./processes.mjs";
import { compareRuns, isUnstable, keyOf, runWithSecondTry } from "./results.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SERVER_DIR = join(ROOT, "server");
const DRIVERS = { chrome, firefox };

const { values: options } = parseArgs({
  options: {
    browser: { type: "string" },
    group: { type: "string" },
    case: { type: "string" },
    headed: { type: "boolean", default: false },
    "extension-dir": { type: "string" },
    jobs: { type: "string" },
    idle: { type: "string", default: "65" },
    compare: { type: "string" },
    list: { type: "boolean", default: false },
    verbose: { type: "boolean", default: false },
    noop: { type: "boolean", default: false },
    incognito: { type: "boolean", default: false },
  },
});

function usage(message) {
  console.error(message);
  process.exit(2);
}

// One browser, one server and one fixture site, on their own ports.
async function openSession(browser, extensionSource, { unlinked = false } = {}) {
  const dir = tempDir("autodom-e2e-");
  const home = join(dir, "home");
  mkdirSync(join(home, "tmp"), { recursive: true });
  const log = join(dir, "server.log");
  const port = await freePort();
  const extensionDir = copyForPort(extensionSource, join(dir, "extension"), port);
  const { browser_specific_settings: settings } = JSON.parse(readFileSync(join(extensionDir, "manifest.json"), "utf8"));
  const session = { browser, dir, home, port, idleMs: Number(options.idle) * 1000, state: {} };

  const startServer = async () => {
    session.mcp = new McpClient({ port, home, log, onSpawn: track, env: { AUTODOM_FILE_DIRS: dir } }) /* the cases keep their files there */;
    await session.mcp.init();
  };
  session.startServer = startServer;
  // Who serves the port, by the lock file: this session's server, or a bridge the
  // native helper started.
  session.bridgeLock = () => {
    try {
      return JSON.parse(readFileSync(join(home, "tmp", `autodom-bridge-${port}.json`), "utf8"));
    } catch (_) {
      return null;
    }
  };
  session.restartServer = async () => {
    await session.mcp.close();
    await startServer();
  };
  session.serverLog = (lines) => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").slice(-lines).join(" | ") : "");
  session.close = async () => {
    await session.driver?.close().catch(() => {});
    await session.mcp?.close();
    await stopStartedBridge(session.bridgeLock()?.pid, port);
    await session.site?.close();
    removeDir(dir);
  };

  try {
    session.site = await startFixtureServer();
    await startServer();
    // No browser links without the native helper. Firefox finds it in `home`, Chrome in its profile.
    const helper = !unlinked && (browser === "chrome" ? { serverDir: SERVER_DIR, home, tmp: join(home, "tmp") } : true);
    session.driver = await DRIVERS[browser].launch({ extensionDir, addonId: settings?.gecko?.id, home, helper, headed: options.headed, incognito: options.incognito });
    if (options.incognito) await goPrivate(session);
    const { restart } = session.driver;
    session.driver.restart = async () => {
      await restart();
      session.other = undefined;
      if (options.incognito) await goPrivate(session);
      session.mcp.forgetSession();
    };
    if (!unlinked) await session.mcp.waitForExtension();
  } catch (error) {
    const tail = session.serverLog(6);
    await session.close();
    throw new Error(`${error.message} (server: ${tail})`);
  }
  return session;
}

// The user opens a private window, and is in it from then on.
async function goPrivate({ driver, site }) {
  const url = site.url("/second?private-window");
  const { windowId } = await driver.openPrivate(url);
  // Firefox: the only window, as the normal one is in the other runs.
  await driver.closeNormalWindows?.();
  // What the user opens later is there too. Firefox opens it in the window in front.
  if (driver.asUser) driver.openTab = (address) => driver.asUser(`chrome.tabs.create({ windowId: ${windowId}, url: ${JSON.stringify(address)} }).then(() => 1)`);
  const { extension } = driver;
  driver.extension = (js) => extension(`(() => {
    const { tabs, windows } = chrome;
    const [tab, win] = [tabs.create.bind(tabs), windows.create.bind(windows)];
    tabs.create = (props) => tab({ windowId: ${windowId}, ...props });
    windows.create = (props) => win({ incognito: true, ...props });
    return (${js});
  })()`);
  await driver.allowPrivateDownloads?.(url);
}

// Files that a case named itself: those may hold what the page says.
const NAMED = /\.har$|^trace\.json$|^flow\.spec\.ts$/;

// Where the pages of a run in a private window are named after all. What another session, in a
// normal window, saved for the case is no find: its addresses end in `elsewhere`.
async function leftBehind(session) {
  const words = [new URL(session.site.url("/")).host, encodeURIComponent(new URL(session.site.url("/")).host)];
  // A case may have turned the add-on off.
  const inStorage = async (js) => session.driver.extension(js).catch(async (error) => {
    if (!session.driver.enable) throw error;
    await session.driver.enable();
    return session.driver.extension(js);
  });
  const found = await inStorage(`(async () => {
    const mine = { "autodom.workflows": /\\S*elsewhere/g, "autodom.schedules": /\\S*elsewhere/g };
    const found = [];
    for (const area of ["local", "session"]) for (const [key, value] of Object.entries(await chrome.storage[area].get(null))) {
      const text = (JSON.stringify(value) ?? "").replace(/"/g, " ").replace(mine[key] ?? /$^/g, "");
      const at = ${JSON.stringify(words)}.map((word) => text.indexOf(word)).find((i) => i >= 0);
      if (at >= 0) found.push(\`storage.\${area} \${key}: \${text.slice(Math.max(0, at - 80), at + 60)}\`);
    }
    return found;
  })()`);
  for (const entry of readdirSync(session.home, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || NAMED.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    const lines = readFileSync(path, "latin1").split("\n").filter((line) => !/workflow_save.*elsewhere/.test(line)).join("\n");
    const text = lines.replace(/\/\.autodom\/workflows\//.test(path) ? /[^\s"]*elsewhere/g : /$^/g, "");
    const at = words.map((word) => text.indexOf(word)).find((i) => i >= 0);
    if (at >= 0) found.push(`${path.slice(session.home.length)}: ${text.slice(Math.max(0, at - 80), at + 60)}`);
    if (/autodom-steps.*\.jpe?g$/.test(path) && !(session.otherSteps && path.includes(session.otherSteps))) found.push(`a picture: ${path.slice(session.home.length)}`);
  }
  return found;
}

// Stops the bridge the native helper started on this session's port, if any. It is
// detached, so nothing else would. The pid is checked: it may be long gone.
async function stopStartedBridge(pid, port) {
  const command = () => {
    try {
      return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
    } catch (_) {
      return "";
    }
  };
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    if (!pid || !command().includes(`--bridge-only --port ${port}`)) return;
    process.kill(pid, signal);
    for (let i = 0; i < 40 && command(); i++) await new Promise((r) => setTimeout(r, 100));
  }
}

// What a case's functions receive as `t`. `stub` stands in for one tool: { tool, reply }.
function testContext(session, id, stub) {
  const key = `e2e=${String(id).padStart(3, "0")}`; // one length, so no key is part of another
  const undone = [];
  const call = async (tool, args, opts) =>
    stub?.tool === tool ? readResult({ content: [{ type: "text", text: JSON.stringify(stub.reply) }] }) : session.mcp.call(tool, args, opts);
  const t = {
    ...session,
    session,
    stub,
    key,
    // This case's own copy of a fixture page.
    url: (path, host) => session.site.url(path + (path.includes("?") ? "&" : "?") + key, host),
    page: (urlPart) => session.driver.page(urlPart),
    extension: (js) => session.driver.extension(js),
    call,
    // In a run in a private window: by another session, which works in a normal one. For what a
    // private session may use but not make, such as a saved workflow. Else the case's own.
    elsewhere: async (tool, args) => {
      if (!options.incognito) return t.must(tool, args);
      if (!session.other) {
        const { raw } = await session.mcp.call("navigate", { url: session.site.url("/second?elsewhere").replace("127.0.0.1", "localhost"), incognito: false, task: "elsewhere" });
        session.other = /^session: (ses_[0-9a-f]{16})/m.exec(raw.content.map((c) => c.text).join("\n"))?.[1];
        session.otherSteps = sessionTag(session.other);
        await session.mcp.call("close_tab", { tabId: JSON.parse(raw.content[0].text).tabId, session: session.other });
      }
      const { raw } = await session.mcp.call(tool, { ...args, session: session.other });
      const result = readResult({ ...raw, content: raw.content.filter((c) => !/^session: /.test(c.text)) });
      if (result.error !== undefined) throw new Error(`setup: ${tool}: ${String(result.error).slice(0, 200)}`);
      return result;
    },
// The address of a page in a saved workflow. One that a schedule opens, in a normal window,
    // has another host than the pages of the run, so it is no find.
    elsewhereUrl: (path, how = "") => {
      const url = t.url(path);
      if (!options.incognito || how === null) return url;
      return `${how === "-by-schedule" ? url.replace("127.0.0.1", "localhost") : url}&elsewhere${how}`;
    },
    incognito: options.incognito,
    // The same, for steps that must work before the case can mean anything.
    must: (tool, args, opts) => {
      const done = call(tool, args, opts).then((result) => {
        if (result.error !== undefined) throw new Error(`setup: ${tool}: ${String(result.error).slice(0, 200)}`);
        return result;
      });
      // A case may await it only later. Until then a failure must not end the whole run.
      done.catch(() => {});
      return done;
    },
    // Undoes a step of the case, after its cleanup.
    undo: (step) => undone.push(step),
    undone,
    requests: (path) => session.site.requests.filter((r) => r.path === path && (r.headers.referer || r.url).includes(key)),
  };
  return t;
}

// Only the `navigate` cases test when that tool returns; the others need the page.
async function loaded(page) {
  for (let i = 0; i < 100; i++) {
    if ((await page.eval("document.readyState").catch(() => "")) === "complete") return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("setup: the page did not load");
}

const oneLine = (text) => String(text).replace(/\s+/g, " ").trim().slice(0, 300);

async function runCase(test, session, id, stub) {
  if (options.incognito) test = { ...test, ...test.incognito };
  const started = Date.now();
  const t = testContext(session, id, stub);
  const done = (status, detail = "") => ({
    tool: test.tool, case: test.name, group: test.group, status, ms: Date.now() - started, detail: oneLine(detail),
  });
  const limitation = session.browser === "firefox" ? test.firefox?.error : undefined;
  const notThere = options.incognito && (typeof test.notThere === "function" ? test.notThere(session.browser) : test.notThere);
  if (notThere) return done("limitation", notThere);
  try {
    const page = t.page(t.key);
    if (test.page) {
      const { error } = await session.mcp.call("navigate", { url: t.url(test.page) });
      if (error !== undefined) throw new Error(`setup: navigate: ${error}`);
      await loaded(page);
    }
    await test.setup?.(t, page);
    const args = typeof test.args === "function" ? await test.args(t, page) : test.args;
    const result = test.run ? await test.run(t, page) : await t.call(test.tool, args, { timeout: test.timeout });
    if (options.verbose) console.log(`--- ${test.tool} | ${test.name}\n${result?.text?.slice(0, 1500)}\n… ${result?.text?.slice(-200)} (${result?.text?.length})`);
    const error = result?.error === undefined ? undefined : typeof result.error === "string" ? result.error : JSON.stringify(result.error);
    if (limitation) {
      if (error !== undefined && limitation.test(error)) return done("limitation", error);
      return done("fail", `expected the limitation ${limitation}, got: ${error ?? result?.text}`);
    }
    if (options.incognito && test.refused && !limitation) {
      if (error === undefined || !test.refused.test(error)) return done("fail", `expected the refusal ${test.refused}, got: ${error ?? result?.text}`);
      return done("refused", error);
    }
    if (error !== undefined && !test.expectsError) return done("fail", `${test.tool}: ${error}`);
    await test.check(result, page, t);
    return done("pass");
  } catch (error) {
    if (error.limitation) return done("limitation", error.message); // a fault of the browser itself
    return { ...done("fail", error.message), hung: error instanceof ToolTimeout || /no answer in|browser exited/.test(error.message) };
  } finally {
    for (const step of [() => test.cleanup?.(t), ...t.undone.reverse()]) {
      try {
        await step();
      } catch (_) {}
    }
  }
}

// A lane is a list of cases that share a session. A hung call can leave the page
// or the bridge stuck, so what comes after it gets a new session.
async function runLane(lane, extensionSource, report, failedBefore) {
  let session;
  let broken = 0; // sessions in a row that did not start

  async function attempt(test) {
    const started = Date.now();
    try {
      if (broken >= 2) throw new Error("the last two did not start either");
      session ??= await openSession(options.browser, extensionSource, test);
      broken = 0;
    } catch (error) {
      broken++;
      return { tool: test.tool, case: test.name, group: test.group, status: "fail", ms: Date.now() - started, detail: oneLine(`no session: ${error.message}`) };
    }
    report.version ??= session.driver.version;
    const row = options.noop ? await runNoop(test, session) : await runCase(test, session, cases.indexOf(test));
    if (row.hung) {
      if (options.verbose) console.log(`--- server log: ${session.serverLog(25)}`);
      await session.close();
      session = undefined;
    }
    return row;
  }

  try {
    for (const test of lane) {
      const failed = failedBefore.has(keyOf({ tool: test.tool, case: test.name }));
      report(await runWithSecondTry(() => attempt(test), { failedBefore: failed || options.noop }));
    }
    if (options.incognito && session) {
      const found = await leftBehind(session).catch((error) => [error.message]);
      report({ tool: "(nothing saved)", case: lane[0].alone ? keyOf({ tool: lane[0].tool, case: lane[0].name }) : lane[0].group, group: lane[0].group, status: found.length ? "fail" : "pass", ms: 0, detail: found.join(" || ").slice(0, 1500) });
    }
  } finally {
    await session?.close();
  }
}

// The case with replies of a tool that did nothing. For a case that wants an
// error, one is an unrelated error. "pass" here means the check is worthless.
async function runNoop(test, session) {
  const replies = [{ ok: true, success: true }, ...(test.expectsError ? [{ error: "Something else went wrong" }] : [])];
  let row;
  for (const reply of replies) {
    row = await runCase(test, session, cases.indexOf(test), { tool: test.tool, reply });
    if (row.status !== "fail") break;
  }
  return row;
}

// The names the server itself offers: tools/list, plus what only use_tool lists.
async function toolNames() {
  const dir = tempDir("autodom-e2e-tools-");
  mkdirSync(join(dir, "tmp"));
  const list = async (env) => {
    const mcp = new McpClient({ port: await freePort(), home: dir, log: join(dir, "server.log"), env, onSpawn: track });
    try {
      await mcp.init();
      const listed = (await mcp.listTools()).map((tool) => tool.name);
      const { text } = readResult(await mcp.request("tools/call", { name: "use_tool", arguments: {} }));
      return [...listed, ...[...text.matchAll(/^([a-z][a-z0-9_]+): /gm)].map((m) => m[1])];
    } finally {
      await mcp.close();
    }
  };
  // The lean list and its use_tool index are what a client gets by default.
  const names = await Promise.all([list({}), list({ AUTODOM_TOOLS: "lean", AUTODOM_PLAYWRIGHT_COMPAT: "0" })]);
  removeDir(dir);
  return [...new Set(names.flat())];
}

// Works on cases and on the rows of an earlier run.
const isSelected = ({ tool, name, group, case: title = name }) =>
  (!options.group || options.group.split(",").includes(group)) && (!options.case || `${tool} ${title}`.includes(options.case));

function select() {
  const groups = options.group?.split(",");
  for (const group of groups || []) if (!GROUPS.includes(group)) usage(`no group "${group}" (${GROUPS.join(", ")})`);
  return cases.filter((test) => isSelected(test) && (!test.browsers || test.browsers.includes(options.browser)));
}

function toLanes(selected) {
  const lanes = new Map();
  for (const test of selected) {
    const key = test.alone ? `${test.group}/${test.tool}/${test.name}` : test.group;
    lanes.set(key, [...(lanes.get(key) || []), test]);
  }
  // Longest first, so no slow lane is left to run by itself at the end.
  return [...lanes.values()].sort((a, b) => Number(b[0].alone || 0) - Number(a[0].alone || 0) || b.length - a.length);
}

async function main() {
  if (!DRIVERS[options.browser]) usage("--browser chrome|firefox is required");
  const selected = select();
  if (!selected.length) usage("no case matches");
  if (options.list) {
    for (const test of selected) console.log(`${test.group.padEnd(11)} ${test.tool} | ${test.name}`);
    return;
  }

  const covered = new Set(cases.map((test) => test.tool));
  const missing = (await toolNames()).filter((name) => !covered.has(name));
  if (missing.length) {
    console.error(`No case for: ${missing.join(", ")}`);
    process.exitCode = 1;
  }

  const before = options.compare ? JSON.parse(readFileSync(options.compare, "utf8")) : [];
  const failedBefore = new Set(before.filter((row) => row.status === "fail").map(keyOf));

  const work = tempDir("autodom-e2e-build-");
  const extensionSource = options["extension-dir"] ? resolve(options["extension-dir"]) : buildExtensions(work)[options.browser];

  const rows = [];
  const report = (row) => {
    rows.push(row);
    console.log(`${row.status.toUpperCase().padEnd(10)} ${String(row.ms).padStart(6)} ms  ${row.tool} | ${row.case}${row.detail && `\n             ${row.detail}`}`);
  };
  const queue = toLanes(selected);
  const jobs = Number(options.jobs) || Math.max(2, Math.floor(availableParallelism() / 3));
  await Promise.all(
    Array.from({ length: Math.min(jobs, queue.length) }, async () => {
      while (queue.length) await runLane(queue.shift(), extensionSource, report, failedBefore);
    }),
  );
  removeDir(work);

  if (options.noop) {
    const worthless = rows.filter((row) => row.status !== "fail");
    console.log(`\n${worthless.length} of ${rows.length} cases pass with a tool that does nothing${worthless.map((row) => `\n  ${keyOf(row)}`).join("")}`);
    if (worthless.length) process.exitCode = 1;
    return;
  }

  // The order of the cases, not of the lanes, so two runs can be diffed.
  const order = new Map(cases.map((test, i) => [`${test.tool} | ${test.name}`, i]));
  rows.sort((a, b) => order.get(keyOf(a)) - order.get(keyOf(b)));
  const part = [options.incognito && "incognito", options.group?.replaceAll(",", "-"), options.case && "case"].filter(Boolean).map((name) => `-${name}`).join("");
  const out = join(ROOT, "dist", "e2e", `${options.browser}${part}.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(rows, null, 1) + "\n");

  const count = (status) => rows.filter((row) => row.status === status).length;
  console.log(`\n${report.version}: ${count("pass")} pass, ${count("limitation")} limitation, ${options.incognito ? `${count("refused")} refused on purpose, ` : ""}${count("fail")} fail, of ${rows.length}. ${out}`);
  const unstable = rows.filter(isUnstable);
  if (unstable.length) console.log(`Unstable (hung, then passed; counted as fail): ${unstable.length}: ${unstable.map(keyOf).join("; ")}`);
  let bad = count("fail");
  if (options.compare) {
    const { worse, lines } = compareRuns(before, rows, isSelected);
    for (const line of lines) console.log(line);
    console.log(`Compared with ${options.compare}: ${worse} worse`);
    bad = worse;
  }
  if (bad) process.exitCode = 1;
}

await main();
process.exit();
