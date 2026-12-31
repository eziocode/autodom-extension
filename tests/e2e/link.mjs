// Does a real browser link to its own AutoDOM server, and to no other?
//
//   node tests/e2e/link.mjs [--only <check>] [--released <dir>]
//
// Checks: links, no-helper, another-user, and with --released, a checkout of another version (git
// archive v8.6.2 | tar -x -C <dir>), one from before the proof: older-server, older-extension,
// reloads-into-new; one that proves itself (9.0.0 and later): released-server, released-extension.
// The native helper is registered in each throwaway profile only.
import "../helpers/isolate.cjs"; // first: own home, temp and data folders
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import * as chrome from "./chrome.mjs";
import { copyForPort } from "./extension.mjs";
import { freePort, McpClient } from "./mcp-client.mjs";
import { removeDir, tempDir, track } from "./processes.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const { values: options } = parseArgs({ options: { only: { type: "string" }, released: { type: "string" } } });
const released = options.released && resolve(options.released);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms, what) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    const v = await fn().catch(() => null);
    if (v) return v;
  }
  throw new Error(`never came: ${what}`);
};

async function setup() {
  const dir = tempDir("autodom-link-");
  const port = await freePort();
  const homes = (name) => {
    const home = join(dir, name);
    mkdirSync(join(home, "tmp"), { recursive: true });
    return home;
  };
  const home = homes("home");
  const open = [];
  const t = {
    dir,
    port,
    home,
    homes,
    helper: { serverDir: join(ROOT, "server"), home, tmp: join(home, "tmp") },
    async server({ from = ROOT, at = home } = {}) {
      const mcp = new McpClient({ port, home: at, log: join(dir, "server.log"), onSpawn: track, server: join(from, "server", "index.js") });
      await mcp.init();
      open.push(mcp);
      return mcp;
    },
    extension: (from = ROOT) => copyForPort(join(from, "extension"), join(dir, "extension"), port),
    async browser(o) {
      const b = await chrome.launch(o);
      open.push(b);
      return b;
    },
    status: (b) => b.worker("_linkStatusNow()"),
    // Every server's own log: the test's, and one that the helper started.
    log: () =>
      [join(dir, "server.log"), ...readdirSync(join(home, "tmp")).filter((f) => f.startsWith("autodom-bridge-only-")).map((f) => join(home, "tmp", f))]
        .map((f) => readFileSync(f, "utf8"))
        .join("\n"),
    async end() {
      for (const o of open.reverse()) await o.close().catch(() => {});
      await removeDir(dir);
    },
  };
  return t;
}
const linkedTo = async (mcp) => {
  const { json } = await mcp.call("autodom_diagnostics");
  return Boolean(json?.extension && !json.extension.error);
};
const neverLinks = async (mcp, ms) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) if (await linkedTo(mcp)) return false;
  return true;
};

