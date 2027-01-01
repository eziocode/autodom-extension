// The unsigned Firefox modes of `autodom setup` with a real Firefox, in throwaway profiles, a throwaway
// home and a throwaway copy of the clone:
//
//   node tests/e2e/firefox-modes.mjs
//
// dev: a temporary add-on loads, links by the helper that setup registered, and a tool works.
// dev-persistent, when FIREFOX_ESR_BIN names a Firefox ESR, Developer Edition or Nightly: setup makes the
// profile, `autodom firefox` opens it, a tool works, and the add-on is still there after a restart.
// No signed add-on is used anywhere, and nothing is asked of another computer (no-network.mjs).
import box from "../helpers/isolate.cjs"; // first: own home, temp and data folders
import { file as noNetwork } from "../helpers/no-network.mjs";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import net from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FIREFOX_ID } from "../../scripts/firefox-manifest.mjs";
import { copyForPort } from "./extension.mjs";
import * as firefox from "./firefox.mjs";
import { freePort, McpClient } from "./mcp-client.mjs";
import { removeDir, tempDir, track } from "./processes.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const RELEASE = process.env.FIREFOX_BIN || { darwin: "/Applications/Firefox.app/Contents/MacOS/firefox", linux: "/usr/bin/firefox" }[process.platform];
const ESR = process.env.FIREFOX_ESR_BIN;
const dir = realpathSync(tempDir("autodom-modes-"));
const port = await freePort();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The clone, with the test's port in place of AutoDOM's own: an add-on made from it cannot link to a real bridge.
const clone = join(dir, "clone");
mkdirSync(clone);
copyForPort(join(REPO, "extension"), join(clone, "extension"), port);
for (const d of ["scripts", "server"]) cpSync(join(REPO, d), join(clone, d), { recursive: true, filter: (f) => !f.includes("node_modules") });
symlinkSync(join(REPO, "server", "node_modules"), join(clone, "server", "node_modules"));

// Nothing may open a window or use the clipboard.
const bin = join(dir, "bin");
mkdirSync(bin);
for (const name of ["open", "pbcopy", "xdg-open"]) {
  writeFileSync(join(bin, name), `#!/bin/sh\necho "$0 $*" >> "${join(dir, "opened.log")}"\n`);
  chmodSync(join(bin, name), 0o755);
}

let failed = 0;
let skipped = 0;
const skip = (text) => (skipped++, console.log(`SKIP ${text}`));
const say = (what, ok, detail) => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${what}${ok ? "" : `\n${detail ?? ""}`}`);
};

const page = createServer((_req, res) => res.writeHead(200, { "Content-Type": "text/html" }).end("<title>t</title><p>the page of the test</p>"));
await new Promise((r) => page.listen(0, "127.0.0.1", r));
const address = `http://127.0.0.1:${page.address().port}/`;

// One computer: a home, a server, and the command in it.
async function computer(name, program) {
  const home = join(dir, name);
  mkdirSync(join(home, "tmp"), { recursive: true });
  const env = {
    PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, CFFIXED_USER_HOME: home, TMPDIR: join(home, "tmp"), AUTODOM_HOME: join(home, ".autodom"),
    AUTODOM_TEST_ROOT: home, AUTODOM_BROKER_ORPHAN_EXIT_MS: "10000", AUTODOM_SERVER_SELF_UPDATE: "0", AUTODOM_AUTO_RESTART: "0",
    FIREFOX_BIN: program, MOZ_HEADLESS: "1", MOZ_MARIONETTE: "1", MOZ_CRASHREPORTER_DISABLE: "1", NODE_OPTIONS: `--import "${pathToFileURL(noNetwork).href}"`,
  };
  const cli = (...argv) => {
    const r = spawnSync(process.execPath, [join(clone, "server", "setup", "cli.js"), ...argv, ...(["--uninstall", "--firefox"].includes(argv[0]) ? [] : ["--port", String(port)])], { env, cwd: home, encoding: "utf8", timeout: 60000 });
    return { code: r.status, text: r.stdout + r.stderr };
  };
  const mcp = new McpClient({ port, home, log: join(dir, `${name}.log`), onSpawn: track, server: join(clone, "server", "index.js") });
  await mcp.init();
  const status = async (want) => {
    let r;
    for (const end = Date.now() + 45000; Date.now() < end; await sleep(500)) if (want.test((r = cli("--status")).text)) return { ok: true, ...r };
    return { ok: false, ...r };
  };
  const tool = async () => {
    await mcp.waitForExtension(45000);
    await mcp.call("navigate", { url: address });
    return (await mcp.call("extract_text", {})).text;
  };
  return { home, cli, mcp, status, tool };
}
const working = /the page of the test/;
const open = [];

