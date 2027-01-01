// Signing the Firefox add-on (scripts/sign-firefox.mjs, firefox-signer.mjs, firefox-data.mjs) with a signer
// that asks nobody. Nothing here reaches Mozilla: a connection to another computer throws (no-network.mjs).
import box from "./helpers/isolate.cjs"; // first: own home, temp and data folders
import "./helpers/no-network.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { DATA, checkDeclaration } from "../scripts/firefox-data.mjs";
import { FIREFOX_ID, toFirefoxManifest } from "../scripts/firefox-manifest.mjs";
import { cleaner, lintAddon, resultOf, runWebExt, signArgs, WEB_EXT, webExtEnv, webExtSigner } from "../scripts/firefox-signer.mjs";
import { main, readKeys, signRelease } from "../scripts/sign-firefox.mjs";
import { TOOL_TIERS } from "../server/tool-tiers.js";
import { FAKE_FILE, fakeSigner } from "./helpers/fake-signer.mjs";
import { testCa } from "./helpers/test-ca.mjs";
import { zip } from "./helpers/zip.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(REPO, "scripts", "sign-firefox.mjs");
const V = "9.0.0";
const KEYS = { AMO_JWT_ISSUER: "user:1:2", AMO_JWT_SECRET: "the-api-secret" };
const ca = testCa({ id: FIREFOX_ID }); // needs openssl, as the release check does
const { seal } = ca;
const firefoxManifest = (change = () => {}) => {
  const m = toFirefoxManifest({ ...JSON.parse(readFileSync(join(REPO, "extension", "manifest.json"), "utf8")), version: V });
  change(m);
  return m;
};

