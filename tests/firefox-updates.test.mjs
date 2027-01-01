// The Firefox update channel (firefox-updates.json), the opt-in signing job of release.yml, the
// notes for Mozilla's reviewers, and scripts/dev-firefox.mjs with a stand-in for Firefox. Nothing
// here uses the network, a real Firefox or a real profile.
import box from "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FIREFOX_ID, toFirefoxManifest } from "../scripts/firefox-manifest.mjs";
import { FIREFOX_ADDON_URL } from "../server/setup/platform.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (...path) => readFileSync(join(REPO, ...path), "utf8");
const CHANNEL = "https://eziocode.github.io/autodom-extension";
const V = "9.8.7";
const RELEASE = `https://github.com/eziocode/autodom-extension/releases/download/v${V}`;
const XPI = ["--xpi-url", `${RELEASE}/autodom-firefox-${V}.xpi`, "--xpi-sha256", "D".repeat(64)];
const CHROMIUM = [
  "--extension-id", "kpjdffgogiajnkajnjneiboaincnaokf",
  "--crx-url", `${RELEASE}/autodom-${V}.crx`, "--crx-sha256", "a".repeat(64),
  "--zip-url", `${RELEASE}/autodom-chrome-${V}.zip`, "--zip-sha256", "b".repeat(64),
  "--share-url", `${RELEASE}/autodom-${V}-share.zip`, "--share-sha256", "c".repeat(64),
  "--published-at", "2026-07-16T00:00:00.000Z",
];

// Never rejects: { code, stdout, stderr }.
function node(args, options = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, args, options, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
}

async function manifests(args) {
  const out = mkdtempSync(join(tmpdir(), "channel-"));
  const run = await node([join(REPO, "scripts", "build-update-manifests.mjs"), "--version", V, "--out-dir", out, ...args]);
  const files = Object.fromEntries(readdirSync(out).map((name) => [name, readFileSync(join(out, name), "utf8")]));
  return { ...run, files };
}

// What 8.6.2 publishes for these inputs.
const UPDATES_XML = `<?xml version='1.0' encoding='UTF-8'?>
<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>
  <app appid='kpjdffgogiajnkajnjneiboaincnaokf'>
    <updatecheck codebase='${RELEASE}/autodom-${V}.crx' version='${V}' />
  </app>
</gupdate>
`;
const UPDATES_JSON = `{
  "schemaVersion": 1,
  "extensionId": "kpjdffgogiajnkajnjneiboaincnaokf",
  "version": "${V}",
  "publishedAt": "2026-07-16T00:00:00.000Z",
  "artifacts": {
    "crx": {
      "url": "${RELEASE}/autodom-${V}.crx",
      "sha256": "${"a".repeat(64)}"
    },
    "zip": {
      "url": "${RELEASE}/autodom-chrome-${V}.zip",
      "sha256": "${"b".repeat(64)}"
    },
    "share": {
      "url": "${RELEASE}/autodom-${V}-share.zip",
      "sha256": "${"c".repeat(64)}"
    }
  }
}
`;

test("firefox-updates.json has the shape Firefox reads, and is written on its own", async () => {
  const { code, files, stderr } = await manifests(XPI);
  assert.equal(code, 0, stderr);
  assert.deepEqual(Object.keys(files), ["firefox-updates.json"]);
  assert.deepEqual(JSON.parse(files["firefox-updates.json"]), {
    addons: {
      "autodom@eziocode.github.io": {
        updates: [{ version: V, update_link: `${RELEASE}/autodom-firefox-${V}.xpi`, update_hash: `sha256:${"d".repeat(64)}` }],
      },
    },
  });
});

test("the Chromium files stay byte for byte the same, with and without a Firefox add-on", async () => {
  const without = await manifests(CHROMIUM);
  assert.deepEqual(without.files, { "updates.xml": UPDATES_XML, "updates.json": UPDATES_JSON });
  const { "firefox-updates.json": firefox, ...rest } = (await manifests([...CHROMIUM, ...XPI])).files;
  assert.ok(firefox);
  assert.deepEqual(rest, without.files);
});

