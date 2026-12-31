// The updater on the folder AutoDOM owns (AUTODOM_APP_DIR, ~/AutoDOM in real life): a bridge run
// from <app>/server keeps both halves of <app> current from verified share bundles, leaves the
// install record alone and puts the extension's marker back after every swap.
//
//   1. `node <app>/server/index.js --bridge-only` + a fake browser → SERVER_INFO.install says
//      owned, root <app> (as configured), the record's marker; <app>/extension holds the marker.
//   2. SELF_UPDATE (scope "all") → both halves at the new version; install.json untouched; the
//      marker file is back; node_modules came along.
//   3. A share zip that does not match its SHA-256 → refused at download, before anything is
//      staged or swapped: server/ and extension/ trees and install.json are byte-identical
//      afterwards, nothing left over. This proves refusal, not rollback: rollback of a swap that
//      fails half-way is covered by server/test/test-update-utils.mjs ("atomicReplaceDirectories
//      rolls back the pairs already swapped when a later one fails").
//   4. SELF_UPDATE (scope "server") against a newer release → only server/ moves; the extension/
//      tree, marker included, is byte-identical afterwards.
//   5. install.json's launcherVersion older than package.json's autodom.minLauncher, bridge
//      restarted → SERVER_INFO.install.launcherUpdate is true.
//
// A local HTTP server plays GitHub Pages + Releases through the AUTODOM_UPDATE_* test hooks;
// artifact URLs are still validated against the canonical release URL first. Nothing outside one
// temporary folder is written: the app folder, the data folder, HOME, TMPDIR (the bridge lock and
// the downloaded zip), the helper's home and the browser folders all point inside it, and it is
// removed at exit. The bridge runs with AUTODOM_AUTO_RESTART=0, so it never respawns itself as a
// detached process; this test restarts it by hand for check 5. Restarting onto new code after a
// swap is covered by server/test/test-server-self-update.cjs and test-self-restart*.cjs.
require("../../tests/helpers/isolate.cjs"); // first: own home, temp and data folders
const cp = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");
const { linkBrowser } = require("../../tests/helpers/link.cjs");

const PORT = 19923;
const EXT_ID = "kpjdffgogiajnkajnjneiboaincnaokf";
const CANON = "https://github.com/eziocode/autodom-extension/releases/download";
const REPO = path.resolve(__dirname, "..", "..");

// Not realpath'd on purpose: on macOS the temp folder is a symlink (/var → /private/var), and
// install.root must still come back exactly as AUTODOM_APP_DIR was given.
const T = fs.mkdtempSync(path.join(os.tmpdir(), "autodom-owned-update-"));
const T_REAL = fs.realpathSync(T);
const D = {
  app: path.join(T, "AutoDOM"),
  data: path.join(T, "data"),
  home: path.join(T, "home"),
  tmp: path.join(T, "tmp"),
  nativeHome: path.join(T, "native-host"),
  browser: path.join(T, "browser"),
  build: path.join(T, "build"),
};
for (const k of ["home", "tmp", "browser", "build"]) fs.mkdirSync(D[k], { recursive: true });
const LOCK = path.join(D.tmp, `autodom-bridge-${PORT}.json`);

const V_OLD = "90.0.0";
const V_NEW = "90.1.0";
const V_BAD = "90.2.0";
const V_NEWER = "90.3.0";
const MARKER = crypto.randomBytes(16).toString("hex");
const LAUNCHER_VERSION = "90.0.0";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");

// ── folders ──────────────────────────────────────────────────

// server/ and extension/ as the release packs them (scripts/pack-release.sh): no node_modules,
// no .DS_Store, no marker file.
// These releases carry checksums only: signatures are test-server-self-update.cjs's subject.
const withoutKeys = (serverDir) => fs.writeFileSync(path.join(serverDir, "update-keys.json"), JSON.stringify({ keys: [] }));

