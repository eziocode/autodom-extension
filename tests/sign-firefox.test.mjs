// Signing the Firefox add-on (scripts/sign-firefox.mjs, firefox-signer.mjs, firefox-data.mjs) with a signer
// that asks nobody. Nothing here reaches Mozilla: a connection to another computer throws (no-network.mjs).
import box from "./helpers/isolate.cjs"; // first: own home, temp and data folders
import "./helpers/no-network.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { DATA, checkDeclaration } from "../scripts/firefox-data.mjs";
import { FIREFOX_ID, toFirefoxManifest } from "../scripts/firefox-manifest.mjs";
import { cleaner, resultOf, runWebExt, signArgs, WEB_EXT, webExtEnv } from "../scripts/firefox-signer.mjs";
import { readKeys, signRelease } from "../scripts/sign-firefox.mjs";
import { TOOL_TIERS } from "../server/tool-tiers.js";
import { FAKE_FILE, fakeSigner } from "./helpers/fake-signer.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(REPO, "scripts", "sign-firefox.mjs");
const V = "9.0.0";
const KEYS = { AMO_JWT_ISSUER: "user:1:2", AMO_JWT_SECRET: "the-api-secret" };
const SIGNATURE = { "META-INF/mozilla.rsa": "a test's, signed by nobody" };
const firefoxManifest = (change = () => {}) => {
  const m = toFirefoxManifest({ ...JSON.parse(readFileSync(join(REPO, "extension", "manifest.json"), "utf8")), version: V });
  change(m);
  return m;
};

// A released tag v9.0.0 that was never signed. Each part can be changed. steps: what was asked, in order.
async function sign({ signer = fakeSigner({ state: "signed", add: SIGNATURE }), env = KEYS, argv = ["--version", V, "--yes"], manifest = firefoxManifest(), tag = "c1", head = "c1", changes = "", release = { assets: [] }, channel = null, lint = { ok: true, output: "" }, ask = null, before = () => {} } = {}) {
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
    ask, log: (text) => lines.push(text),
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
      const r = await sign({ signer: fakeSigner({ state, message: "Mozilla's own words: the-api-secret", leave, add: SIGNATURE }) });
      assert.equal(r.code, 1, state);
      assert.match(r.text, said);
      assert.match(r.text, /Mozilla's own words: \[hidden\]/);
      assert.match(r.text, /NOT signed/);
      assert.deepEqual(r.made, [], state);
    }
  }
});

test("a file without a signature, or with other content than the build, never counts as signed", async () => {
  for (const [add, why] of [[{}, new RegExp(`${FAKE_FILE} carries no Mozilla signature`)], [{ ...SIGNATURE, "extra.js": "x" }, /extra\.js is not in the build/]]) {
    const r = await sign({ signer: fakeSigner({ state: "signed", add }) });
    assert.equal(r.code, 1);
    assert.match(r.text, why);
    assert.match(r.text, /does NOT count as signed/);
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
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJpc3MiOiJ1c2VyOjEyOjM0NSJ9.c2lnbmF0dXJl";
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
    assert.ok(!/the-api-secret|user:1:2|eyJ/.test(r.message ?? ""));
    assert.deepEqual(readdirSync(artifactsDir), state === "signed" ? ["signed-9.0.0.xpi"] : []);
    assert.equal(s.seen[0], `POST ${API}/upload/`);
  });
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
  assert.deepEqual([...all].filter((f) => /fake-signer|no-network|helpers.zip/.test(f)), []);
  for (const f of [...all, ...filesIn(".github"), join(REPO, "setup.sh"), join(REPO, "setup.ps1")]) assert.doesNotMatch(readFileSync(f, "utf8"), /fake-signer|fakeSigner|TEST-NOT-SIGNED/, f);
  for (const f of ["server/setup", "launcher"].flatMap(filesIn)) assert.ok(![...reached(f)].some((x) => /sign-firefox|firefox-signer/.test(x)), `${f} does not reach the signing`);
});

test("no argument and no variable chooses a signer or an address", () => {
  const source = readFileSync(SCRIPT, "utf8");
  const signer = readFileSync(join(REPO, "scripts", "firefox-signer.mjs"), "utf8");
  assert.doesNotMatch(source + signer, /AUTODOM_|process\.env\.\w*(URL|SIGNER)|import\(/);
  assert.match(source, /^    signer: webExtSigner,$/m);
  // The command itself, with every variable that one could think of: it stops at the first check.
  const r = spawnSync(process.execPath, [SCRIPT, "--version", V, "--yes"], { env: { ...process.env, AUTODOM_AMO_URL: "http://127.0.0.1:9", WEB_EXT_AMO_BASE_URL: "http://127.0.0.1:9" }, encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /Nothing was sent: missing in the environment/);
  const odd = spawnSync(process.execPath, [SCRIPT, "--version", V, "--yes", "--amo-base-url", "http://127.0.0.1:9"], { env: { ...process.env, ...KEYS }, encoding: "utf8" });
  assert.equal(odd.status, 1);
  assert.match(odd.stdout, /--amo-base-url: known are/);
});
