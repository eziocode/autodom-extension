// The npm launcher end to end: build the package, install it globally into a throwaway prefix,
// and run the installed `autodom` command.
//
//   1. `npm install -g --prefix <t>/prefix <t>/pkg` → the bin exists; the postinstall copied the
//      server into AUTODOM_APP_DIR and registered the helper nowhere: setup asks for which browsers.
//   2. `autodom --version` prints the launcher and app versions.
//   3. `autodom --port P` serves a tools/call through a fake browser; stdout carries only
//      JSON-RPC lines; the running server is <AUTODOM_APP_DIR>/server/index.js, and no server
//      process has its current folder inside <AUTODOM_APP_DIR>/server (read with /proc or lsof).
//   4. A deleted extension folder is put back by the next start.
//   5. A helper registration whose folder no longer exists is repaired to <AUTODOM_APP_DIR>/server.
//   6. A registration for another folder that still exists (a clone) is left alone.
//   7. `autodom setup --no-wait --browser none` prints the steps and the extension folder's path.
//   8. `autodom setup --browser none` waits, and ends when a fake browser links: "Linked: Chrome".
//   9. An old entry in HOME's `.cursor/mcp.json` and no terminal: `autodom setup --no-wait` names
//      it and leaves the file's bytes as they were.
//  10. `autodom setup --clients codex --yes`, `status` and `uninstall`; an unknown command exits 3.
//  11. `autodom setup` that ends after it made the AutoDOM folder says that it made it.
//
// Nothing outside one temporary folder is written: HOME, the app folder, the data folder, the
// helper's home, the browser folders, TMPDIR (the bridge lock), the npm prefix, cache and
// userconfig all point inside it, and it is removed at exit. The variables that move IDE config
// folders (APPDATA, XDG_CONFIG_HOME, JETBRAINS_CONFIG_DIR) are removed, so setup reads only
// HOME's. `npm install` needs network for the
// package's dependencies, as CI's `npm ci` does. `autodom setup` runs with a PATH holding only
// `node`, so no file manager, clipboard tool or browser can be started.
// AUTODOM_TEST_SHOW_OUTPUT=1 prints what `autodom setup` printed in check 8.
require("../../tests/helpers/isolate.cjs"); // first: own home, temp and data folders
const cp = require("child_process");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const { linkBrowser } = require("../../tests/helpers/link.cjs");

