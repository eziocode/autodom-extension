import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { linkFilePath, linkProof, writeLinkFile } from "../server/link-auth.js";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { installNativeHost } from "../server/native-host-install.js";

const execFileAsync = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HOST = join(root, "server", "native-host.js");

// Speak Chrome's native-messaging framing: 4-byte LE length + JSON.
function exchange(request, { args = ["chrome-extension://test/"], command = [process.execPath, HOST], env = process.env } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command[0], [...command.slice(1), ...args], {
      stdio: ["pipe", "pipe", "inherit"],
      env,
    });
    const chunks = [];
    child.stdout.on("data", (c) => chunks.push(c));
    child.on("error", reject);
    child.on("exit", (code) => {
      const buf = Buffer.concat(chunks);
      if (buf.length < 4) return reject(new Error(`no reply (exit ${code})`));
      const len = buf.readUInt32LE(0);
      assert.equal(buf.length, 4 + len, "reply must be exactly one frame");
      resolvePromise(JSON.parse(buf.subarray(4).toString("utf8")));
    });
    const body = Buffer.from(JSON.stringify(request));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    child.stdin.end(Buffer.concat([header, body]));
  });
}

test("native host answers version in one framed message", async () => {
  const res = await exchange({ cmd: "version", requestId: 42 });
  assert.equal(res.ok, true);
  assert.equal(res.host, "com.autodom.bridge");
  assert.equal(res.requestId, 42);
  assert.match(res.version, /^\d+\.\d+\.\d+$/);
});

test("the version reply says where the helper runs and which launcher installed the app", async () => {
  const app = mkdtempSync(join(tmpdir(), "autodom-app-"));
  try {
    writeFileSync(join(app, "install.json"), JSON.stringify({ launcherVersion: "1.2.3", source: "npm" }));
    const env = { ...process.env, AUTODOM_APP_DIR: app, AUTODOM_HOME: join(app, "home") };
    delete env.AUTODOM_LAUNCHER_VERSION;
    const { stdout } = await execFileAsync(process.execPath, [HOST, "--cli", "version"], { env });
    const res = JSON.parse(stdout);
    assert.equal(res.ok, true);
    // This checkout is not <app>/server, so it is a clone (or a bundle without .git).
    assert.deepEqual(res.install, { kind: existsSync(join(root, ".git")) ? "clone" : "bundle", root });
    assert.equal(res.launcherVersion, "1.2.3");
  } finally {
    rmSync(app, { recursive: true, force: true });
  }
});

// The temp folder is reached through a symlink on macOS (/var → /private/var):
// the helper still knows it runs from <app>/server and names <app> as given.
test("a helper inside the AutoDOM folder reports an owned install", async () => {
  const app = join(mkdtempSync(join(tmpdir(), "autodom-app-")), "AutoDOM");
  try {
    mkdirSync(join(app, "server"), { recursive: true });
    for (const f of ["native-host.js", "bridge-reaper.js", "bridge-client.js", "link-auth.js", "app-home.js", "browser-name.js", "native-host-install.js", "package.json"]) {
      copyFileSync(join(root, "server", f), join(app, "server", f));
    }
    symlinkSync(join(root, "server", "node_modules"), join(app, "server", "node_modules"), "junction");
    writeFileSync(join(app, "install.json"), JSON.stringify({ launcherVersion: "2.0.0" }));
    const env = { ...process.env, AUTODOM_APP_DIR: app, AUTODOM_HOME: join(app, "home") };
    const { stdout } = await execFileAsync(process.execPath, [join(app, "server", "native-host.js"), "--cli", "version"], { env });
    const res = JSON.parse(stdout);
    assert.deepEqual(res.install, { kind: "owned", root: app });
    assert.equal(res.launcherVersion, "2.0.0");
  } finally {
    rmSync(dirname(app), { recursive: true, force: true });
  }
});

test("native host rejects unknown commands without crashing", async () => {
  const res = await exchange({ cmd: "rm -rf" });
  assert.equal(res.ok, false);
  assert.match(res.error, /unknown cmd/);
});

// ─── link-token ──────────────────────────────────────────────
// Firefox starts the helper with [manifest path, add-on ID]; Chrome with its origin.

const ADDON = "autodom@eziocode.github.io";
const MANIFEST = "/x/com.autodom.bridge.json";
const PORT = 19955;

const ORIGIN = "moz-extension://22222222-2222-4222-8222-222222222222";
const CHALLENGE = "c".repeat(64);
const MINE = "d".repeat(64);

function bridgeLock(t, { pid = process.pid, token = "a".repeat(64), lock = true } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "autodom-link-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  if (lock) writeFileSync(join(tmp, `autodom-bridge-${PORT}.json`), JSON.stringify({ pid, port: PORT, token }));
  const env = { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp };
  const ask = (args, { request, ...more } = {}) =>
    exchange({ cmd: "link-token", port: PORT, origin: ORIGIN, challenge: CHALLENGE, mine: MINE, ...request }, { args, env, ...more });
  return { tmp, token, env, ask };
}

test("link-token in Firefox: the add-on gets its proofs, and no reusable secret", async (t) => {
  const { tmp, token, ask } = bridgeLock(t);
  const res = await ask([MANIFEST, ADDON]);
  assert.equal(res.ok, true, JSON.stringify(res));
  const facts = { port: PORT, origin: ORIGIN };
  assert.equal(res.proof, linkProof(token, "browser", { ...facts, challenge: CHALLENGE }));
  assert.equal(res.expect, linkProof(token, "server", { ...facts, challenge: MINE }));
  assert.equal(JSON.stringify(res).includes(token), false);
  assert.equal("token" in res, false);
  const log = readFileSync(join(tmp, "autodom-native-host.log"), "utf8");
  assert.match(log, /link-token/);
  for (const secret of [token, res.proof, res.expect, CHALLENGE, MINE]) assert.equal(log.includes(secret), false, "no secret in the log");
});