test("a wrong Firefox input writes nothing", async () => {
  for (const [args, reason] of [
    [["--xpi-url", "http://x.test/a.xpi", "--xpi-sha256", "d".repeat(64)], /XPI URL must use HTTPS/],
    [["--xpi-url", "https://x.test/a.xpi", "--xpi-sha256", "bad"], /XPI SHA-256/],
    [["--xpi-url", "https://x.test/a.xpi"], /--xpi-sha256/],
    [["--xpi-sha256", "d".repeat(64)], /--xpi-url/],
    // Half of the Chromium inputs is a mistake, not a Firefox-only run.
    [[...XPI, "--crx-url", "https://x.test/a.crx"], /missing --crx-sha256/],
  ]) {
    const { code, files, stderr } = await manifests(args);
    assert.equal(code, 2, args.join(" "));
    assert.match(stderr, reason);
    assert.deepEqual(files, {});
  }
});

test("the add-on asks for the file that the release publishes", () => {
  const { gecko } = toFirefoxManifest(JSON.parse(read("extension", "manifest.json"))).browser_specific_settings;
  assert.equal(gecko.update_url, `${CHANNEL}/firefox-updates.json`);
  assert.equal(gecko.id, FIREFOX_ID);
  assert.equal(FIREFOX_ADDON_URL, `${CHANNEL}/autodom-firefox.xpi`);
});

// ─── verify-update-channel.mjs --firefox ─────────────────────

async function verify(pages, args = [CHANNEL, V, "--firefox"]) {
  const stub = `globalThis.fetch = async (url) => {
    const page = ${JSON.stringify(pages)}[url];
    return page === undefined ? new Response("", { status: 404 }) : new Response(page);
  };`;
  return node(["--import", `data:text/javascript,${encodeURIComponent(stub)}`, join(REPO, "scripts", "verify-update-channel.mjs"), ...args]);
}

test("the live check accepts a right Firefox channel and names what is wrong with another", async () => {
  const link = `${RELEASE}/autodom-firefox-${V}.xpi`;
  const channel = (update) => JSON.stringify({ addons: { [FIREFOX_ID]: { updates: [update] } } });
  const update = { version: V, update_link: link, update_hash: `sha256:${createHash("sha256").update("signed").digest("hex")}` };
  const pages = { [`${CHANNEL}/firefox-updates.json`]: channel(update), [link]: "signed", [FIREFOX_ADDON_URL]: "signed" };
  const good = await verify(pages);
  assert.equal(good.code, 0, good.stderr);
  assert.match(good.stdout, /OK Firefox v9\.8\.7/);

  for (const [change, reason] of [
    [{ [`${CHANNEL}/firefox-updates.json`]: channel({ ...update, version: "9.8.6" }) }, /9\.8\.6 != expected 9\.8\.7/],
    [{ [link]: "changed" }, /SHA-256 mismatch/],
    [{ [FIREFOX_ADDON_URL]: "older" }, /SHA-256 mismatch/],
    [{ [`${CHANNEL}/firefox-updates.json`]: undefined }, /HTTP 404/],
  ]) {
    const bad = await verify({ ...pages, ...change });
    assert.notEqual(bad.code, 0);
    assert.match(bad.stderr, reason);
  }
});

// ─── release.yml ─────────────────────────────────────────────

const release = read(".github", "workflows", "release.yml");
function job(name) {
  const [, body] = release.split(new RegExp(`\\n  ${name}:\\n`));
  assert.ok(body, `release.yml has a ${name} job`);
  return body.split(/\n  [a-z-]+:\n/)[0];
}

const jobNames = [...release.slice(release.indexOf("\njobs:")).matchAll(/^  ([a-z-]+):$/gm)].map((m) => m[1]);
const head = (name) => job(name).split("\n    steps:")[0];

test("signing is off unless the person who starts the workflow turns it on", () => {
  assert.match(release, /\n      sign_firefox:\n(?: {8}.*\n)*? {8}type: boolean\n/);
  assert.match(release, /\n      sign_firefox:\n(?: {8}.*\n)*? {8}default: false\n/);
  assert.match(head("firefox-build"), /^    if: inputs\.sign_firefox == true$/m);
});