const PORT = 19921;
const REPO = path.resolve(__dirname, "..", "..");
// realpath: the broker names itself by its resolved path (/private/var on macOS, not /var).
const T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "autodom-npm-launcher-")));
const D = {
  home: path.join(T, "home"),
  app: path.join(T, "AutoDOM"),
  data: path.join(T, "data"),
  nativeHome: path.join(T, "native-host"),
  browser: path.join(T, "browser"),
  tmp: path.join(T, "tmp"),
  pkg: path.join(T, "pkg"),
  prefix: path.join(T, "prefix"),
  npmCache: path.join(T, "npm-cache"),
};
for (const k of ["home", "browser", "tmp", "prefix"]) fs.mkdirSync(D[k], { recursive: true });
const APP_INDEX = path.join(D.app, "server", "index.js");
const BIN = path.join(D.prefix, "bin", "autodom");
const LOCK = path.join(D.tmp, `autodom-bridge-${PORT}.json`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ENV = { ...process.env, AUTODOM_SESSIONS: "single" };
for (const k of Object.keys(ENV)) if (/^npm_/i.test(k)) delete ENV[k]; // nothing from an outer npm run
delete ENV.AUTODOM_BROKER;
delete ENV.AUTODOM_SKIP_POSTINSTALL;
for (const k of ["APPDATA", "XDG_CONFIG_HOME", "JETBRAINS_CONFIG_DIR"]) delete ENV[k];
Object.assign(ENV, {
  HOME: D.home,
  USERPROFILE: D.home,
  TMPDIR: D.tmp,
  AUTODOM_TEST_ROOT: T, // the helper's installer refuses any place outside it
  AUTODOM_APP_DIR: D.app,
  AUTODOM_HOME: D.data,
  AUTODOM_NATIVE_HOST_HOME: D.nativeHome,
  AUTODOM_BROWSER_DIRS: D.browser,
  AUTODOM_AUTO_RESTART: "0",
  AUTODOM_SERVER_SELF_UPDATE: "0",
  AUTODOM_INACTIVITY_TIMEOUT: "0",
  npm_config_cache: D.npmCache,
  npm_config_userconfig: path.join(T, "npmrc"),
});

// `autodom setup` gets a PATH with only `node` on it: `open`, `explorer`, `xdg-open`, `pbcopy`,
// `clip`, `wl-copy`, `xclip` and every browser are missing, so the real desktop is never touched.
const MIN_BIN = path.join(T, "min-bin");
fs.mkdirSync(MIN_BIN);
fs.symlinkSync(process.execPath, path.join(MIN_BIN, "node"));
const SETUP_ENV = { ...ENV, PATH: MIN_BIN };

const launchers = [];
const sockets = [];

// Processes running <app>/server/index.js (workers and the broker): all started by this test,
// since the path is inside its own temporary folder.
function appProcesses() {
  const out = cp.execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
  return out
    .split("\n")
    .filter((l) => l.includes(APP_INDEX))
    .map((l) => Number.parseInt(l.trim(), 10))
    .filter(Boolean);
}

// A process's current folder: a path, null when the process is gone, undefined when this system
// offers neither /proc/<pid>/cwd nor lsof.
function processCwd(pid) {
  try {
    return fs.realpathSync(fs.readlinkSync(`/proc/${pid}/cwd`));
  } catch (_) {}
  let out;
  try {
    out = cp.execFileSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { encoding: "utf8" });
  } catch (err) {
    if (err && err.code === "ENOENT") return undefined;
    return alive(pid) ? undefined : null;
  }
  const line = out.split("\n").find((l) => l.startsWith("n"));
  if (!line) return null;
  try {
    return fs.realpathSync(line.slice(1));
  } catch (_) {
    return line.slice(1);
  }
}

let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  for (const ws of sockets) {
    try {
      ws.terminate();
    } catch (_) {}
  }
  for (const l of launchers) {
    try {
      l.proc.kill("SIGTERM");
    } catch (_) {}
  }
  let pids = [];
  try {
    pids = appProcesses();
  } catch (_) {}
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch (_) {}
  }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && pids.some(alive)) cp.execFileSync("sleep", ["0.1"]);
  for (const pid of pids.filter(alive)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (_) {}
  }
  fs.rmSync(T, { recursive: true, force: true });
}
process.on("exit", cleanup);

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (_) {
    return false;
  }
}
function fail(msg) {
  console.error("FAIL:", msg);
  cleanup();
  process.exit(1);
}
function ok(n, msg) {
  console.log(`ok ${n} — ${msg}`);
}

async function waitFor(pred, ms, what) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function portInUse(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, "127.0.0.1");
    s.once("connect", () => {
      s.destroy();
      resolve(true);
    });
    s.once("error", () => resolve(false));
  });
}

function startLauncher(name) {
  const p = cp.spawn(BIN, ["--port", String(PORT)], { stdio: ["pipe", "pipe", "pipe"], env: ENV });
  const l = { name, proc: p, buf: "", err: "" };
  p.stdout.on("data", (d) => (l.buf += d.toString()));
  p.stderr.on("data", (d) => (l.err += d.toString()));
  launchers.push(l);
  return l;
}

let rpcId = 100;
async function call(l, tool = "list_tabs", timeoutMs = 30000) {
  const id = ++rpcId;
  l.proc.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: tool,
        arguments: {},
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: l.name, version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }) + "\n",
  );
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const line of l.buf.split("\n")) {
      if (!line.includes(`"id":${id}`)) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id === id) return msg;
      } catch (_) {}
    }
    await sleep(50);
  }
  throw new Error(`${l.name}: no response to ${tool} (id ${id})\n${l.err.split("\n").slice(-15).join("\n")}`);
}