function copyServer(dest) {
  const src = path.join(REPO, "server");
  fs.cpSync(src, dest, {
    recursive: true,
    filter: (p) => p !== path.join(src, "node_modules") && path.basename(p) !== ".DS_Store",
  });
  withoutKeys(dest);
}
function copyExtension(dest) {
  const src = path.join(REPO, "extension");
  fs.cpSync(src, dest, {
    recursive: true,
    filter: (p) => p !== path.join(src, "install-marker.json") && path.basename(p) !== ".DS_Store",
  });
}
// The three version fields: server/package.json, server/package-lock.json (top level and its
// root package), extension/manifest.json.
function setVersion(root, version) {
  const pkgFile = path.join(root, "server", "package.json");
  const pkg = readJson(pkgFile);
  pkg.version = version;
  writeJson(pkgFile, pkg);
  const lockFile = path.join(root, "server", "package-lock.json");
  const lock = readJson(lockFile);
  lock.version = version;
  if (lock.packages && lock.packages[""]) lock.packages[""].version = version;
  writeJson(lockFile, lock);
  const manFile = path.join(root, "extension", "manifest.json");
  const man = readJson(manFile);
  man.version = version;
  writeJson(manFile, man);
}

// A published share bundle: autodom-<v>-share/{server,extension}, zipped. Same lockfile as the
// installed copy (only the version differs), so the updater reuses node_modules (no network).
function buildRelease(version) {
  const dir = path.join(D.build, version);
  const top = path.join(dir, `autodom-${version}-share`);
  copyServer(path.join(top, "server"));
  copyExtension(path.join(top, "extension"));
  setVersion(top, version);
  cp.execFileSync("zip", ["-qr", "bundle.zip", `autodom-${version}-share`], { cwd: dir });
  const bytes = fs.readFileSync(path.join(dir, "bundle.zip"));
  return { version, bytes, sha: crypto.createHash("sha256").update(bytes).digest("hex") };
}

// ── the update channel ───────────────────────────────────────

let published = null; // { version, bytes, sha }
const httpServer = http.createServer((req, res) => {
  if (req.url === "/updates.json" && published) {
    const v = published.version;
    res.setHeader("content-type", "application/json");
    return res.end(
      JSON.stringify({
        schemaVersion: 1,
        extensionId: EXT_ID,
        version: v,
        artifacts: {
          crx: { url: `${CANON}/v${v}/autodom-${v}.crx`, sha256: "a".repeat(64) },
          zip: { url: `${CANON}/v${v}/autodom-chrome-${v}.zip`, sha256: "b".repeat(64) },
          share: { url: `${CANON}/v${v}/autodom-${v}-share.zip`, sha256: published.sha },
        },
      }),
    );
  }
  if (published && req.url === `/v${published.version}/autodom-${published.version}-share.zip`) {
    return res.end(published.bytes);
  }
  res.statusCode = 404;
  res.end();
});

// ── processes ────────────────────────────────────────────────

const ENV = { ...process.env };
for (const k of Object.keys(ENV)) if (/^npm_/i.test(k)) delete ENV[k];
for (const k of ["AUTODOM_LAUNCHER_VERSION", "AUTODOM_SERVER_SELF_UPDATE", "AUTODOM_BROKER", "AUTODOM_RESTARTED_FROM"]) {
  delete ENV[k];
}
Object.assign(ENV, {
  HOME: D.home,
  USERPROFILE: D.home,
  TMPDIR: D.tmp,
  AUTODOM_TEST_ROOT: T, // the helper's installer refuses any place outside it
  AUTODOM_APP_DIR: D.app,
  AUTODOM_HOME: D.data,
  AUTODOM_NATIVE_HOST_HOME: D.nativeHome,
  AUTODOM_BROWSER_DIRS: D.browser,
  // No detached respawn after a server swap. Restarting onto new code is covered by
  // test-server-self-update.cjs (restart in place after an update) and test-self-restart-fleet.cjs.
  AUTODOM_AUTO_RESTART: "0",
  AUTODOM_INACTIVITY_TIMEOUT: "0",
});

let bridge = null;
const stderr = [];
const sockets = [];

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (_) {
    return false;
  }
}