test("a signing run is only the Firefox jobs: nothing of the Chromium release runs", () => {
  assert.deepEqual(jobNames, ["build", "sign", "release", "firefox-build", "firefox-sign", "firefox", "npm"]);
  assert.match(head("build"), /^    if: inputs\.sign_firefox != true$/m);
  // A job whose `needs` was skipped is skipped too, as long as it has no condition of its own.
  for (const [name, needs] of [["sign", /build/], ["release", /build.*sign/], ["npm", /release/]]) {
    assert.match(head(name).match(/^    needs: (.*)$/m)[1], needs, name);
    assert.doesNotMatch(head(name), /^    if:/m, name);
  }
  // And the other way round: a normal release skips all three.
  assert.doesNotMatch(head("firefox-build"), /^    needs:/m);
  assert.match(head("firefox-sign"), /^    needs: firefox-build$/m);
  assert.doesNotMatch(head("firefox-sign"), /always\(\)|cancelled\(\)/);
  assert.match(head("firefox"), /^    needs: \[firefox-build, firefox-sign\]$/m);
  assert.match(head("firefox"), /^    if: inputs\.sign_firefox == true && !cancelled\(\) && needs\.firefox-build\.result == 'success' && \(needs\.firefox-sign\.result == 'success' \|\| needs\.firefox-build\.outputs\.signed == 'true'\)$/m);
  // They sign what was released: the release must exist, and its tag is what each of them checks out.
  assert.match(job("firefox-build"), /gh release view "v\$\{VERSION\}"/);
  assert.match(job("firefox-build"), /ref: refs\/tags\/v\$\{\{ steps\.ver\.outputs\.version \}\}/);
  for (const name of ["firefox-sign", "firefox"]) assert.match(job(name), /ref: refs\/tags\/v\$\{\{ needs\.firefox-build\.outputs\.version \}\}/, name);
});