// A fake browser: links with the extension's Origin and answers every TOOL_CALL with its name.
async function fakeBrowser(name) {
  const ws = await linkBrowser(PORT, { token: JSON.parse(fs.readFileSync(LOCK, "utf8")).token });
  sockets.push(ws);
  const fb = { name, ws, seen: [] };
  ws.on("message", (data) => {
    let frames;
    try {
      const raw = data.toString();
      frames = raw.charCodeAt(0) === 91 ? JSON.parse(raw) : [JSON.parse(raw)];
    } catch (_) {
      return;
    }
    for (const m of frames) {
      if (!m) continue;
      fb.seen.push(m);
      if (m.type === "TOOL_CALL") {
        ws.send(JSON.stringify({ type: "TOOL_RESULT", id: m.id, result: { from: name } }));
      }
    }
  });
  ws.send(JSON.stringify({ type: "KEEPALIVE", instanceId: `inst-${name}`, browser: { name: "Chrome", hasWindow: true } }));
  return fb;
}

const answeredBy = (resp, name) => !resp.error && JSON.stringify(resp.result ?? "").includes(name);

function onlyJsonRpc(l) {
  const lines = l.buf.split("\n").filter((x) => x.trim() !== "");
  for (const line of lines) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (_) {
      return `not JSON: ${line.slice(0, 200)}`;
    }
    if (!msg || msg.jsonrpc !== "2.0") return `not JSON-RPC: ${line.slice(0, 200)}`;
  }
  return null;
}

// The helper registration module, from the installed app (ESM, so imported by file URL).
let nativeHostModule = null;
async function nativeHost() {
  if (!nativeHostModule) {
    nativeHostModule = await import(pathToFileURL(path.join(D.app, "server", "native-host-install.js")).href);
  }
  return nativeHostModule;
}
async function registeredServerDir() {
  const reg = (await nativeHost()).readNativeHostRegistration({ env: ENV });
  return reg ? reg.serverDir : null;
}

// `autodom setup <args>` with the node-only PATH. Resolves { code, out, err } when it exits.
function startSetup(args, timeoutMs = 60000) {
  const p = cp.spawn(BIN, ["setup", ...args], { stdio: ["ignore", "pipe", "pipe"], env: SETUP_ENV });
  const s = { proc: p, out: "", err: "" };
  launchers.push(s);
  p.stdout.on("data", (d) => (s.out += d.toString()));
  p.stderr.on("data", (d) => (s.err += d.toString()));
  s.done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`autodom setup did not exit\n${s.out}\n${s.err}`)), timeoutMs);
    p.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, out: s.out, err: s.err });
    });
  });
  return s;
}

// The labels of the browsers the bridge on PORT lists, asked the way `autodom setup` asks
// (the installed app's bridge-client.js, with the token from this test's lock file).
async function linkedLabels() {
  const { queryBridgeStatus } = await import(pathToFileURL(path.join(D.app, "server", "bridge-client.js")).href);
  const lock = JSON.parse(fs.readFileSync(LOCK, "utf8"));
  const status = await queryBridgeStatus(PORT, lock.token);
  return status ? (status.browsers || []).map((b) => b.label) : null;
}