// Any process whose command line names this test's own temporary folder was started by it.
function ownProcesses() {
  const out = cp.execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
  return out
    .split("\n")
    .filter((l) => l.includes(T) || l.includes(T_REAL))
    .map((l) => Number.parseInt(l.trim(), 10))
    .filter((pid) => pid && pid !== process.pid);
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
  try {
    httpServer.close();
  } catch (_) {}
  let pids = [];
  if (bridge && bridge.exitCode === null) pids.push(bridge.pid);
  try {
    pids = [...new Set([...pids, ...ownProcesses()])];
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
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    cleanup();
    process.exit(1);
  });
}

function fail(msg) {
  console.error("FAIL:", msg);
  console.error(stderr.join("").split("\n").slice(-25).join("\n"));
  cleanup();
  process.exit(1);
}
function ok(n, msg) {
  console.log(`ok ${n} — ${msg}`);
}

async function waitFor(pred, ms, what) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await pred()) return;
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

async function startBridge() {
  stderr.length = 0;
  fs.rmSync(LOCK, { force: true });
  bridge = cp.spawn(process.execPath, [path.join(D.app, "server", "index.js"), "--bridge-only", "--port", String(PORT)], {
    stdio: ["ignore", "pipe", "pipe"],
    env: ENV,
  });
  bridge.stdout.on("data", (d) => stderr.push(String(d)));
  bridge.stderr.on("data", (d) => stderr.push(String(d)));
  await waitFor(() => fs.existsSync(LOCK) && portInUse(PORT), 20000, "the bridge to listen");
}

async function stopBridge() {
  const p = bridge;
  if (!p || p.exitCode !== null) return;
  const exited = new Promise((r) => p.once("exit", r));
  p.kill("SIGTERM");
  await Promise.race([exited, sleep(5000)]);
  if (p.exitCode === null && p.signalCode === null) {
    p.kill("SIGKILL");
    await exited;
  }
  await waitFor(async () => !(await portInUse(PORT)), 10000, "the port to be free");
}

// A fake browser: links with the extension's Origin, answers TOOL_CALLs, records every frame.
async function fakeBrowser(name) {
  const ws = await linkBrowser(PORT, { token: JSON.parse(fs.readFileSync(LOCK, "utf8")).token });
  sockets.push(ws);
  const fb = { ws, seen: [] };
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
      if (m.type === "TOOL_CALL") ws.send(JSON.stringify({ type: "TOOL_RESULT", id: m.id, result: {} }));
    }
  });
  ws.send(JSON.stringify({ type: "KEEPALIVE", instanceId: `inst-${name}`, browser: { name: "Chrome", hasWindow: true } }));
  return fb;
}

async function serverInfo(fb) {
  await waitFor(() => fb.seen.some((m) => m.type === "SERVER_INFO"), 10000, "SERVER_INFO");
  return fb.seen.find((m) => m.type === "SERVER_INFO");
}

let updateId = 0;
async function selfUpdate(fb, scope) {
  const id = ++updateId;
  fb.ws.send(JSON.stringify({ type: "SELF_UPDATE", id, scope }));
  const isResult = (m) => m.type === "SELF_UPDATE_RESULT" && m.id === id;
  await waitFor(() => fb.seen.some(isResult), 60000, `SELF_UPDATE_RESULT (${scope})`);
  return fb.seen.find(isResult);
}

