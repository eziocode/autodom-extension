import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { linkFilePath, linkProof, writeLinkFile } from "../server/link-auth.js";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HOST = join(root, "server", "native-host.js");

// Speak Chrome's native-messaging framing: 4-byte LE length + JSON.
function exchange(request, origin = "chrome-extension://test/") {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [HOST, ...(origin ? [origin] : [])], {
      stdio: ["pipe", "pipe", "inherit"],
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
    for (const f of ["native-host.js", "bridge-reaper.js", "bridge-client.js", "link-auth.js", "app-home.js", "browser-name.js", "package.json"]) {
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

test("link-token: proofs for the extension that started the helper, and for nobody else", async () => {
  const id = "chrome-extension://kpjdffgogiajnkajnjneiboaincnaokf";
  const [challenge, mine] = ["a".repeat(64), "b".repeat(64)];
  const ask = (over = {}, origin = `${id}/`) => exchange({ cmd: "link-token", port: 19790, challenge, mine, ...over }, origin);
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