// A released tag v9.0.0 that was never signed. Each part can be changed. steps: what was asked, in order.
async function sign({ signer = fakeSigner({ state: "signed", seal }), env = KEYS, argv = ["--version", V, "--yes"], manifest = firefoxManifest(), tag = "c1", head = "c1", changes = "", release = { assets: [] }, channel = null, lint = { ok: true, output: "" }, ask = null, before = () => {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sign-"));
  const out = join(dir, "dist", "signed.xpi");
  const build = join(dir, "build");
  mkdirSync(build);
  writeFileSync(join(build, "manifest.json"), JSON.stringify(manifest));
  before(out);
  const steps = [];
  const lines = [];
  const temp = readdirSync(box.tmp);
  const code = await signRelease({
    argv: [...argv, "--out", out], env, signer: { sign: (i) => (steps.push("sign"), signer.sign(i)) }, root: dir,
    git: (...args) => {
      if (args[0] === "status") return changes;
      const at = args.at(-1).startsWith("HEAD") ? head : tag;
      steps.push(args.at(-1).startsWith("HEAD") ? "head" : "tag");
      if (!at) throw new Error("no such ref");
      return `${at}\n`;
    },
    getJson: async (url) => (steps.push(url.includes("api.github.com") ? "release" : "channel"), url.includes("api.github.com") ? release : channel),
    build: () => (steps.push("build"), build),
    lint: async () => (steps.push("lint"), lint),
    ask, log: (text) => lines.push(text), ca: ca.root,
  });
  const text = lines.join("\n");
  assert.ok(!text.includes(KEYS.AMO_JWT_SECRET) && !text.includes(KEYS.AMO_JWT_ISSUER), text);
  assert.deepEqual(readdirSync(box.tmp).filter((f) => !temp.includes(f)), [], "the working folder is gone");
  const made = existsSync(dirname(out)) ? readdirSync(dirname(out)) : [];
  return { code, text, steps, signer, out, made };
}

test("success: the checks in their order, then the signer, then the file", async () => {
  const r = await sign();
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(r.steps, ["tag", "head", "release", "channel", "build", "lint", "sign"]);
  assert.deepEqual(r.made, ["signed.xpi"]);
  const [input] = r.signer.calls;
  assert.deepEqual(input.keys, { issuer: "user:1:2", secret: "the-api-secret" });
  assert.equal(input.version, V);
  assert.doesNotMatch(relative(box.root, input.sourceDir), /(^|\/)\./, "web-ext leaves out what is in a hidden folder");
});

test("missing keys: named, both pairs of names work, and nothing else is done", async () => {
  for (const [env, names] of [[{}, /AMO_JWT_ISSUER or WEB_EXT_API_KEY, and AMO_JWT_SECRET or WEB_EXT_API_SECRET/], [{ AMO_JWT_ISSUER: "user:1:2", AMO_JWT_SECRET: " " }, /: AMO_JWT_SECRET or/]]) {
    const r = await sign({ env });
    assert.equal(r.code, 1);
    assert.match(r.text, names);
    assert.match(r.text, /Nothing was sent/);
    assert.deepEqual(r.steps, []);
  }
  assert.deepEqual(readKeys({ WEB_EXT_API_KEY: "a", WEB_EXT_API_SECRET: "b" }), { keys: { issuer: "a", secret: "b" }, missing: [] });
});

test("rejected, held, timeout, version exists, failed: Mozilla's message, exit code 1, and no file", async () => {
  for (const [state, said] of [["rejected", /Mozilla refused it/], ["held", /held for a review by hand/], ["timeout", /took too long/], ["exists", /has this version already/], ["failed", /did not work/]]) {
    for (const leave of [false, true]) {
      const r = await sign({ signer: fakeSigner({ state, message: "Mozilla's own words: the-api-secret", leave, seal }) });
      assert.equal(r.code, 1, state);
      assert.match(r.text, said);
      assert.match(r.text, /Mozilla's own words: \[hidden\]/);
      assert.match(r.text, /NOT signed/);
      assert.deepEqual(r.made, [], state);
    }
  }
});

test("a file without a signature, or with other content than the build, never counts as signed", async () => {
  for (const [add, why] of [[{}, new RegExp(`${FAKE_FILE}: it carries no signature`)], [{ "META-INF/mozilla.rsa": "x", "META-INF/mozilla.sf": "x", "META-INF/manifest.mf": "x" }, /signature is not good/], [{ seal: 1, "extra.js": "x" }, /extra\.js is not covered/]]) {
    const { seal: sealed, ...files } = add;
    const r = await sign({ signer: fakeSigner({ state: "signed", add: files, ...(sealed && { seal }) }) });
    assert.equal(r.code, 1);
    assert.match(r.text, why);
    assert.match(r.text, /does NOT count as signed[\s\S]*number is used up/);
    assert.deepEqual(r.made, []);
  }
});

test("each check stops it before anything is sent", async () => {
  const published = (version) => ({ addons: { [FIREFOX_ID]: { updates: [{ version }] } } });
  for (const [change, why, last] of [
    [{ tag: null }, /no tag v9\.0\.0/, "tag"],
    [{ head: "c2" }, /this checkout is not v9\.0\.0/, "head"],
    [{ changes: " M scripts/x\n" }, /changes of its own/, "head"],
    [{ release: null }, /not released yet/, "release"],
    [{ release: { assets: [{ name: `autodom-firefox-${V}.xpi` }] } }, /signed already/, "release"],
    [{ channel: published(V) }, /is not new/, "channel"],
    [{ channel: published("9.1.0") }, /9\.1\.0 is signed/, "channel"],
    [{ manifest: firefoxManifest((m) => (m.version = "8.0.0")) }, /build is version 8\.0\.0/, "build"],
    [{ manifest: firefoxManifest((m) => delete m.browser_specific_settings.gecko.id) }, /no gecko\.id/, "build"],
    [{ manifest: firefoxManifest((m) => (m.browser_specific_settings.gecko.id = "b@x.test")) }, /another gecko\.id/, "build"],
    [{ lint: { ok: false, output: "MANIFEST_BAD" } }, /MANIFEST_BAD/, "lint"],
    [{ manifest: firefoxManifest((m) => m.permissions.push("bookmarks")) }, /bookmarksInfo is not declared/, "lint"],
    [{ argv: ["--version", V] }, /no terminal/, "lint"],
    [{ argv: ["--version", V], ask: async () => "9.0.1" }, /not the version/, "lint"],
    [{ argv: ["--version", V, "--signer", "x"] }, /--signer: known are/, undefined],
    [{ argv: ["--yes"] }, /--version X\.Y\.Z is missing/, undefined],
  ]) {
    const r = await sign(change);
    assert.equal(r.code, 1, why);
    assert.match(r.text, why);
    assert.match(r.text, /Nothing was sent/);
    assert.equal(r.steps.at(-1), last, String(why));
    assert.deepEqual(r.made, []);
  }
  assert.equal((await sign({ argv: ["--version", V], ask: async () => ` ${V}\n` })).code, 0);
  assert.equal((await sign({ channel: published("8.9.9") })).code, 0);
  const there = await sign({ before: (out) => (mkdirSync(dirname(out)), writeFileSync(out, "older")) });
  assert.equal(there.code, 1);
  assert.equal(readFileSync(there.out, "utf8"), "older");
});

// ─── The declared data ───────────────────────────────────────

const tools = [...TOOL_TIERS.keys()];

test("the declaration of this add-on fits what AutoDOM does", () => {
  assert.deepEqual(checkDeclaration(firefoxManifest(), tools), []);
});

test("the declaration is wrong in both directions, and for a permission nobody thought about", () => {
  const data = (m) => m.browser_specific_settings.gecko.data_collection_permissions;
  for (const kind of data(firefoxManifest()).required) {
    const less = firefoxManifest((m) => (data(m).required = data(m).required.filter((k) => k !== kind)));
    assert.match(checkDeclaration(less, tools).join("\n"), new RegExp(`${kind} is not declared, but`));
    const row = DATA[kind];
    const without = firefoxManifest((m) => {
      for (const list of ["permissions", "host_permissions"]) m[list] = m[list].filter((p) => !row.permissions.includes(p));
    });
    assert.match(checkDeclaration(without, tools.filter((t) => !row.tools.includes(t))).join("\n"), new RegExp(`${kind} is declared, but no permission`));
  }
  assert.match(checkDeclaration(firefoxManifest((m) => data(m).required.push("healthInfo")), tools).join(), /does not know it/);
  assert.match(checkDeclaration(firefoxManifest((m) => m.permissions.push("proxy")), tools).join(), /the permission proxy is not in/);
  assert.match(checkDeclaration(firefoxManifest((m) => delete m.browser_specific_settings.gecko.data_collection_permissions), tools).join(), /declares no kind/);
});

// ─── The real signer, without Mozilla ────────────────────────

test("what is shown never holds a key, in any form, nor a token made from them", () => {
  const keys = { issuer: "user:12:345", secret: 'se"cret/+=' };
  const clean = cleaner(keys);
  // Made here, so that no scanner takes a token in the source for a real one.
  const jwt = [{ alg: "HS256" }, { iss: keys.issuer }].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).concat("c2lnbmF0dXJl").join(".");
  for (const v of Object.values(keys)) for (const text of [v, encodeURIComponent(v), JSON.stringify(v), Buffer.from(v).toString("base64"), Buffer.from(v).toString("hex")]) {
    const shown = clean(`a ${text} b`);
    assert.match(shown, /^a "?\[hidden\]"? b$/);
  }
  assert.equal(clean(`Authorization: JWT ${jwt}.`), "Authorization: JWT [hidden].");
  assert.equal(cleaner()("nothing to hide"), "nothing to hide");
});

test("web-ext gets the keys by its environment only, and no setting of the user's", () => {
  const env = webExtEnv("/tmp/h", { issuer: "i", secret: "s" }, { PATH: "/bin", HOME: "/real", NODE_OPTIONS: "--x", WEB_EXT_AMO_BASE_URL: "https://x.test", WEB_EXT_API_PROXY: "p", AMO_JWT_SECRET: "s", HTTPS_PROXY: "p" });
  assert.deepEqual(Object.keys(env).filter((k) => /WEB_EXT|AMO|PROXY|NODE/.test(k)), ["WEB_EXT_API_KEY", "WEB_EXT_API_SECRET"]);
  assert.equal(env.HOME, "/tmp/h");
  assert.ok(!("WEB_EXT_API_KEY" in webExtEnv("/tmp/h")), "the lint has no keys");
  const args = signArgs({ sourceDir: "/s", artifactsDir: "/a", timeoutMs: 1 });
  assert.equal(args[args.indexOf("--channel") + 1], "unlisted");
  assert.equal(args[args.indexOf("--amo-base-url") + 1], "https://addons.mozilla.org/api/v5/");
  assert.doesNotMatch(args.join(" "), /key|secret/);
});

test("a run that hangs is stopped, and its lines are cleaned also when they come in pieces", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "web-ext-"));
  const script = join(dir, "stand-in.mjs");
  writeFileSync(script, `process.stdout.write("a the-api-"); setTimeout(() => process.stdout.write("secret b\\nlast the-api-secret"), 50); setInterval(() => {}, 1000);`);
  const shown = [];
  const r = await runWebExt([], { env: webExtEnv(dir), cwd: dir, clean: cleaner({ secret: "the-api-secret" }), log: (l) => shown.push(l), limitMs: 1500, script });
  assert.deepEqual(shown, ["a [hidden] b", "last [hidden]"]);
  assert.equal(r.killed, true);
  assert.equal(resultOf(r).state, "timeout");
});