const version = (rel) => readJson(path.join(D.app, rel)).version;
const markerOnDisk = () => {
  try {
    return readJson(path.join(D.app, "extension", "install-marker.json")).marker;
  } catch (_) {
    return null;
  }
};
const record = () => readJson(path.join(D.app, "install.json"));
const fileHash = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
// One hash for a folder tree: sorted relative paths, each with its kind and bytes (a symlink's
// target), node_modules skipped. Any added, removed, renamed or rewritten file changes it.
function treeHash(dir) {
  const h = crypto.createHash("sha256");
  const walk = (rel) => {
    for (const name of fs.readdirSync(path.join(dir, rel)).sort()) {
      if (name === "node_modules") continue;
      const r = rel ? `${rel}/${name}` : name;
      const st = fs.lstatSync(path.join(dir, r));
      if (st.isDirectory()) {
        h.update(`d ${r}\0`);
        walk(r);
      } else if (st.isSymbolicLink()) {
        h.update(`l ${r}\0${fs.readlinkSync(path.join(dir, r))}\0`);
      } else {
        h.update(`f ${r}\0${st.size}\0`);
        h.update(fs.readFileSync(path.join(dir, r)));
      }
    }
  };
  walk("");
  return h.digest("hex");
}
const snapshot = () => ({
  server: treeHash(path.join(D.app, "server")),
  extension: treeHash(path.join(D.app, "extension")),
  record: fileHash(path.join(D.app, "install.json")),
});
const leftovers = () =>
  fs.readdirSync(D.app).filter((n) => n.startsWith(".autodom-update-") || n.includes("backup"));

// ── the test ─────────────────────────────────────────────────

