// How the signed Firefox add-on is published: the opt-in jobs of release.yml, the update channel, the texts
// for Mozilla's reviewers and its page; and scripts/dev-firefox.mjs with a stand-in for Firefox. Nothing
// here uses the network, a real Firefox or a real profile.
import box from "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FIREFOX_ID, toFirefoxManifest } from "../scripts/firefox-manifest.mjs";
import { FIREFOX_UPDATES_URL, FIREFOX_XPI_URL } from "../server/setup/mozilla.js";
import { FIREFOX_ADDON_MIN } from "../server/setup/platform.js";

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
      [FIREFOX_ID]: {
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

test("the add-on, setup and the workflow mean the same channel and the same file", () => {
  const { gecko } = toFirefoxManifest(JSON.parse(read("extension", "manifest.json"))).browser_specific_settings;
  assert.equal(gecko.update_url, `${CHANNEL}/firefox-updates.json`);
  assert.equal(FIREFOX_UPDATES_URL, gecko.update_url);
  assert.equal(FIREFOX_XPI_URL, `${CHANNEL}/autodom-firefox.xpi`);
});

test("the guard lets a first version in, and no older one; the ID up to 10.0.0 does not count", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-"));
  const guard = async (id, live, version) => {
    const file = join(dir, "firefox-updates.json");
    writeFileSync(file, JSON.stringify({ addons: { [id]: { updates: [{ version: live }] } } }));
    return (await node([join(REPO, "scripts", "firefox-channel-guard.mjs"), file, version])).code;
  };
  assert.equal(await guard(FIREFOX_ID, "9.0.0", "9.0.1"), 0);
  assert.equal(await guard(FIREFOX_ID, "9.0.0", "9.0.0"), 0);
  assert.equal(await guard(FIREFOX_ID, "9.0.1", "9.0.0"), 1);
  assert.equal(await guard("autodom@eziocode.github.io", "10.0.0", "9.0.0"), 0);
});

// ─── verify-update-channel.mjs --firefox ─────────────────────

