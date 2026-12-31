// The maintainer's two commands, end to end: a key, a release that GitHub built, and what stops a
// signature. GitHub is a bare repository and a local web server here.
import box from "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, createPrivateKey } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyUpdate } from "../server/update-utils.js";

const repo = resolve(fileURLToPath(new URL("..", import.meta.url)));
const posix = { skip: process.platform === "win32" };
const PASS = "correct horse battery";
const CANON = "https://github.com/eziocode/autodom-extension/releases/download";
const work = join(box.root, "work");
const origin = join(box.root, "origin.git");
const releaseDir = join(box.home, ".autodom-release");
const env = { ...process.env, AUTODOM_RELEASE_ROOT: work, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t.test", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t.test", GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (args, cwd = work) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Asynchronous: the web server of this process has to answer meanwhile.
const run = (script, args, input, extra = {}) =>
  new Promise((done) => {
    const p = spawn(process.execPath, [join(repo, "scripts", script), ...args], { env: { ...env, ...extra }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("exit", (code) => done({ code, out }));
    p.stdin.end(input);
  });

// The same in a terminal, as the maintainer runs it: each answer is typed once its question is on screen.
const TERMINAL = `
import json, os, pty, select, sys, time
argv, steps = json.loads(sys.argv[1])
pid, fd = pty.fork()
if pid == 0:
    os.execv(argv[0], argv)
out, seen, end = b"", 0, time.time() + 60
while time.time() < end:
    if steps and steps[0][0].encode() in out[seen:]:
        seen = len(out)
        os.write(fd, steps.pop(0)[1].encode())
    if not select.select([fd], [], [], 0.2)[0]:
        continue
    try:
        data = os.read(fd, 65536)
    except OSError:
        break
    if not data:
        break
    out += data
else:
    os.kill(pid, 9)
sys.stdout.write(out.decode("utf8", "replace"))
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]) & 255)
`;
const terminal = { skip: spawnSync("python3", ["-I", "-c", "import os, pty; os.waitstatus_to_exitcode"]).status !== 0 };
const type = (script, args, steps, extra = {}) =>
  new Promise((done) => {
    const p = spawn("python3", ["-I", "-c", TERMINAL, JSON.stringify([[process.execPath, join(repo, "scripts", script), ...args], steps])], { env: { ...env, TERM: "xterm", ...extra }, stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("exit", (code) => done({ code, out }));
  });

const write = (path, content) => {
  mkdirSync(join(work, path, ".."), { recursive: true });
  writeFileSync(join(work, path), content);
};
const site = {};
const server = http.createServer((req, res) => {
  const body = site[req.url.slice(1)];
  res.statusCode = body ? 200 : 404;
  res.end(body);
});

// What the release workflow publishes: the archives, and updates.json with their checksums.
function release(version, { change = () => {} } = {}) {
  const build = join(box.tmp, `build-${version}`);
  rmSync(build, { recursive: true, force: true });
  const top = join(build, `autodom-${version}-share`);
  for (const dir of ["server", "extension", "scripts"]) cpSync(join(work, dir), join(top, dir), { recursive: true });
  change(top);
  execFileSync("zip", ["-qr", "ext.zip", "."], { cwd: join(top, "extension") });
  const zip = readFileSync(join(top, "extension", "ext.zip"));
  rmSync(join(top, "extension", "ext.zip"));
  writeFileSync(join(top, `autodom-chrome-${version}.zip`), zip);
  writeFileSync(join(top, "QUICKSTART.txt"), "generated");
  execFileSync("zip", ["-qr", "share.zip", `autodom-${version}-share`], { cwd: build });
  const share = readFileSync(join(build, "share.zip"));
  site["updates.json"] = JSON.stringify({
    schemaVersion: 1,
    extensionId: "kpjdffgogiajnkajnjneiboaincnaokf",
    version,
    artifacts: {
      zip: { url: `${CANON}/v${version}/autodom-chrome-${version}.zip`, sha256: sha(zip) },
      share: { url: `${CANON}/v${version}/autodom-${version}-share.zip`, sha256: sha(share) },
    },
  });
  site[`v${version}/autodom-chrome-${version}.zip`] = zip;
  site[`v${version}/autodom-${version}-share.zip`] = share;
}
const signed = () => {
  try {
    return JSON.parse(git(["show", "gh-pages:updates-signed.json"], origin));
  } catch {
    return null;
  }
};

test("a key, then a signed release", posix, async (t) => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/`;
  const local = { AUTODOM_UPDATE_METADATA_URL: `${base}updates.json`, AUTODOM_UPDATE_DOWNLOAD_BASE: base };
  const sign = (version, input = `${version}\n${PASS}\n`) => run("sign-release.mjs", [version], input, local);

  mkdirSync(work, { recursive: true });
  git(["init", "-q", "-b", "main"]);
  execFileSync("git", ["init", "-q", "--bare", origin], { env });
  git(["remote", "add", "origin", origin]);
  write("server/index.js", "// server\n");
  write("server/package.json", JSON.stringify({ name: "s", version: "9.0.0" }, null, 2) + "\n");
  write("server/update-keys.json", '{\n  "keys": []\n}\n');
  write("extension/manifest.json", JSON.stringify({ name: "e", version: "9.0.0", key: "PUB" }, null, 2) + "\n");
  write("extension/popup.js", "// popup\n");
  write("scripts/x.sh", "echo x\n");

  // The key.
  for (const [input, why] of [["short\nshort\n", /10 characters/], [`${PASS}\nother words here\n`, /not the same/]]) {
    const no = await run("release-key.mjs", [], input);
    assert.equal(no.code, 1);
    assert.match(no.out, why);
  }
  assert.ok(!existsSync(releaseDir));
  const made = await run("release-key.mjs", [], `${PASS}\n${PASS}\n`);
  assert.equal(made.code, 0, made.out);
  const file = join(releaseDir, "update-key.pem");
  const pem = readFileSync(file, "utf8");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.match(pem, /BEGIN ENCRYPTED PRIVATE KEY/);
  assert.throws(() => createPrivateKey(pem), "not usable without the passphrase");
  assert.ok(!made.out.includes(PASS) && !made.out.includes("PRIVATE KEY-----"));
  const { keys } = JSON.parse(readFileSync(join(work, "server/update-keys.json"), "utf8"));
  assert.equal(keys.length, 1);
  assert.equal((await run("release-key.mjs", [], `${PASS}\n${PASS}\n`)).code, 1, "never overwritten");
  assert.equal(readFileSync(file, "utf8"), pem);

  git(["add", "."]);
  git(["commit", "-qm", "release: 9.0.0"]);
  git(["tag", "v9.0.0"]);
  git(["push", "-q", "origin", "main", "v9.0.0", "main:gh-pages"]);
  const commit = git(["rev-parse", "HEAD"]);

  // What stops a signature.
  release("9.0.0", { change: (top) => writeFileSync(join(top, "server", "index.js"), "// other\n") });
  let r = await sign("9.0.0");
  assert.equal(r.code, 1);
  assert.match(r.out, /not this commit[\s\S]*server\/index\.js differs/);
  release("9.0.0", { change: (top) => writeFileSync(join(top, "server", "extra.js"), "// new\n") });
  assert.match((await sign("9.0.0")).out, /server\/extra\.js is not in the commit/);
  release("9.0.0", { change: (top) => writeFileSync(join(top, "extension", "manifest.json"), JSON.stringify({ name: "e", version: "9.0.0", key: "PUB", permissions: ["all"] })) });
  assert.match((await sign("9.0.0")).out, /extension\/manifest\.json differs/);
  release("9.0.0");
  assert.match((await sign("9.0.0", `no\n${PASS}\n`)).out, /Not signed/);
  assert.match((await sign("9.0.0", `9.0\n${PASS}\n`)).out, /Not signed\. .*9\.0\.0/, "says what to type");
  for (const typed of ["9.0.0", "v9.0.0"]) assert.match((await sign("9.0.0", `${typed}\nwrong passphrase\n`)).out, /passphrase is wrong/, typed);
  assert.match((await sign("9.1.0")).out, /published version is 9\.0\.0/);
  // The tag was moved on GitHub.
  write("server/index.js", "// evil\n");
  git(["commit", "-qam", "evil"]);
  git(["push", "-q", "-f", "origin", "HEAD:refs/tags/v9.0.0"]);
  assert.match((await sign("9.0.0")).out, /Find out why/);
  git(["push", "-q", "-f", "origin", `${commit}:refs/tags/v9.0.0`]);
  git(["reset", "-q", "--hard", commit]);
  assert.equal(signed(), null, "nothing was published so far");

  // In a terminal the question names the answer, and stays when the line is drawn again after a correction.
  const question = "Type 9.0.0 to sign this release: ";
  if (!terminal.skip) {
    r = await type("sign-release.mjs", ["9.0.0"], [[question, "9.0\r"]], local);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /Not signed/);
    assert.ok(!r.out.includes("Passphrase"), r.out);
    assert.equal(signed(), null);
  }

  // The signature.
  r = terminal.skip ? await sign("9.0.0") : await type("sign-release.mjs", ["9.0.0"], [[question, "v9.0.1\x7f0\r"], ["Passphrase: ", `${PASS}\r`]], local);
  assert.equal(r.code, 0, r.out);
  if (!terminal.skip) assert.ok(r.out.split(question).length > 2, "the question is still there after a correction");
  assert.match(r.out, /release: 9\.0\.0/, "shows what is signed");
  assert.ok(!r.out.includes(PASS));
  const update = verifyUpdate(signed(), keys);
  assert.equal(update.version, "9.0.0");
  assert.equal(update.commit, commit);
  assert.equal(update.artifacts.share.sha256, JSON.parse(site["updates.json"]).artifacts.share.sha256);
  assert.equal(git(["status", "--porcelain"]), "", "the checkout is as it was");
  assert.equal(git(["worktree", "list"]).split("\n").length, 1);

  // A release that forgot the key would leave its installs without a way to check the next one.
  write("server/update-keys.json", '{\n  "keys": []\n}\n');
  write("server/package.json", JSON.stringify({ name: "s", version: "9.1.0" }, null, 2) + "\n");
  write("extension/manifest.json", JSON.stringify({ name: "e", version: "9.1.0", key: "PUB" }, null, 2) + "\n");
  git(["commit", "-qam", "release: 9.1.0"]);
  git(["tag", "v9.1.0"]);
  git(["push", "-q", "origin", "main", "v9.1.0"]);
  release("9.1.0");
  assert.match((await sign("9.1.0")).out, /does not carry your public key/);
  assert.equal(verifyUpdate(signed(), keys).version, "9.0.0");
});