async function main() {
  // Setup: the owned folder at V_OLD, with node_modules and an install record from the launcher.
  copyServer(path.join(D.app, "server"));
  copyExtension(path.join(D.app, "extension"));
  setVersion(D.app, V_OLD);
  fs.cpSync(path.join(REPO, "server", "node_modules"), path.join(D.app, "server", "node_modules"), {
    recursive: true,
    verbatimSymlinks: true,
  });
  withoutKeys(path.join(D.app, "server"));
  writeJson(path.join(D.app, "install.json"), { launcherVersion: LAUNCHER_VERSION, source: "npm", marker: MARKER });

  const releases = { new: buildRelease(V_NEW), bad: buildRelease(V_BAD), newer: buildRelease(V_NEWER) };
  await new Promise((r) => httpServer.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${httpServer.address().port}`;
  ENV.AUTODOM_UPDATE_METADATA_URL = `${base}/updates.json`;
  ENV.AUTODOM_UPDATE_DOWNLOAD_BASE = `${base}/`;

  // 1 ── the bridge knows it runs from the owned folder
  await startBridge();
  let fb = await fakeBrowser("one");
  let info = await serverInfo(fb);
  const install = info.install || {};
  if (install.kind !== "owned") return fail(`install.kind ${JSON.stringify(install.kind)}, expected "owned"`);
  if (install.root !== D.app) return fail(`install.root ${JSON.stringify(install.root)}, expected ${JSON.stringify(D.app)}`);
  if (install.marker !== MARKER) return fail(`install.marker ${JSON.stringify(install.marker)}, expected the record's`);
  if (install.launcherUpdate !== false) return fail(`install.launcherUpdate ${JSON.stringify(install.launcherUpdate)} with no minLauncher`);
  if (markerOnDisk() !== MARKER) return fail(`extension/install-marker.json holds ${JSON.stringify(markerOnDisk())}`);
  ok(1, "SERVER_INFO.install is owned, root as configured, the record's marker; the marker file holds it");

  // 2 ── scope "all" moves both halves and keeps the folder whole
  published = releases.new;
  let res = await selfUpdate(fb, "all");
  if (!res.ok) return fail(`scope "all" update failed: ${JSON.stringify(res)}`);
  if (res.serverUpdated !== true || res.extensionUpdated !== true) return fail(`scope "all" result: ${JSON.stringify(res)}`);
  if (version("server/package.json") !== V_NEW) return fail(`server/package.json at ${version("server/package.json")}`);
  if (version("extension/manifest.json") !== V_NEW) return fail(`extension/manifest.json at ${version("extension/manifest.json")}`);
  const rec = record();
  if (rec.source !== "npm" || rec.marker !== MARKER || rec.launcherVersion !== LAUNCHER_VERSION) {
    return fail(`install.json changed by the update: ${JSON.stringify(rec)}`);
  }
  if (markerOnDisk() !== MARKER) return fail(`after the swap extension/install-marker.json holds ${JSON.stringify(markerOnDisk())}`);
  if (!fs.existsSync(path.join(D.app, "server", "node_modules", "ws"))) return fail("server/node_modules/ws missing after the swap");
  ok(2, `SELF_UPDATE "all" → server and extension at ${V_NEW}; install.json untouched; marker back; node_modules kept`);

  // 3 ── a share zip that does not match its SHA-256 is refused and changes nothing
  const tampered = Buffer.from(releases.bad.bytes);
  tampered[tampered.length >> 1] ^= 0xff;
  published = { version: V_BAD, bytes: tampered, sha: releases.bad.sha };
  const before3 = snapshot();
  res = await selfUpdate(fb, "all");
  if (res.ok) return fail(`tampered bundle accepted: ${JSON.stringify(res)}`);
  if (!/SHA-256/.test(res.error || "")) return fail(`tampered bundle refused for another reason: ${JSON.stringify(res)}`);
  if (version("server/package.json") !== V_NEW || version("extension/manifest.json") !== V_NEW) {
    return fail(`folders changed by a refused update: server ${version("server/package.json")}, extension ${version("extension/manifest.json")}`);
  }
  const after3 = snapshot();
  for (const k of ["server", "extension", "record"]) {
    if (after3[k] !== before3[k]) return fail(`refused update changed ${k === "record" ? "install.json" : `${k}/`}`);
  }
  if (leftovers().length) return fail(`left in the app folder: ${leftovers().join(", ")}`);
  ok(3, "a share zip that does not match its SHA-256 is refused; server/, extension/ and install.json byte-identical; nothing left over");

  // 4 ── scope "server" moves only the server half
  published = releases.newer;
  const extBefore4 = treeHash(path.join(D.app, "extension"));
  res = await selfUpdate(fb, "server");  if (!res.ok || res.serverUpdated !== true || res.extensionUpdated !== false) return fail(`scope "server" result: ${JSON.stringify(res)}`);
  if (version("server/package.json") !== V_NEWER) return fail(`server/package.json at ${version("server/package.json")}`);
  if (version("extension/manifest.json") !== V_NEW) return fail(`scope "server" moved extension/ to ${version("extension/manifest.json")}`);
  if (treeHash(path.join(D.app, "extension")) !== extBefore4) return fail(`scope "server" changed the extension/ tree`);
  if (markerOnDisk() !== MARKER) return fail(`after the server swap extension/install-marker.json holds ${JSON.stringify(markerOnDisk())}`);
  if (!fs.existsSync(path.join(D.app, "server", "node_modules", "ws"))) return fail("server/node_modules/ws missing after the server swap");
  if (leftovers().length) return fail(`left in the app folder: ${leftovers().join(", ")}`);
  ok(4, `SELF_UPDATE "server" → server at ${V_NEWER}; extension/ tree (marker included) byte-identical at ${V_NEW}`);

  // 5 ── a launcher older than the server's minLauncher is reported after a restart
  writeJson(path.join(D.app, "install.json"), { ...record(), launcherVersion: "0.0.1" });
  const pkgFile = path.join(D.app, "server", "package.json");
  writeJson(pkgFile, { ...readJson(pkgFile), autodom: { minLauncher: "99.0.0" } });
  fb.ws.terminate();
  await stopBridge();
  await startBridge();
  fb = await fakeBrowser("two");
  info = await serverInfo(fb);
  if (!info.install || info.install.launcherUpdate !== true) {
    return fail(`install.launcherUpdate ${JSON.stringify(info.install && info.install.launcherUpdate)}, expected true`);
  }
  if (info.version !== V_NEWER) return fail(`restarted bridge reports ${info.version}, expected ${V_NEWER}`);
  ok(5, "launcherVersion 0.0.1 < minLauncher 99.0.0 → SERVER_INFO.install.launcherUpdate is true");

  console.log("PASS — the updater keeps the owned folder whole");
  cleanup();
  process.exit(0);
}

main().catch((e) => fail(e.stack || e.message));
setTimeout(() => fail("overall timeout"), 180000).unref();