async function dev() {
  const c = await computer("release", RELEASE);
  open.push(c.mcp);
  const no = c.cli("--browsers", "firefox", "--firefox-mode", "dev-persistent", "--yes", "--no-wait");
  say("Firefox Release: dev-persistent is refused, with the reason", no.code === 3 && /keeps no unsigned add-on/.test(no.text), no.text);
  const set = c.cli("--browsers", "firefox", "--firefox-mode", "dev", "--yes", "--no-wait");
  say("dev: setup registers the helper and says how to load the add-on, and until when it stays", set.code === 2 && /Load Temporary Add-on[\s\S]*removed when Firefox restarts/.test(set.text) && !/✗/.test(set.text), set.text);
  const built = spawnSync(process.execPath, [join(clone, "scripts", "build-extensions.mjs")], { encoding: "utf8" });
  say("the add-on is built from the clone", built.status === 0, built.stderr);
  const fox = await firefox.launch({ extensionDir: join(clone, "dist", "firefox"), addonId: FIREFOX_ID, home: c.home, helper: "there", binary: RELEASE });
  open.push(fox);
  const text = await c.tool();
  say(`dev: in ${fox.version} the add-on loads, the helper links it, and a tool works`, working.test(text), text);
  const look = await c.status(/✓ Firefox: linked, as a temporary add-on/);
  say("dev: status says temporary", look.ok, look.text);
}

// The processes of the Firefox with this profile. It was started by the command, not by this test.
const processes = (profile) => spawnSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 1 << 26 }).stdout.split("\n").filter((l) => l.includes(`--profile ${profile}`) && !l.includes("-contentproc")).map((l) => parseInt(l, 10));
// As a user quits it, by Marionette's command, so that Firefox saves what it has to. What is left is killed.
async function quit(profile, marionette) {
  const socket = processes(profile).length && net.connect(marionette, "127.0.0.1");
  if (socket) {
    socket.on("error", () => {});
    const packet = (o) => ((text) => `${Buffer.byteLength(text)}:${text}`)(JSON.stringify(o));
    socket.write(packet([0, 1, "WebDriver:NewSession", {}]) + packet([0, 2, "Marionette:Quit", { flags: ["eAttemptQuit"] }]));
    for (let i = 0; i < 40 && processes(profile).length; i++) await sleep(250);
    socket.destroy();
  }
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    for (const pid of processes(profile)) process.kill(pid, signal);
    for (let i = 0; i < 40 && processes(profile).length; i++) await sleep(250);
  }
}

async function devPersistent() {
  const c = await computer("esr", ESR);
  open.push(c.mcp);
  const set = c.cli("--browsers", "firefox", "--firefox-mode", "dev-persistent", "--yes", "--no-wait");
  const profile = join(c.home, ".autodom", "firefox-dev", "profile");
  say("dev-persistent: setup makes the profile", set.code === 2 && existsSync(join(profile, "user.js")) && !/✗/.test(set.text), set.text);
  const marionette = await freePort();
  open.push({ close: () => quit(profile, marionette) });
  // For this test only: nothing leaves the computer.
  const closed = { "marionette.port": marionette, "network.proxy.type": 1, "network.proxy.http": "127.0.0.1", "network.proxy.http_port": 9, "network.proxy.ssl": "127.0.0.1", "network.proxy.ssl_port": 9, "network.proxy.no_proxies_on": "localhost, 127.0.0.1" };
  writeFileSync(join(profile, "prefs.js"), Object.entries(closed).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});\n`).join(""));
  for (const [when, kept] of [["first start", false], ["after a restart", true]]) {
    const start = c.cli("--firefox");
    say(`dev-persistent, ${when}: autodom firefox opens it`, start.code === 0, start.text);
    const text = await c.tool().catch((err) => err.message);
    say(`dev-persistent, ${when}: the add-on ${kept ? "is still there" : "loads without a click"}, and a tool works`, working.test(text), text);
    const look = await c.status(/✓ Firefox: linked, and installed for good: unsigned, in the dev profile/);
    say(`dev-persistent, ${when}: status says unsigned, in the dev profile`, look.ok, look.text);
    await quit(profile, marionette);
    c.mcp.forgetSession();
  }
  const entry = JSON.parse(readFileSync(join(profile, "extensions.json"), "utf8")).addons.find((a) => a.id === FIREFOX_ID);
  say(`Firefox notes it as unsigned (signedState ${entry?.signedState})`, entry?.signedState === 0 || entry?.signedState == null, JSON.stringify(entry));
  const lists = ["Library/Application Support/Firefox/profiles.ini", ".mozilla/firefox/profiles.ini"].map((f) => join(c.home, f)).filter((f) => existsSync(f) && readFileSync(f, "utf8").includes("firefox-dev"));
  say("Firefox's list of profiles does not know it", lists.length === 0, lists.join());
  const gone = c.cli("--uninstall", "--browsers", "firefox", "--yes");
  say("uninstall says so and takes the profile away", gone.code === 0 && /deletes the whole folder/.test(gone.text) && !existsSync(dirname(profile)), gone.text);
}

const closeAll = async () => {
  for (const o of open.splice(0).reverse()) await o.close().catch(() => {});
};
try {
  if (existsSync(RELEASE)) await dev();
  else skip(`dev: there is no Firefox at ${RELEASE}`);
  await closeAll();
  if (ESR) await devPersistent();
  else skip("dev-persistent: FIREFOX_ESR_BIN names no Firefox");
  say("nothing else was opened", !existsSync(join(dir, "opened.log")));
  say("everything stayed in the folder of the test", dir.startsWith(box.root), dir);
} catch (err) {
  say(err.stack, false);
} finally {
  await closeAll();
  page.close();
  removeDir(dir);
}
console.log(`${failed} failed, ${skipped} of 2 modes skipped`);
process.exit(failed ? 1 : 0);