const CHECKS = {
  async links(t, say) {
    const mcp = await t.server();
    const b = await t.browser({ extensionDir: t.extension(), helper: t.helper });
    await mcp.waitForExtension();
    say("the browser links to its own server", true);
    say("and tools run", /tabs/i.test((await mcp.call("list_tabs", { all: true })).text), "");
    await mcp.close();
    const t0 = Date.now();
    const again = await t.server();
    await again.waitForExtension();
    say(`a new server, with a new token: linked again by itself (${Date.now() - t0} ms)`, true);
    const env = { PATH: process.env.PATH, HOME: t.home, TMPDIR: join(t.home, "tmp") };
    const said = execFileSync(process.execPath, [join(ROOT, "server", "setup", "cli.js"), "--revoke"], { env, encoding: "utf8" });
    say("autodom revoke closes the link", /1 browser/.test(said), said);
    await again.waitForExtension();
    say("and the browser is back by itself", true);
    const ms = await b.worker(`(async () => { const t = []; for (let i = 0; i < 6; i++) { ws.close(); await new Promise((r) => setTimeout(r, 20)); const s = performance.now(); connectWebSocket(${t.port}); while (!isConnected) await new Promise((r) => setTimeout(r, 2)); t.push(performance.now() - s); await new Promise((r) => setTimeout(r, 100)); } return t.sort((a, b) => a - b).map(Math.round); })()`);
    say(`time for one link: median ${ms[3]} ms, slowest ${ms[5]} ms`, ms[3] < 2000, ms);
  },
  async "no-helper"(t, say) {
    const mcp = await t.server();
    const b = await t.browser({ extensionDir: t.extension() });
    say("without the helper: no link", await neverLinks(mcp, 4000));
    const st = await t.status(b);
    say("and the status says what to do", st.word === "Set up AutoDOM" && /autodom setup/.test(st.detail), st);
  },
  async "another-user"(t, say) {
    // Its token lies where this browser's helper does not look, as for another user of the machine.
    const mcp = await t.server({ at: t.homes("someone-else") });
    const b = await t.browser({ extensionDir: t.extension(), helper: t.helper });
    say("somebody else's server on the port: no link", await neverLinks(mcp, 4000));
    const st = await until(async () => ((s) => s.word === "Problem" && s)(await t.status(b)), 25000, "a problem in the status");
    say("and the status names the port", st.detail.includes(String(t.port)) && /not your AutoDOM server/.test(st.detail), st);
    await mcp.close();
    const mine = await t.server();
    await mine.waitForExtension(45000);
    say("its own server afterwards: linked", (await t.status(b)).word !== "Problem", await t.status(b));
  },
  async "older-server"(t, say) {
    const mcp = await t.server({ from: released });
    const b = await t.browser({ extensionDir: t.extension(), helper: t.helper });
    say("a server from before the proof: no link", await neverLinks(mcp, 5000));
    const st = await until(async () => ((s) => /\(\d+\.\d+\.\d+\) is older/.test(s.detail) && s)(await t.status(b)), 8000, "its version in the status");
    say("and the status says that it is older", st.word === "Problem", st);
    const r = await b.worker(`_startBridgeSelfUpdate("test")`);
    say("it can be told to update", r.ok === true, r);
    const result = await until(() => b.worker(`chrome.storage.local.get(null).then((s) => Object.values(s).find((v) => v?.state === "failed" || v?.state === "complete") || null)`), 10000, "its answer");
    say("and answers", /disabled|fail|network|fetch|update/i.test(JSON.stringify(result)), result);
    await mcp.close();
    const next = await t.server();
    await next.waitForExtension(45000);
    say("after the update: linked by itself", true);
  },
  async "released-server"(t, say) {
    const mcp = await t.server({ from: released });
    await t.browser({ extensionDir: t.extension(), helper: t.helper });
    await mcp.waitForExtension();
    say("a released server that proves itself: linked", /tabs/i.test((await mcp.call("list_tabs", { all: true })).text));
  },
  async "released-extension"(t, say) {
    const mcp = await t.server();
    await t.browser({ extensionDir: t.extension(released), helper: t.helper });
    await mcp.waitForExtension();
    say("a released extension that proves itself: linked", /tabs/i.test((await mcp.call("list_tabs", { all: true })).text));
  },
  async "older-extension"(t, say) {
    const mcp = await t.server();
    const b = await t.browser({ extensionDir: t.extension(released), helper: t.helper });
    await b.developerMode();
    say("an extension from before the proof: no link", await neverLinks(mcp, 9000));
    const told = t.log().split("the extension is older than the server").length - 1;
    say("it reloads once, not in a loop", told >= 1 && told <= 3, { told });
  },
  async "reloads-into-new"(t, say) {
    // As after an update: new files on disk, the old code still running in the browser.
    const dir = t.extension(released);
    const b = await t.browser({ extensionDir: dir, helper: t.helper });
    await b.developerMode();
    await sleep(1000);
    const fresh = copyForPort(join(ROOT, "extension"), join(t.dir, "fresh"), t.port);
    cpSync(fresh, dir, { recursive: true });
    const mcp = await t.server();
    await mcp.waitForExtension(45000);
    say("an old extension whose files are new reloads itself and links", true);
  },
};

const BEFORE_THE_PROOF = new Set(["older-server", "older-extension", "reloads-into-new"]);
const WITH_THE_PROOF = new Set(["released-server", "released-extension"]);
const provesItself = released && existsSync(join(released, "server", "link-auth.js"));
const fits = (n) => (BEFORE_THE_PROOF.has(n) ? released && !provesItself : WITH_THE_PROOF.has(n) ? provesItself : true);
const names = Object.keys(CHECKS).filter((n) => (options.only ? n === options.only : fits(n)));
if (!names.length) throw new Error(`no check named ${options.only}`);
let failed = 0;
for (const name of names) {
  const t = await setup();
  const say = (what, ok, detail) => {
    if (!ok) failed += 1;
    console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${what}${ok ? "" : ` ${JSON.stringify(detail) ?? ""}`}`);
  };
  try {
    await CHECKS[name](t, say);
  } catch (err) {
    say(err.message, false);
  } finally {
    await t.end();
  }
}
process.exit(failed ? 1 : 0);