async function main() {
  if (await portInUse(PORT)) return fail(`port ${PORT} is already in use; stop whatever holds it first`);

  // 1 ── build and install the package into a throwaway global prefix
  // --allow-dirty: this test runs the working tree, edits included (the guard has unit tests).
  const builder = path.join(REPO, "scripts", "build-npm-package.mjs");
  cp.execFileSync(process.execPath, [builder, "--allow-dirty", "--out", D.pkg], {
    cwd: REPO,
    env: ENV,
    stdio: "pipe",
  });
  const install = cp.spawnSync(
    "npm",
    ["install", "-g", "--prefix", D.prefix, "--install-links", "--no-audit", "--no-fund", D.pkg],
    { cwd: T, env: ENV, encoding: "utf8", timeout: 300000 },
  );
  if (install.status !== 0) {
    return fail(`npm install exited ${install.status}\n${install.stdout}\n${install.stderr}`);
  }
  if (!fs.existsSync(BIN)) return fail(`${BIN} was not created`);
  if (!fs.existsSync(APP_INDEX)) return fail(`the postinstall did not create ${APP_INDEX}`);
  if (!fs.existsSync(path.join(D.app, "server", "node_modules", "ws", "package.json"))) {
    return fail("the postinstall did not copy the package's dependencies into the app's server");
  }
  const manifest = path.join(D.browser, "NativeMessagingHosts", "com.autodom.bridge.json");
  if (fs.existsSync(manifest) || fs.existsSync(D.nativeHome)) return fail("a first install registered the helper before setup asked for which browsers");
  ok(1, "npm install -g → bin installed; postinstall created the app folder and registered no helper");

  // 2 ── --version
  const version = cp.execFileSync(BIN, ["--version"], { env: ENV, encoding: "utf8" }).trim();
  if (!/^autodom \d+\.\d+\.\d+ \(app \d+\.\d+\.\d+\)$/.test(version)) return fail(`--version printed ${JSON.stringify(version)}`);
  ok(2, `autodom --version → ${version}`);

  // 3 ── the server path: a tools/call answered through a fake browser, stdout JSON-RPC only
  const l1 = startLauncher("ide-1");
  await waitFor(() => fs.existsSync(LOCK), 20000, "the bridge lock file");
  await waitFor(async () => {
    try {
      await fakeBrowser("npmfake");
      return true;
    } catch (_) {
      return false;
    }
  }, 10000, "the fake browser to link");
  await sleep(300);
  const r1 = await call(l1);
  if (!answeredBy(r1, "npmfake")) return fail(`list_tabs was not answered by the fake browser: ${JSON.stringify(r1)}`);
  const bad = onlyJsonRpc(l1);
  if (bad) return fail(`the launcher's stdout carried something other than JSON-RPC: ${bad}`);
  const running = appProcesses();
  if (!running.length) return fail(`no running process has ${APP_INDEX} on its command line`);
  ok(3, "autodom serves tools/call from the app folder; stdout carried only JSON-RPC");

  // 3b ── no server process works inside <app>/server: Windows will not rename a folder that is a
  // running process's current folder, and the updater renames server/ first.
  const serverDir = path.join(D.app, "server");
  let checked = 0;
  for (const pid of running) {
    const cwd = processCwd(pid);
    if (cwd === undefined) break; // no tool to read it
    if (cwd === null) continue; // exited meanwhile
    checked++;
    if (cwd === serverDir || cwd.startsWith(serverDir + path.sep)) {
      return fail(`PID ${pid} runs with its current folder inside ${serverDir} (${cwd})`);
    }
  }
  if (checked) ok("3b", `the server processes' current folder is outside <app>/server (${checked} checked)`);
  else console.log("skip 3b — neither /proc/<pid>/cwd nor lsof could read a process's current folder");

  // 4 ── a deleted extension folder comes back on the next start
  fs.rmSync(path.join(D.app, "extension"), { recursive: true, force: true });
  const l2 = startLauncher("ide-2");
  const r2 = await call(l2);
  if (!answeredBy(r2, "npmfake")) return fail(`the second launcher did not start: ${JSON.stringify(r2)}`);
  if (!fs.existsSync(path.join(D.app, "extension", "manifest.json"))) return fail("the extension folder was not put back");
  ok(4, "a second start with the extension folder deleted → it starts and the folder is back");

  // 5 ── a registration whose folder is gone is repaired
  const gone = path.join(T, "gone-clone", "server");
  fs.mkdirSync(gone, { recursive: true });
  fs.writeFileSync(path.join(gone, "native-host.js"), "// stand-in\n");
  (await nativeHost()).installNativeHost({ serverDir: gone, env: ENV });
  fs.rmSync(path.join(T, "gone-clone"), { recursive: true, force: true });
  if ((await registeredServerDir()) !== gone) return fail("could not set up the stale registration");
  const l3 = startLauncher("ide-3");
  const r3 = await call(l3);
  if (r3.error) return fail(`the third launcher did not start: ${JSON.stringify(r3)}`);
  if ((await registeredServerDir()) !== path.join(D.app, "server")) {
    return fail(`a stale registration was not repaired: it names ${await registeredServerDir()}`);
  }
  ok(5, "a registration pointing at a deleted folder → repaired to the app's server");

  // 6 ── a registration for another folder that still exists is left alone
  const clone = path.join(T, "clone", "server");
  fs.mkdirSync(clone, { recursive: true });
  fs.writeFileSync(path.join(clone, "native-host.js"), "// stand-in clone\n");
  (await nativeHost()).installNativeHost({ serverDir: clone, env: ENV });
  const l4 = startLauncher("ide-4");
  const r4 = await call(l4);
  if (r4.error) return fail(`the fourth launcher did not start: ${JSON.stringify(r4)}`);
  if ((await registeredServerDir()) !== clone) {
    return fail(`an ordinary start took the helper from a live clone: it names ${await registeredServerDir()}`);
  }
  ok(6, "a registration for a clone that still exists → left alone");

  // 7 ── autodom setup, not waiting: the steps and the folder's full path
  const extDir = path.join(D.app, "extension");
  const s7 = await startSetup(["--no-wait", "--browser", "none", "--port", String(PORT)]).done;
  if (s7.code !== 0) return fail(`autodom setup --no-wait exited ${s7.code}\n${s7.out}\n${s7.err}`);
  for (const want of ["AutoDOM setup", extDir, "Turn on Developer mode", manifest]) {
    if (!s7.out.includes(want)) return fail(`autodom setup did not print ${JSON.stringify(want)}:\n${s7.out}`);
  }
  if (/Folder opened|Path copied|extensions page opened/.test(s7.out)) {
    return fail(`autodom setup started a desktop tool despite the node-only PATH:\n${s7.out}`);
  }
  if ((await registeredServerDir()) !== path.join(D.app, "server")) {
    return fail(`autodom setup did not claim the helper: it names ${await registeredServerDir()}`);
  }
  ok(7, "autodom setup --no-wait → the steps, the extension folder's path, and the helper claimed");

  // 8 ── autodom setup waits for a browser that was not linked when it started
  for (const ws of sockets.splice(0)) ws.terminate();
  // The bridge forgets an unlinked browser after its grace period; until then a new one named
  // "Chrome" would be listed as "Chrome 2".
  await waitFor(async () => {
    const labels = await linkedLabels();
    return Array.isArray(labels) && labels.length === 0;
  }, 20000, "the bridge to forget the earlier fake browser");
  const setup = startSetup(["--browser", "none", "--port", String(PORT)]);
  await waitFor(() => setup.out.includes("Waiting for the extension…"), 30000, "autodom setup to start waiting");
  await sleep(2000);
  await fakeBrowser("setuplink");
  const s8 = await setup.done;
  if (process.env.AUTODOM_TEST_SHOW_OUTPUT) console.log(s8.out.replace(/^/gm, "    | "));
  if (s8.code !== 0) return fail(`autodom setup exited ${s8.code}\n${s8.out}\n${s8.err}`);
  if (!s8.out.includes("✓ Linked: Chrome")) return fail(`autodom setup did not report the link:\n${s8.out}`);
  ok(8, "autodom setup → a browser links two seconds later → \"✓ Linked: Chrome\"");

  // 9 ── an old IDE entry and no terminal: named, never rewritten
  fs.writeFileSync(path.join(T, "clone", "server", "index.js"), "// stand-in clone\n");
  const cursorDir = path.join(D.home, ".cursor");
  fs.mkdirSync(cursorDir, { recursive: true });
  const cursorFile = path.join(cursorDir, "mcp.json");
  const cursorBytes = Buffer.from(
    JSON.stringify({ mcpServers: { autodom: { command: "node", args: [path.join(T, "clone", "server", "index.js")] } } }, null, 2) + "\n",
  );
  fs.writeFileSync(cursorFile, cursorBytes);
  const s9 = await startSetup(["--no-wait", "--browser", "none", "--port", String(PORT)]).done;
  if (s9.code !== 0) return fail(`autodom setup with an old entry exited ${s9.code}\n${s9.out}\n${s9.err}`);
  if (!/Cursor still starts an old AutoDOM folder[^\n]*run "autodom setup" in a terminal/.test(s9.out)) {
    return fail(`autodom setup without a terminal did not name the old entry:\n${s9.out}`);
  }
  if (!fs.readFileSync(cursorFile).equals(cursorBytes)) return fail(`autodom setup without a terminal changed ${cursorFile}`);
  const leftovers = fs.readdirSync(cursorDir).filter((f) => f !== "mcp.json");
  if (leftovers.length) return fail(`autodom setup without a terminal left ${leftovers.join(", ")} in ${cursorDir}`);
  ok(9, "an old .cursor/mcp.json entry, no terminal → named, the file's bytes unchanged");

  // 10 ── the new commands through the npm launcher, and a word that is no command
  const command = (...args) => cp.spawnSync(BIN, args, { env: SETUP_ENV, encoding: "utf8", timeout: 60000 });
  const set = command("setup", "--clients", "codex", "--yes");
  const codexFile = path.join(D.home, ".codex", "config.toml");
  if (!fs.existsSync(codexFile) || !/command = "autodom"/.test(fs.readFileSync(codexFile, "utf8"))) return fail(`autodom setup --clients codex --yes did not add the entry:\n${set.stdout}${set.stderr}`);
  const looked = command("status", "--port", String(PORT));
  if (!/AutoDOM status[\s\S]*Codex/.test(looked.stdout)) return fail(`autodom status said:\n${looked.stdout}${looked.stderr}`);
  const taken = command("uninstall", "--clients", "codex", "--yes");
  if (taken.status !== 0 || fs.existsSync(codexFile)) return fail(`autodom uninstall exited ${taken.status}:\n${taken.stdout}${taken.stderr}`);
  const wrong = command("stauts");
  if (wrong.status !== 3 || wrong.stdout) return fail(`autodom stauts exited ${wrong.status} with ${JSON.stringify(wrong.stdout)}`);
  ok(10, "autodom setup --clients, status and uninstall work through the launcher; an unknown command exits 3");

  // 11 ── setup that ends at once, where it has just made the AutoDOM folder, says that it did
  const fresh = path.join(T, "Fresh");
  const ended = cp.spawnSync(BIN, ["setup"], { env: { ...SETUP_ENV, AUTODOM_APP_DIR: fresh }, encoding: "utf8", timeout: 60000 });
  if (ended.status !== 3 || !fs.existsSync(path.join(fresh, "server", "index.js")) || !ended.stdout.includes(`AutoDOM was copied to ${fresh}`) || ended.stdout.includes("Nothing was changed")) {
    return fail(`autodom setup without a terminal exited ${ended.status}:\n${ended.stdout}${ended.stderr}`);
  }
  ok(11, "autodom setup that stops after it made the AutoDOM folder says so");

  for (const l of [l1, l2, l3, l4]) {
    const extra = onlyJsonRpc(l);
    if (extra) return fail(`${l.name}'s stdout carried something other than JSON-RPC: ${extra}`);
  }
  console.log("PASS — npm launcher");
  cleanup();
  process.exit(0);
}

main().catch((e) => fail(e.stack || e.message));
setTimeout(() => fail("overall timeout"), 420000).unref();