const XPI_LINK = `${CHANNEL}/autodom-firefox.xpi`;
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
  const pages = { [`${CHANNEL}/firefox-updates.json`]: channel(update), [link]: "signed", [XPI_LINK]: "signed" };
  const good = await verify(pages);
  assert.equal(good.code, 0, good.stderr);
  assert.match(good.stdout, /OK Firefox v9\.8\.7/);

  for (const [change, reason] of [
    [{ [`${CHANNEL}/firefox-updates.json`]: channel({ ...update, version: "9.8.6" }) }, /9\.8\.6 != expected 9\.8\.7/],
    [{ [link]: "changed" }, /SHA-256 mismatch/],
    [{ [XPI_LINK]: "older" }, /SHA-256 mismatch/],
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

const firefoxJobs = ["firefox-build", "firefox-sign", "firefox"];

test("nothing is signed unless the person who starts the workflow turns it on", () => {
  assert.match(release, /\n      sign_firefox:\n(?: {8}.*\n)*? {8}type: boolean\n/);
  assert.match(release, /\n      sign_firefox:\n(?: {8}.*\n)*? {8}default: false\n/);
  for (const name of firefoxJobs) assert.match(head(name), /^    if: inputs\.sign_firefox == true/m, name);
});

test("a Firefox run is only the Firefox jobs: nothing of the Chromium release runs", () => {
  assert.deepEqual(jobNames, ["build", "sign", "release", ...firefoxJobs, "npm"]);
  assert.match(head("build"), /^    if: inputs\.sign_firefox != true$/m);
  // A job whose `needs` was skipped is skipped too, as long as it has no condition of its own.
  for (const [name, needs] of [["sign", /build/], ["release", /build.*sign/], ["npm", /release/]]) {
    assert.match(head(name).match(/^    needs: (.*)$/m)[1], needs, name);
    assert.doesNotMatch(head(name), /^    if:/m, name);
  }
  // And the other way round: a normal release skips them.
  assert.doesNotMatch(head("firefox-build"), /^    needs:/m);
  assert.match(head("firefox-sign"), /^    needs: firefox-build$/m);
  assert.match(head("firefox"), /^    needs: \[firefox-build, firefox-sign\]$/m);
  assert.match(head("firefox"), /needs\.firefox-sign\.result == 'success' \|\| needs\.firefox-build\.outputs\.signed == 'true'/);
  // They sign what was released: the release must exist, and its tag is what each of them checks out.
  assert.match(job("firefox-build"), /gh release view "v\$\{VERSION\}"/);
  assert.match(job("firefox-build"), /ref: refs\/tags\/v\$\{\{ steps\.ver\.outputs\.version \}\}/);
  for (const name of ["firefox-sign", "firefox"]) assert.match(job(name), /ref: refs\/tags\/v\$\{\{ needs\.firefox-build\.outputs\.version \}\}/);
});

test("only the signing step gets the keys, and web-ext is installed and run in no other job", () => {
  const sign = job("firefox-sign");
  const outside = release.slice(release.indexOf("\njobs:")).replace(sign, "").replace(/#.*/g, "");
  assert.doesNotMatch(outside, /web-ext|AMO_|sign-firefox/i);
  const steps = sign.split(/\n      - name: /).slice(1);
  const step = steps.filter((s) => s.includes("AMO_"));
  assert.equal(step.length, 1);
  assert.match(step[0], /^ {8}run: node scripts\/sign-firefox\.mjs --version "\$V" --build dist\/firefox --out "dist\/autodom-firefox-\$\{V\}\.xpi" --yes$/m);
  assert.match(steps.find((s) => s.startsWith("Install web-ext")), /^ {8}run: npm ci --ignore-scripts --prefix tools\/web-ext$/m);
  // The file is looked at again where it is published, by a job that has no keys.
  assert.match(job("firefox"), /node scripts\/check-signed-firefox\.mjs --xpi "dist\/autodom-firefox-\$\{V\}\.xpi" --build dist\/firefox/);
});

test("only the last Firefox job writes, and nothing of the Chromium release", () => {
  for (const name of firefoxJobs) {
    assert.match(head(name), name === "firefox" ? /permissions:\n      contents: write/ : /permissions:\n      contents: read$/m, name);
    assert.doesNotMatch(job(name), /(?<!firefox-)updates\.(?:xml|json)|\.crx|CHROME_/, name);
    if (name !== "firefox") assert.doesNotMatch(job(name), /gh release (?:upload|create|edit)|git push/, name);
  }
});

test("web-ext is pinned, with a checksum for everything that it needs", () => {
  const { dependencies } = JSON.parse(read("tools", "web-ext", "package.json"));
  const { packages } = JSON.parse(read("tools", "web-ext", "package-lock.json"));
  assert.match(dependencies["web-ext"], /^\d+\.\d+\.\d+$/);
  assert.equal(packages["node_modules/web-ext"].version, dependencies["web-ext"]);
  for (const [name, p] of Object.entries(packages)) if (name) assert.ok(p.integrity && p.resolved.startsWith("https://registry.npmjs.org/"), name);
});

// ─── Notes for Mozilla's reviewers ───────────────────────────

test("the review notes cover the bridge, the page-code tools and every declared data type", () => {
  const notes = read("docs", "FIREFOX-REVIEW-NOTES.md");
  const { gecko } = toFirefoxManifest(JSON.parse(read("extension", "manifest.json"))).browser_specific_settings;
  for (const type of gecko.data_collection_permissions.required) assert.ok(notes.includes(`\`${type}\``), type);
  for (const tool of ["execute_code", "evaluate_script", "execute_async_script"]) assert.ok(notes.includes(`\`${tool}\``), tool);
  assert.match(notes, /127\.0\.0\.1/);
  assert.match(notes, /native messaging/i);
  // Mozilla counts a line break as two characters.
  const { length } = notes.trim().replaceAll("\n", "\r\n");
  assert.ok(length <= 3000, `${length} characters`);
});

// The text under "## Release notes <version>", or null.
function releaseNotes(listing, version) {
  const own = `\n${listing}`.split("\n## ").slice(1).find((text) => text.split("\n", 1)[0].trim() === `Release notes ${version}`);
  return own?.slice(own.indexOf("\n")).trim() || null;
}

test("the texts for the page fit, and the version in the manifest has release notes", () => {
  const listing = read("docs", "FIREFOX-LISTING.md");
  const { version } = JSON.parse(read("extension", "manifest.json"));
  // The first version that the page can have; later ones get their section when they are submitted.
  assert.ok(releaseNotes(listing, FIREFOX_ADDON_MIN));
  if (version === FIREFOX_ADDON_MIN) assert.ok(releaseNotes(listing, version));
  const summary = listing.split("\n## Summary\n")[1].split("\n## ")[0].split("\n").filter((l) => l.startsWith("> ")).map((l) => l.slice(2)).join(" ");
  assert.ok(summary.length > 50 && summary.length <= 250, `${summary.length} characters`);
  assert.ok(!listing.includes(FIREFOX_ID));
  // Shown as they are: no Markdown, and a line break only where a line ends.
  for (const text of [releaseNotes(listing, FIREFOX_ADDON_MIN), listing.split("\n## Privacy policy\n")[1]]) {
    assert.doesNotMatch(text, /[*`#>]|\]\(|^ /m);
  }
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
      : packet({ from: "addons1", addon: { id: "addon@test" } });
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