test("link-token in Firefox answers no other caller", async (t) => {
  const { token, env, ask } = bridgeLock(t);
  const callers = [
    [MANIFEST, "other@example.org"],
    [MANIFEST, `${ADDON}.evil`],
    [ADDON],
    [],
  ];
  for (const args of callers) {
    const res = await ask(args);
    assert.equal(res.ok, false, args.join(" "));
    assert.match(res.error, /only for AutoDOM's extension/);
    assert.equal("proof" in res, false);
    assert.equal(JSON.stringify(res).includes(token), false);
  }
  // A Chrome extension is known by the origin Chrome names, whatever it says itself.
  const chromes = await ask(["chrome-extension://kpjdffgogiajnkajnjneiboaincnaokf/", "--parent-window=0"]);
  assert.equal(chromes.proof, linkProof(token, "browser", { port: PORT, origin: "chrome-extension://kpjdffgogiajnkajnjneiboaincnaokf", challenge: CHALLENGE }));
  const cli = await execFileAsync(process.execPath, [HOST, "--cli", "link-token", "--port", String(PORT)], { env }).catch((e) => e);
  assert.equal(JSON.parse(cli.stdout).ok, false);
});

test("link-token in Firefox refuses a missing or malformed origin or challenge", async (t) => {
  const { tmp, ask } = bridgeLock(t);
  const bad = [
    { origin: undefined },
    { origin: "https://evil.example" },
    { origin: `${ORIGIN}/` },
    { origin: "moz-extension://not-a-uuid" },
    { origin: [ORIGIN] },
    { challenge: undefined },
    { challenge: "" },
    { challenge: "c".repeat(63) },
    { challenge: `${CHALLENGE}\n` },
    { challenge: "Z".repeat(64) },
    { challenge: [CHALLENGE] },
    { mine: undefined },
    { mine: "c".repeat(63) },
  ];
  for (const request of bad) {
    const res = await ask([MANIFEST, ADDON], { request });
    assert.equal(res.ok, false, JSON.stringify([request, res]));
    assert.match(res.error, /only for AutoDOM's extension|both challenges/);
    assert.equal("proof" in res, false);
    assert.equal(JSON.stringify(res).includes("ccc"), false);
  }
  assert.equal(readFileSync(join(tmp, "autodom-native-host.log"), "utf8").includes("ccc"), false);
});

test("link-token gives nothing when no live bridge holds the port", async (t) => {
  const dead = execFileSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" });
  for (const lock of [{ pid: Number(dead) }, { token: "" }, { lock: false }]) {
    const res = await bridgeLock(t, lock).ask([MANIFEST, ADDON]);
    assert.equal(res.ok, false);
    assert.match(res.error, /No AutoDOM server/);
  }
});

test("the caller argument reaches the helper through the installed wrapper", { skip: process.platform === "win32" }, async (t) => {
  const { tmp, env, ask } = bridgeLock(t);
  const { wrapper } = installNativeHost({
    serverDir: join(root, "server"),
    env: { ...env, AUTODOM_NATIVE_HOST_HOME: join(tmp, "host"), AUTODOM_BROWSER_DIRS: "" },
  });
  assert.equal((await ask([MANIFEST, ADDON], { command: [wrapper] })).ok, true);
  assert.equal((await ask([MANIFEST, "other@example.org"], { command: [wrapper] })).ok, false);
});

test("link-token: proofs for the extension that started the helper, and for nobody else", async () => {
  const id = "chrome-extension://kpjdffgogiajnkajnjneiboaincnaokf";
  const [challenge, mine] = ["a".repeat(64), "b".repeat(64)];
  const ask = (over = {}, origin = `${id}/`) => exchange({ cmd: "link-token", port: 19790, challenge, mine, ...over }, { args: origin ? [origin] : [] });
  assert.match((await ask()).error, /No AutoDOM server/, "no server");
  await writeLinkFile(19790, { pid: process.pid, token: "the-token" });
  const res = await ask();
  assert.equal(res.ok, true, JSON.stringify(res));
  const facts = { port: 19790, origin: id };
  assert.equal(res.proof, linkProof("the-token", "browser", { ...facts, challenge }));
  assert.equal(res.expect, linkProof("the-token", "server", { ...facts, challenge: mine }));
  assert.ok(!JSON.stringify(res).includes("the-token"));
  // The origin comes from the browser, not from the request.
  assert.equal((await ask({ origin: "chrome-extension://" + "a".repeat(32) })).proof, res.proof);
  for (const [why, over, origin] of [
    ["the command line", {}, ""],
    ["a caller that is no extension", {}, "https://a.test/"],
    ["no challenge", { challenge: undefined }],
    ["a challenge of the wrong form", { mine: "xyz" }],
  ]) {
    const no = await ask(over, origin);
    assert.equal(no.ok, false, why);
    assert.equal(no.proof ?? no.expect, undefined, why);
  }
  await writeLinkFile(19790, { pid: 2 ** 22 + 11, token: "the-token" });
  assert.equal((await ask()).ok, false, "the server has died");
  rmSync(linkFilePath(19790));
  // The helper logs its requests.
  const log = join(tmpdir(), "autodom-native-host.log");
  if (existsSync(log)) assert.ok(!readFileSync(log, "utf8").includes(challenge.slice(0, 32)), "no challenge in the log");
});
