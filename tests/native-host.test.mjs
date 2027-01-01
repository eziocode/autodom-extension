import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { linkFilePath, linkProof, writeLinkFile } from "../server/link-auth.js";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { FIREFOX_EXTENSION_ID, installNativeHost } from "../server/native-host-install.js";
import { WebSocketServer } from "../server/node_modules/ws/wrapper.mjs";
import { freePort, holdPort } from "./helpers/free-port.mjs";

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
// Chrome starts the helper with the extension's origin, Firefox with [manifest path, add-on ID].

const FIREFOX = "moz-extension://22222222-2222-4222-8222-222222222222";
const ADDON = FIREFOX_EXTENSION_ID;
const MANIFEST = "/x/com.autodom.bridge.json";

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
  // The origin comes from the browser, never from the request.
  for (const origin of ["chrome-extension://" + "a".repeat(32), FIREFOX, "https://a.test"]) {
    const other = await ask({ origin });
    assert.deepEqual([other.proof, other.expect], [res.proof, res.expect], origin);
  }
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

// A running server's token on a port of its own, and the add-on's question to the helper.
async function firefoxHelper(t, { pid = process.pid, written = true } = {}) {
  const port = await freePort();
  const token = "f".repeat(64);
  if (written) {
    await writeLinkFile(port, { pid, token });
    t.after(() => rmSync(linkFilePath(port), { force: true }));
  }
  const [challenge, mine] = ["c".repeat(64), "d".repeat(64)];
  const ask = (args, request = {}, more = {}) =>
    exchange({ cmd: "link-token", port, origin: FIREFOX, challenge, mine, ...request }, { args, ...more });
  return { port, token, challenge, mine, ask };
}
const refused = (res, why) => {
  assert.equal(res.ok, false, why);
  assert.equal(res.proof ?? res.expect, undefined, why);
};

test("link-token in Firefox: proofs for our add-on, for the origin it names", async (t) => {
  const { port, token, challenge, mine, ask } = await firefoxHelper(t);
  const res = await ask([MANIFEST, ADDON]);
  assert.equal(res.ok, true, JSON.stringify(res));
  const facts = { port, origin: FIREFOX };
  assert.equal(res.proof, linkProof(token, "browser", { ...facts, challenge }));
  assert.equal(res.expect, linkProof(token, "server", { ...facts, challenge: mine }));
  assert.ok(!JSON.stringify(res).includes(token), "the token stays here");
  const log = readFileSync(join(tmpdir(), "autodom-native-host.log"), "utf8");
  assert.match(log, /link-token/);
  // 16 characters are enough to notice a secret that was cut before it was masked.
  for (const secret of [token, res.proof, res.expect, challenge, mine]) assert.ok(!log.includes(secret.slice(0, 16)), "no secret in the log");
});

test("link-token in Firefox: no other add-on, and no origin of another browser", async (t) => {
  const { token, ask } = await firefoxHelper(t);
  for (const args of [
    [MANIFEST, "other@example.org"],
    [MANIFEST, `${ADDON}.evil`],
    [MANIFEST, ADDON.toUpperCase()],
    [ADDON],
    [],
  ]) {
    const res = await ask(args);
    refused(res, args.join(" "));
    assert.match(res.error, /only for AutoDOM's extension/);
  }
  for (const origin of [
    undefined,
    "chrome-extension://kpjdffgogiajnkajnjneiboaincnaokf",
    "https://evil.example",
    `https://evil.example/${FIREFOX}`,
    `${FIREFOX}/`,
    `${FIREFOX}\n`,
    "moz-extension://not-a-uuid",
    [FIREFOX],
  ]) {
    const res = await ask([MANIFEST, ADDON], { origin });
    refused(res, String(origin));
    assert.ok(!JSON.stringify(res).includes(token));
  }
  for (const request of [{ challenge: undefined }, { challenge: "c".repeat(63) }, { mine: "Z".repeat(64) }, { mine: ["d".repeat(64)] }]) {
    refused(await ask([MANIFEST, ADDON], request), JSON.stringify(request));
  }
});

test("link-token in Firefox: nothing when no server runs", async (t) => {
  const dead = Number(execFileSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" }));
  for (const state of [{ pid: dead }, { written: false }]) {
    const res = await (await firefoxHelper(t, state)).ask([MANIFEST, ADDON]);
    refused(res, JSON.stringify(state));
    assert.match(res.error, /No AutoDOM server/);
  }
});

test("the caller reaches the helper through the installed wrapper", { skip: process.platform === "win32" }, async (t) => {
  const { ask } = await firefoxHelper(t);
  const dir = mkdtempSync(join(tmpdir(), "autodom-wrapper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { wrapper } = installNativeHost({
    serverDir: join(root, "server"),
    env: { ...process.env, AUTODOM_NATIVE_HOST_HOME: join(dir, "host"), AUTODOM_BROWSER_DIRS: "" },
  });
  assert.equal((await ask([MANIFEST, ADDON], {}, { command: [wrapper] })).ok, true);
  refused(await ask([MANIFEST, "other@example.org"], {}, { command: [wrapper] }));
});

// A server from before Firefox support refuses that add-on at the door. The helper, which
// holds the token, can say so.
test("ensure tells whether the server on the port links Firefox", async (t) => {
  for (const [status, links] of [[{ version: "8.6.2" }, false], [{ version: "8.7.0", linksFirefox: true }, true]]) {
    const { port, token } = await firefoxHelper(t);
    const wss = new WebSocketServer({ port, host: "127.0.0.1", verifyClient: ({ req }) => req.headers.authorization === `Bearer ${token}` });
    t.after(() => wss.close());
    wss.on("connection", (ws) => ws.on("message", (d) => ws.send(JSON.stringify({ type: "BRIDGE_STATUS_RESPONSE", id: JSON.parse(d).id, status }))));
    await once(wss, "listening");
    const res = await exchange({ cmd: "ensure", port }, { args: [MANIFEST, ADDON] });
    assert.equal(res.started, null);
    assert.deepEqual(res.server, { version: status.version, linksFirefox: links });
  }
  const other = await holdPort();
  t.after(() => other.close());
  const res = await exchange({ cmd: "ensure", port: other.address().port }, { args: [MANIFEST, ADDON] });
  assert.equal(res.started, null);
  assert.equal("server" in res, false, "a program that is not AutoDOM is not called one");
});