test("only the signing step talks to Mozilla", () => {
  const signing = job("firefox-sign");
  const outside = release.slice(release.indexOf("\njobs:")).replace(signing, "").replace(/#.*/g, "").replace(/META-INF\/mozilla|Mozilla signature/g, "");
  assert.doesNotMatch(outside, /web-ext|mozilla|AMO_|sign-firefox/i);
  const steps = signing.split(/\n      - name: /).slice(1);
  const step = steps.filter((s) => s.includes("AMO_"));
  assert.equal(step.length, 1);
  assert.match(step[0], /^ {8}run: node scripts\/sign-firefox\.mjs --zip "dist\/autodom-firefox-\$\{V\}\.zip" --notes docs\/FIREFOX-REVIEW-NOTES\.md --out "dist\/autodom-firefox-\$\{V\}\.xpi"$/m);
  // Mozilla takes a version once: a second run uses the add-on that was signed before.
  assert.match(head("firefox-sign"), /^    if: inputs\.sign_firefox == true && needs\.firefox-build\.outputs\.signed != 'true'$/m);
  assert.match(job("firefox-build"), /signed: \$\{\{ steps\.earlier\.outputs\.signed \}\}/);
});

test("what is published is what the tag builds, also when a person attached the add-on", () => {
  const steps = job("firefox").split(/\n      - name: /);
  const at = (text) => steps.findIndex((s) => s.includes(text));
  const check = steps[at("check-signed-firefox.mjs")];
  assert.match(check, /node scripts\/build-extensions\.mjs\n/);
  assert.match(check, /--xpi "dist\/autodom-firefox-\$\{V\}\.xpi" --build dist\/firefox/);
  assert.doesNotMatch(check, /^        if:/m, "always");
  for (const later of ["gh release upload", "git push"]) assert.ok(at("check-signed-firefox.mjs") < at(later), later);
});

test("the Firefox jobs publish the Firefox files and leave the Chromium ones alone", () => {
  const firefox = job("firefox");
  assert.match(firefox, /autodom-firefox-\$\{V\}\.xpi/);
  assert.match(firefox, /--xpi-url "https:\/\/github\.com\/\$\{AUTODOM_REPO_SLUG\}\/releases\/download\/v\$\{V\}\/autodom-firefox-\$\{V\}\.xpi"/);
  assert.match(firefox, /git add firefox-updates\.json autodom-firefox\.xpi/);
  assert.match(firefox, /verify-update-channel\.mjs .*"\$V" --firefox/);
  for (const name of ["firefox-build", "firefox-sign", "firefox"]) assert.doesNotMatch(job(name), /updates\.xml|[^-]updates\.json|updates-signed|autodom-chrome|\.crx|--crx|CHROME_|gh release create|--clobber/, name);
});

// Runs the job's own shell steps against a gh-pages branch in a temporary repository.
function publish(version, live) {
  const root = mkdtempSync(join(tmpdir(), "pages-"));
  const work = join(root, "work");
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.test", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  mkdirSync(join(work, "server"), { recursive: true });
  cpSync(join(REPO, "scripts"), join(work, "scripts"), { recursive: true });
  for (const file of ["update-utils.js", "cli-resolver.js"]) cpSync(join(REPO, "server", file), join(work, "server", file));
  cpSync(join(REPO, "server", "package.json"), join(work, "server", "package.json"));
  mkdirSync(join(work, "extension"));
  cpSync(join(REPO, "extension", "manifest.json"), join(work, "extension", "manifest.json"));
  const pages = { "updates.xml": "<live/>", "updates.json": "{}", ...(live ? { "firefox-updates.json": live, "autodom-firefox.xpi": "live" } : {}) };
  git(root, "init", "-q", "--bare", "origin.git");
  git(root, "init", "-q", "-b", "gh-pages", "pages");
  for (const [name, text] of Object.entries(pages)) writeFileSync(join(root, "pages", name), text);
  git(join(root, "pages"), "add", ".");
  git(join(root, "pages"), "commit", "-qm", "live");
  git(join(root, "pages"), "push", "-q", join(root, "origin.git"), "gh-pages");
  git(work, "init", "-q", "-b", "main");
  git(work, "commit", "-qm", "main", "--allow-empty");
  git(work, "remote", "add", "origin", join(root, "origin.git"));
  mkdirSync(join(work, "dist"));
  writeFileSync(join(work, "dist", `autodom-firefox-${version}.xpi`), "signed");

  const steps = `${job("firefox-build")}\n${job("firefox")}`.split(/\n      - name: /);
  const names = ["Refuse a version older than the live one", "Publish the Firefox update channel"];
  let result = { status: 0 };
  let last = "";
  for (const name of names) {
    const step = steps.find((s) => s.startsWith(name));
    assert.ok(step, name);
    // Each job starts from a checkout of its own.
    if (name === names[1] && existsSync(join(work, "gh-pages-publish"))) git(work, "worktree", "remove", "--force", "gh-pages-publish");
    const script = step.split("run: |\n")[1].replace(/^ {10}/gm, "");
    last = name;
    result = spawnSync("bash", ["-e", "-c", script], { cwd: work, encoding: "utf8", env: { ...process.env, V: version, AUTODOM_REPO_SLUG: "eziocode/autodom-extension" } });
    if (result.status !== 0) break;
  }
  const show = (name) => git(join(root, "origin.git"), "show", `gh-pages:${name}`);
  const now = Object.fromEntries(git(join(root, "origin.git"), "ls-tree", "--name-only", "gh-pages").split("\n").filter(Boolean).map((n) => [n, show(n)]));
  return { ...result, last, before: pages, now };
}
const channelFile = (version) => JSON.stringify({ addons: { [FIREFOX_ID]: { updates: [{ version, update_link: "https://x.test/a.xpi", update_hash: "sha256:00" }] } } });

test("publishing changes the two Firefox files and nothing else on gh-pages", { skip: process.platform === "win32" }, () => {
  for (const live of [undefined, channelFile("9.8.6"), channelFile(V)]) {
    const { status, stderr, before, now } = publish(V, live);
    assert.equal(status, 0, stderr);
    assert.deepEqual(Object.keys(now).sort(), ["autodom-firefox.xpi", "firefox-updates.json", "updates.json", "updates.xml"]);
    for (const name of ["updates.xml", "updates.json"]) assert.equal(now[name], before[name], name);
    assert.equal(now["autodom-firefox.xpi"], "signed");
    assert.equal(JSON.parse(now["firefox-updates.json"]).addons[FIREFOX_ID].updates[0].version, V);
  }
});

test("the version guard counts numbers, also from 8 to 9 and from 9 to 10", { skip: process.platform === "win32" }, () => {
  for (const [version, live, status] of [["9.0.0", "8.6.2", 0], ["9.0.0", "9.0.0", 0], ["10.0.0", "9.0.0", 0], ["8.6.2", "9.0.0", 1], ["9.0.0", "10.0.0", 1]]) {
    assert.equal(publish(version, channelFile(live)).status, status, `${version} after ${live}`);
  }
});

test("a version below the live Firefox one is refused before anything is signed", { skip: process.platform === "win32" }, () => {
  const { status, stderr, last, before, now } = publish("9.8.7", channelFile("9.8.10"));
  assert.equal(status, 1);
  assert.match(stderr, /9\.8\.7 is older than the live Firefox version 9\.8\.10/);
  assert.equal(last, "Refuse a version older than the live one");
  assert.deepEqual(now, before);
  assert.ok(job("firefox-build").includes(last), "in the job before the one that signs");
  const firefox = job("firefox");
  // Asked again with the branch as it is at that moment: signing can take a quarter of an hour.
  assert.match(firefox.split("- name: Publish the Firefox update channel")[1], /git fetch [\s\S]*firefox-channel-guard\.mjs/);
});

// ─── Notes for Mozilla's reviewers ───────────────────────────

test("the review notes cover the bridge, the page-code tools and every declared data type", () => {
  const notes = read("docs", "FIREFOX-REVIEW-NOTES.md");
  const { gecko } = toFirefoxManifest(JSON.parse(read("extension", "manifest.json"))).browser_specific_settings;
  for (const type of gecko.data_collection_permissions.required) assert.ok(notes.includes(`\`${type}\``), type);
  for (const tool of ["execute_code", "evaluate_script", "execute_async_script"]) assert.ok(notes.includes(`\`${tool}\``), tool);
  assert.match(notes, /127\.0\.0\.1/);
  assert.match(notes, /native messaging/i);
  assert.ok(job("firefox-sign").includes("docs/FIREFOX-REVIEW-NOTES.md"), "sent with the version");
  assert.ok(notes.length <= 3000, `${notes.length} characters`);
});

test("build output is ignored by git", () => {
  assert.ok(read(".gitignore").split("\n").includes("/dist/"));
});

// ─── scripts/dev-firefox.mjs ─────────────────────────────────

// Takes the place of Firefox: answers its remote debugging protocol and writes down what it got.
const FAKE_FIREFOX = `#!${process.execPath}
const fs = require("node:fs"), net = require("node:net"), path = require("node:path");
const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const profile = arg("--profile");
const seen = { args: process.argv.slice(2), pid: process.pid, profile, prefs: fs.readFileSync(path.join(profile, "user.js"), "utf8") };
const save = () => fs.writeFileSync(process.env.FAKE_RECORD, JSON.stringify(seen));
save();
if (process.env.FAKE_MODE === "exits") process.exit(3);
const packet = (o) => { const s = JSON.stringify(o); return Buffer.byteLength(s) + ":" + s; };
net.createServer((socket) => {
  socket.write(packet({ from: "root", applicationType: "browser" }));
  let text = "";
  socket.on("data", (d) => {
    text += d;
    const m = /^(\\d+):/.exec(text);
    if (!m || text.length < m[0].length + Number(m[1])) return;
    const msg = JSON.parse(text.slice(m[0].length));
    text = "";
    if (process.env.FAKE_MODE === "garbles") return socket.write("9:{not json");
    if (msg.type === "getRoot") return socket.write(packet({ from: "root", addonsActor: "addons1" }));
    seen.install = msg; save();
    // In two pieces, as a network may deliver it.
    const reply = process.env.FAKE_MODE === "refuses"
      ? packet({ from: "addons1", error: "unknownError", message: "Could not install add-on: bad manifest" })
      : packet({ from: "addons1", addon: { id: "autodom@eziocode.github.io" } });
    socket.write(reply.slice(0, 7)); setTimeout(() => socket.write(reply.slice(7)), 20);
    if (process.env.FAKE_MODE === "closes") setTimeout(() => process.exit(0), 200);
  });
}).listen(Number(arg("--start-debugger-server")), "127.0.0.1");
`;

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

let checkout;
// Runs a copy of the script, so the build does not write to dist/ here.
function devFirefox(mode, { onLoaded } = {}) {
  if (!checkout) {
    checkout = mkdtempSync(join(tmpdir(), "dev firefox-")); // the space is deliberate
    for (const dir of ["scripts", "extension"]) cpSync(join(REPO, dir), join(checkout, dir), { recursive: true });
    writeFileSync(join(checkout, "firefox"), FAKE_FIREFOX, { mode: 0o755 });
  }
  const temp = mkdtempSync(join(box.tmp, "run-"));
  writeFileSync(join(temp, "not-ours"), "keep");
  const record = join(checkout, `${mode}.json`);
  const child = spawn(process.execPath, [join(checkout, "scripts", "dev-firefox.mjs"), "--headless"], {
    env: { ...process.env, TMPDIR: temp, FIREFOX_BIN: join(checkout, "firefox"), FAKE_RECORD: record, FAKE_MODE: mode },
  });
  let output = "";
  let told = false;
  const collect = (d) => {
    output += d;
    if (!told && /AutoDOM is loaded/.test(output)) {
      told = true;
      onLoaded?.(child);
    }
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  return new Promise((resolve) => {
    child.once("close", (code) => resolve({ code, output, left: readdirSync(temp), seen: existsSync(record) ? JSON.parse(readFileSync(record, "utf8")) : null }));
  });
}

const posix = { skip: process.platform === "win32" };

test("dev-firefox builds, loads the add-on for the session and removes only its profile", posix, async () => {
  const { code, output, left, seen } = await devFirefox("closes");
  assert.equal(code, 0, output);
  assert.deepEqual(left, ["not-ours"]);
  assert.ok(seen.profile.startsWith(box.tmp), seen.profile);
  for (const arg of ["--no-remote", "--headless"]) assert.ok(seen.args.includes(arg), arg);
  assert.match(seen.prefs, /user_pref\("devtools\.debugger\.remote-enabled", true\);/);
  assert.deepEqual(seen.install, { to: "addons1", type: "installTemporaryAddon", addonPath: join(checkout, "dist", "firefox"), openDevTools: false });
  assert.ok(existsSync(join(checkout, "dist", "firefox", "manifest.json")));
  assert.match(output, /gone when Firefox closes/);
});

test("dev-firefox stops Firefox and cleans up after Ctrl-C", posix, async () => {
  const { left, seen } = await devFirefox("stays", { onLoaded: (child) => child.kill("SIGINT") });
  assert.deepEqual(left, ["not-ours"]);
  assert.equal(alive(seen.pid), false);
});

test("dev-firefox reports a refused add-on, and a Firefox that does not start", posix, async () => {
  const refused = await devFirefox("refuses");
  assert.equal(refused.code, 1);
  assert.match(refused.output, /bad manifest/);
  assert.equal(alive(refused.seen.pid), false);
  assert.deepEqual(refused.left, ["not-ours"]);

  const dead = await devFirefox("exits");
  assert.equal(dead.code, 1);
  assert.match(dead.output, /Firefox closed before AutoDOM was loaded/);
  assert.deepEqual(dead.left, ["not-ours"]);
});

test("dev-firefox stops Firefox and cleans up when an answer cannot be read", posix, async () => {
  const { code, output, left, seen } = await devFirefox("garbles");
  assert.equal(alive(seen.pid), false);
  assert.deepEqual(left, ["not-ours"]);
  assert.equal(code, 1);
  assert.match(output, /dev-firefox: .*Firefox/);
});