// A stand-in for Mozilla's server on this computer. answers: "METHOD path" → [status, body].
async function server(t, answers) {
  const seen = [];
  const s = createServer(async (req, res) => {
    for await (const _ of req);
    seen.push(`${req.method} ${req.url}`);
    const [status, body] = answers[`${req.method} ${req.url}`] ?? [404, { detail: "Not found." }];
    res.writeHead(status).end(typeof body === "string" ? body : JSON.stringify(body));
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  t.after(() => (s.closeAllConnections(), s.close()));
  return { seen, base: `http://127.0.0.1:${s.address().port}` };
}

// Mozilla's own texts, from the real web-ext. It is no dependency of AutoDOM: where it is not installed
// (npm ci --ignore-scripts in tools/web-ext), this is left out.
test("the real web-ext against a server of this computer: each end is read right", { skip: !existsSync(WEB_EXT) && "tools/web-ext is not installed" }, async (t) => {
  const API = "/api/v5/addons";
  const put = `PUT ${API}/addon/${FIREFOX_ID}/`;
  const usual = (base) => ({
    [`POST ${API}/upload/`]: [201, { uuid: "u1" }],
    [`GET ${API}/upload/u1/`]: [200, { processed: true, valid: true, uuid: "u1" }],
    [put]: [200, { version: { id: 7, edit_url: "https://amo.test/edit" } }],
    [`GET ${API}/addon/${FIREFOX_ID}/versions/7/`]: [200, { file: { status: "public", url: `${base}/file/signed-9.0.0.xpi` } }],
    "GET /file/signed-9.0.0.xpi": [200, "not really signed"],
  });
  const source = mkdtempSync(join(tmpdir(), "addon-"));
  for (const [name, change, state, message] of [
    ["signed", {}, "signed"],
    ["rejected by the validation", { [`GET ${API}/upload/u1/`]: [200, { processed: true, valid: false, validation: { messages: [{ message: "No." }] } }] }, "rejected", /"message": "No\."/],
    ["refused", { [`POST ${API}/upload/`]: [401, { detail: "the-api-secret is wrong" }] }, "rejected", /Unauthorized[\s\S]*\[hidden\] is wrong/],
    ["disabled", { [put]: [403, { detail: "You do not have permission to perform this action." }] }, "rejected", /do not have permission/],
    ["exists", { [put]: [409, { version: [`Version ${V} already exists.`] }] }, "exists", /already exists/],
    ["held", { [`GET ${API}/addon/${FIREFOX_ID}/versions/7/`]: [200, { file: { status: "unreviewed" } }] }, "held", /https:\/\/amo\.test\/edit/],
    ["timeout", { [`GET ${API}/upload/u1/`]: [200, { processed: false }] }, "timeout", /Validation: timeout exceeded/],
    ["a download that breaks", { "GET /file/signed-9.0.0.xpi": [500, "no"] }, "failed", /Downloading signed-9\.0\.0\.xpi failed/],
    ["busy", { [`POST ${API}/upload/`]: [503, "busy"] }, "failed", /Service Unavailable/],
  ]) await t.test(name, async (t2) => {
    writeFileSync(join(source, "manifest.json"), JSON.stringify(firefoxManifest()));
    const answers = {};
    const s = await server(t2, answers);
    Object.assign(answers, usual(s.base), change);
    const artifactsDir = mkdtempSync(join(tmpdir(), "artifacts-"));
    const copy = mkdtempSync(join(tmpdir(), "source-"));
    writeFileSync(join(copy, "manifest.json"), readFileSync(join(source, "manifest.json")));
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const keys = { issuer: KEYS.AMO_JWT_ISSUER, secret: KEYS.AMO_JWT_SECRET };
    const args = signArgs({ sourceDir: copy, artifactsDir, timeoutMs: 1500 }).map((a) => (a.startsWith("https://addons.mozilla.org") ? `${s.base}/api/v5/` : a));
    // no-network.mjs holds in web-ext too.
    const env = { ...webExtEnv(home, keys), NODE_OPTIONS: process.env.NODE_OPTIONS };
    const r = resultOf(await runWebExt(args, { env, cwd: home, clean: cleaner(keys), limitMs: 30000 }));
    assert.equal(r.state, state, r.message);
    if (message) assert.match(r.message, message);
    assert.equal(r.used === true, name === "a download that breaks");
    assert.ok(!/the-api-secret|user:1:2|eyJ/.test(r.message ?? ""));
    assert.deepEqual(readdirSync(artifactsDir), state === "signed" ? ["signed-9.0.0.xpi"] : []);
    assert.equal(s.seen[0], `POST ${API}/upload/`);
  });
});

// ─── The real signer and the real command, with a stand-in for web-ext ───

// Takes web-ext's place: writes down what it got, and then does what MODE in its folder says.
const WEB_EXT_STAND_IN = `
import { appendFileSync, copyFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const arg = (n) => args[args.indexOf(n) + 1];
const metadata = args.includes("--amo-metadata") ? JSON.parse(readFileSync(arg("--amo-metadata"), "utf8")) : null;
appendFileSync(join(here, "web-ext.log"), JSON.stringify({ pid: process.pid, args, env: process.env, cwd: process.cwd(), metadata, manifest: existsSync(join(arg("--source-dir"), "manifest.json")) }) + "\\n");
const mode = readFileSync(join(here, "MODE"), "utf8");
if (args[0] === "lint") process.exit(mode === "lint" ? 1 : 0);
console.log("key " + process.env.WEB_EXT_API_KEY + " secret " + process.env.WEB_EXT_API_SECRET);
if (mode === "hangs") setInterval(() => {}, 1000);
else if (mode === "refuses") { console.error("WebExtError: Submission failed (2): Forbidden\\n{\\n  \\"detail\\": \\"No.\\"\\n}"); process.exit(1); }
else if (mode !== "nothing") copyFileSync(join(here, "signed.xpi"), join(arg("--artifacts-dir"), "from-mozilla.xpi"));
`;

// A released checkout of v9.0.0 with a build script of its own, in git, and the stand-in beside it.
function checkout(mode) {
  const dir = mkdtempSync(join(tmpdir(), "release-"));
  const root = join(dir, "repo");
  const manifest = JSON.stringify(firefoxManifest());
  for (const d of ["scripts", "docs"]) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, "scripts", "build-extensions.mjs"), `import fs from "node:fs"; fs.mkdirSync("dist/firefox", { recursive: true }); fs.writeFileSync("dist/firefox/manifest.json", ${JSON.stringify(manifest)}); fs.writeFileSync(${JSON.stringify(join(dir, "build.log"))}, JSON.stringify(process.env));`);
  writeFileSync(join(root, "docs", "FIREFOX-REVIEW-NOTES.md"), "for the reviewers");
  writeFileSync(join(root, ".gitignore"), "/dist/\n");
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@x.test", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { cwd: root, stdio: "ignore" });
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "x");
  git("tag", `v${V}`);
  const files = { "manifest.json": manifest };
  writeFileSync(join(dir, "signed.xpi"), zip({ ...files, ...seal(files) }));
  writeFileSync(join(dir, "web-ext.mjs"), WEB_EXT_STAND_IN);
  writeFileSync(join(dir, "MODE"), mode);
  return {
    dir, root, script: join(dir, "web-ext.mjs"), out: join(root, "dist", `autodom-firefox-${V}.xpi`),
    calls: () => (existsSync(join(dir, "web-ext.log")) ? readFileSync(join(dir, "web-ext.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []),
    buildEnv: () => JSON.parse(readFileSync(join(dir, "build.log"), "utf8")),
  };
}
const posix = { skip: process.platform === "win32" };
const holdsKeys = (o) => Object.values(KEYS).some((k) => JSON.stringify(o).includes(k));

test("the whole command, but for Mozilla: who gets the keys, what web-ext is told, what is left", posix, async () => {
  const c = checkout("signs");
  const asked = [];
  const lines = [];
  const env = { ...process.env, ...KEYS, GITHUB_TOKEN: "gh-token", WEB_EXT_AMO_BASE_URL: "http://127.0.0.1:9/", WEB_EXT_API_PROXY: "http://127.0.0.1:9", NODE_OPTIONS: "" };
  const before = readdirSync(box.tmp);
  const code = await main({
    argv: ["--version", V, "--yes"], env, root: c.root, script: c.script, ca: ca.root, log: (l) => lines.push(l),
    fetch: async (url, o) => (asked.push([url, o.headers.Authorization]), url.includes("api.github.com") ? Response.json({ assets: [] }) : new Response("", { status: 404 })),
  });
  const text = lines.join("\n");
  assert.equal(code, 0, text);
  assert.ok(existsSync(c.out));
  assert.match(text, /key \[hidden\] secret \[hidden\]/);
  assert.ok(!holdsKeys(text));
  assert.deepEqual(asked, [[`https://api.github.com/repos/eziocode/autodom-extension/releases/tags/v${V}`, "Bearer gh-token"], ["https://eziocode.github.io/autodom-extension/firefox-updates.json", undefined]]);
  assert.ok(!holdsKeys(c.buildEnv()), "the build does not get the keys");
  assert.ok(!Object.keys(KEYS).some((k) => k in env), "nor anything else that is started later");

  const [lint, sign, ...more] = c.calls();
  assert.deepEqual(more, []);
  assert.equal(lint.args[0], "lint");
  assert.ok(!holdsKeys(lint) && !Object.keys(lint.env).some((k) => /WEB_EXT|GITHUB/.test(k)), "nor does the lint");
  for (const a of ["--self-hosted", "--no-config-discovery"]) assert.ok(lint.args.includes(a), a);
  assert.ok(!holdsKeys(sign.args), "never as an argument");
  assert.deepEqual(Object.keys(sign.env).filter((k) => /WEB_EXT|AMO|GITHUB|PROXY|NODE_OPTIONS/.test(k)).sort(), ["WEB_EXT_API_KEY", "WEB_EXT_API_SECRET"]);
  assert.deepEqual([sign.env.WEB_EXT_API_KEY, sign.env.WEB_EXT_API_SECRET], Object.values(KEYS));
  const value = (name) => sign.args[sign.args.indexOf(name) + 1];
  assert.equal(sign.args[0], "sign");
  assert.equal(value("--channel"), "unlisted");
  assert.equal(value("--amo-base-url"), "https://addons.mozilla.org/api/v5/");
  assert.equal(value("--timeout"), "900000");
  assert.ok(sign.args.includes("--no-config-discovery") && sign.args.includes("--no-input"));
  assert.ok(sign.manifest, "the folder with the add-on");
  assert.deepEqual(sign.metadata, { version: { approval_notes: "for the reviewers" } });
  assert.notEqual(sign.env.HOME, box.home);
  assert.equal(sign.env.NO_UPDATE_NOTIFIER, "1");
  for (const path of [sign.env.HOME, value("--source-dir"), value("--artifacts-dir")]) assert.equal(existsSync(path), false, `${path} is gone`);
  assert.deepEqual(readdirSync(box.tmp).filter((f) => !before.includes(f)), []);
});

test("the whole command when web-ext finds errors, Mozilla refuses, or nothing comes back", posix, async () => {
  for (const [mode, text, calls] of [["lint", /Nothing was sent: web-ext lint/, 1], ["refuses", /Mozilla refused it[\s\S]*"detail": "No\."/, 2], ["nothing", /left 0 files/, 2]]) {
    const c = checkout(mode);
    const lines = [];
    const code = await main({ argv: ["--version", V, "--yes"], env: { ...process.env, ...KEYS }, root: c.root, script: c.script, ca: ca.root, log: (l) => lines.push(l), fetch: async (url) => (url.includes("api.github.com") ? Response.json({}) : new Response("", { status: 404 })) });
    assert.equal(code, 1, mode);
    assert.match(lines.join("\n"), text);
    assert.equal(c.calls().length, calls);
    assert.equal(existsSync(c.out), false);
  }
});

test("the signer by itself: one file, or it is no success", posix, async () => {
  const c = checkout("signs");
  const artifactsDir = join(c.dir, "artifacts");
  const shown = [];
  const input = { sourceDir: c.root, version: V, artifactsDir, keys: { issuer: "i-1", secret: "s-1" }, timeoutMs: 1000, log: (l) => shown.push(l) };
  assert.deepEqual(await webExtSigner.sign(input, { script: c.script }), { state: "signed", xpi: join(artifactsDir, "from-mozilla.xpi") });
  assert.deepEqual(shown, ["key [hidden] secret [hidden]"], "cleaned here already");
  writeFileSync(join(artifactsDir, "another.xpi"), "");
  assert.deepEqual((({ state, used }) => ({ state, used }))(await webExtSigner.sign(input, { script: c.script })), { state: "failed", used: true });
  assert.match((await webExtSigner.sign(input, { script: join(c.dir, "none.mjs") })).message, /web-ext is not installed/);
  await assert.rejects(lintAddon(c.root, { script: join(c.dir, "none.mjs") }), /web-ext is not installed/);
});

test("an error in the signer itself is cleaned too", async () => {
  const dir = mkdtempSync(join(tmpdir(), "signer-"));
  writeFileSync(join(dir, "file"), "");
  // The folder for the result cannot be made below a file, and the error names its path.
  const r = await webExtSigner.sign({ sourceDir: dir, version: V, artifactsDir: join(dir, "file", "the-api-secret"), keys: { issuer: "user:1:2", secret: "the-api-secret" }, log: () => {} });
  assert.equal(r.state, "failed");
  assert.match(r.message, /ENOTDIR.*\[hidden\]/);
  assert.ok(!r.message.includes("the-api-secret"), r.message);
});

// An environment that writes down the name of every variable somebody asks for. "*": all at once.
function watched(env, seen) {
  return new Proxy(env, {
    get: (o, k) => (typeof k === "string" && seen.add(k), o[k]),
    has: (o, k) => (typeof k === "string" && seen.add(k), k in o),
    getOwnPropertyDescriptor: (o, k) => (typeof k === "string" && seen.add(k), Reflect.getOwnPropertyDescriptor(o, k)),
    ownKeys: (o) => (seen.add("*"), Reflect.ownKeys(o)),
  });
}

test("no variable chooses the address: which ones are read while it signs, and what web-ext gets", posix, async () => {
  const c = checkout("signs");
  const elsewhere = "http://127.0.0.1:9/";
  const marks = ["WEB_EXT_AMO_BASE_URL", "WEB_EXT_API_PROXY", "WEB_EXT_CONFIG", "AUTODOM_AMO_URL", "AMO_BASE_URL", "AMO_URL", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "NODE_OPTIONS", "NODE_USE_ENV_PROXY", "NODE_EXTRA_CA_CERTS"];
  const real = process.env;
  const seen = new Set();
  const artifactsDir = join(c.dir, "artifacts");
  let r;
  process.env = watched({ ...real, ...Object.fromEntries(marks.map((k) => [k, elsewhere])) }, seen);
  try {
    r = await webExtSigner.sign({ sourceDir: c.root, version: V, artifactsDir, keys: { issuer: "i-1", secret: "s-1" }, timeoutMs: 1000, log: () => {} }, { script: c.script });
  } finally {
    process.env = real;
  }
  assert.equal(r.state, "signed", r.message);
  // Node itself asks for the folder for temporary files, and for its own coverage when it starts a program.
  const allowed = ["PATH", "Path", "SystemRoot", "ComSpec", "LANG", "TMPDIR", "TMP", "TEMP", "NODE_V8_COVERAGE"];
  assert.ok(seen.has("PATH"), "the environment is watched");
  assert.deepEqual([...seen].filter((k) => !allowed.includes(k)), []);

  const [{ args, env }] = c.calls();
  assert.deepEqual(args.flatMap((a, i) => (a.startsWith("--amo-base-url") ? [args[i + 1]] : [])), ["https://addons.mozilla.org/api/v5/"]);
  assert.ok(!JSON.stringify([args, env]).includes(elsewhere));
  const given = ["PATH", "LANG", "HOME", "USERPROFILE", "APPDATA", "XDG_CONFIG_HOME", "TMPDIR", "TEMP", "TMP", "NO_UPDATE_NOTIFIER", "NO_COLOR", "WEB_EXT_API_KEY", "WEB_EXT_API_SECRET"];
  assert.deepEqual(Object.keys(env).filter((k) => !given.includes(k) && k !== "__CF_USER_TEXT_ENCODING"), [], "macOS adds the last one");

  // Of what the command was started with, the release itself reads the keys only.
  const read = new Set();
  assert.equal((await sign({ env: watched({ ...KEYS, ...Object.fromEntries(marks.map((k) => [k, elsewhere])) }, read) })).code, 0);
  assert.deepEqual([...read].filter((k) => !["AMO_JWT_ISSUER", "AMO_JWT_SECRET", "WEB_EXT_API_KEY", "WEB_EXT_API_SECRET"].includes(k)), []);
});

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("Ctrl-C and the other signals while it signs: web-ext is stopped, all is removed, and the doubt is said", { ...posix, timeout: 60000 }, async (t) => {
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
    const c = checkout("hangs");
    const temp = join(c.dir, "temp");
    mkdirSync(temp);
    const start = join(c.dir, "start.mjs");
    writeFileSync(start, `import { main } from ${JSON.stringify(new URL("../scripts/sign-firefox.mjs", import.meta.url).href)};
      process.exitCode = await main({ argv: ["--version", "${V}", "--yes"], root: ${JSON.stringify(c.root)}, script: ${JSON.stringify(c.script)}, fetch: async (url) => (url.includes("api.github.com") ? Response.json({}) : new Response("", { status: 404 })) });`);
    const child = spawn(process.execPath, [start], { env: { ...process.env, ...KEYS, TMPDIR: temp } });
    t.after(() => [child.pid, c.calls().at(-1)?.pid].filter((pid) => pid && alive(pid)).forEach((pid) => process.kill(pid, "SIGKILL")));
    let text = "";
    for (const s of [child.stdout, child.stderr]) s.on("data", (d) => (text += d));
    const ended = new Promise((r) => child.once("close", r));
    for (let i = 0; i < 200 && !/secret \[hidden\]/.test(text); i++) await new Promise((r) => setTimeout(r, 50));
    child.kill(signal);
    assert.equal(await ended, code, text);
    assert.match(text, /Stopped\. Version 9\.0\.0 may be at Mozilla already/);
    assert.equal(alive(c.calls().at(-1).pid), false, "web-ext is stopped");
    assert.deepEqual(readdirSync(temp), []);
    assert.equal(existsSync(c.out), false);
  }
});

test("stopped before anything was sent: that is said", async () => {
  const stop = new AbortController();
  const lines = [];
  const code = await signRelease({
    argv: ["--version", V, "--yes"], env: KEYS, signer: fakeSigner({ state: "signed" }), root: box.tmp, git: (...a) => (a[0] === "status" ? "" : "c1"),
    getJson: async () => (stop.abort("SIGTERM"), { assets: [] }), build: () => assert.fail("not reached"), lint: async () => ({ ok: true }), ask: null, log: (l) => lines.push(l), signal: stop.signal,
  });
  assert.equal(code, 143);
  assert.match(lines.join(), /Stopped\. Nothing was sent/);
});

// ─── No way to a stand-in from the real commands ─────────────

// Every file that is reached from `from` by an import of a path.
function reached(from, seen = new Set()) {
  if (seen.has(from) || !existsSync(from)) return seen;
  seen.add(from);
  const source = readFileSync(from, "utf8");
  for (const [, path] of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g)) reached(join(dirname(from), path), seen);
  return seen;
}
const filesIn = (dir) => readdirSync(join(REPO, dir), { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && !/node_modules/.test(e.parentPath) && /\.(m?js|cjs|sh|ps1|yml|json)$/.test(e.name)).map((e) => join(e.parentPath, e.name));

test("the fake signer cannot be reached from setup, the launcher, the scripts or a workflow", () => {
  const starts = ["server/setup", "launcher", "scripts"].flatMap(filesIn).concat(join(REPO, "server", "index.js"));
  assert.ok(starts.includes(SCRIPT));
  const all = new Set();
  for (const s of starts) reached(s, all);
  assert.ok(all.has(join(REPO, "scripts", "firefox-signer.mjs")), "the graph is followed");
  assert.deepEqual([...all].filter((f) => /fake-signer|test-ca|no-network|helpers.zip/.test(f)), []);
  for (const f of [...all, ...filesIn(".github"), join(REPO, "setup.sh"), join(REPO, "setup.ps1")]) assert.doesNotMatch(readFileSync(f, "utf8"), /fake-signer|fakeSigner|helpers.test-ca|testCa|TEST-NOT-SIGNED/, f);
  for (const f of ["server/setup", "launcher"].flatMap(filesIn)) assert.ok(![...reached(f)].some((x) => /sign-firefox|firefox-signer/.test(x)), `${f} does not reach the signing`);
});

test("no argument and no variable chooses a signer or an address", () => {
  const source = readFileSync(SCRIPT, "utf8");
  const others = ["firefox-signer.mjs", "firefox-signature.mjs", "check-signed-firefox.mjs"].map((f) => readFileSync(join(REPO, "scripts", f), "utf8")).join("");
  assert.doesNotMatch(source + others, /AUTODOM_|process\.env\.\w*(URL|SIGNER)|import\(/);
  assert.match(source, /process\.exitCode = await main\(\);\n$/, "the command gives its function nothing");
  // The command itself, with every variable that one could think of: it stops at the first check.
  const r = spawnSync(process.execPath, [SCRIPT, "--version", V, "--yes"], { env: { ...process.env, AUTODOM_AMO_URL: "http://127.0.0.1:9", WEB_EXT_AMO_BASE_URL: "http://127.0.0.1:9" }, encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /Nothing was sent: missing in the environment/);
  const odd = spawnSync(process.execPath, [SCRIPT, "--version", V, "--yes", "--amo-base-url", "http://127.0.0.1:9"], { env: { ...process.env, ...KEYS }, encoding: "utf8" });
  assert.equal(odd.status, 1);
  assert.match(odd.stdout, /--amo-base-url: known are/);
});
