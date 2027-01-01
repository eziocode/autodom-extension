#!/usr/bin/env node
// For the maintainer: has Mozilla sign the Firefox add-on of a version that is released, for AutoDOM's own
// distribution ("unlisted"). Never part of setup, and not in the npm package (docs/RELEASE-SIGNING.md).
//
//   node scripts/sign-firefox.mjs --version X.Y.Z [--build <folder>] [--out <file>.xpi] [--yes]
//
// The keys come from the environment only: AMO_JWT_ISSUER and AMO_JWT_SECRET, or WEB_EXT_API_KEY and
// WEB_EXT_API_SECRET. --build: the built add-on; without it, it is built here. --yes: does not ask for the
// version to be typed, for the release workflow.
//
// Before anything is sent, in this order: keys, tag and release, not signed before, ID, lint, declared data.
// A file is called signed only when it came from the signer, carries a signature, and is else equal to the
// build. In every other case Mozilla's message is shown, the exit code is 1, and no .xpi stays.
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { TOOL_TIERS } from "../server/tool-tiers.js";
import { compareExtensionVersions } from "../server/update-utils.js";
import { checkSignedFirefox } from "./check-signed-firefox.mjs";
import { checkDeclaration } from "./firefox-data.mjs";
import { FIREFOX_ID } from "./firefox-manifest.mjs";
import { cleaner, lintAddon, webExtSigner } from "./firefox-signer.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RELEASE = "https://api.github.com/repos/eziocode/autodom-extension/releases/tags/v";
const CHANNEL = "https://eziocode.github.io/autodom-extension/firefox-updates.json";
const KEYS = [["AMO_JWT_ISSUER", "WEB_EXT_API_KEY"], ["AMO_JWT_SECRET", "WEB_EXT_API_SECRET"]];

const SAID = {
  rejected: "Mozilla refused it",
  held: "Mozilla has not approved it yet, so it may be held for a review by hand. There is no signed file",
  timeout: "It took too long. Look at the list of versions on Mozilla's developer pages before you run this again",
  exists: "Mozilla has this version already, and signs each number once. Look at the developer pages, or release a new version",
  failed: "It did not work",
};

class Stop extends Error {}

/** The value of each key under the first of its names that is set; the names of those that are missing. */
export function readKeys(env) {
  const [issuer, secret] = KEYS.map((names) => names.map((n) => env[n]?.trim()).find(Boolean));
  const missing = KEYS.filter((names) => !names.some((n) => env[n]?.trim())).map((names) => names.join(" or "));
  return { keys: { issuer, secret }, missing };
}

function parse(argv) {
  const out = { version: null, build: null, out: null, yes: false };
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i].slice(2);
    if (argv[i] === "--yes") out.yes = true;
    else if (["--version", "--build", "--out"].includes(argv[i]) && argv[i + 1] && !argv[i + 1].startsWith("--")) out[name] = argv[++i];
    else throw new Stop(`${argv[i]}: known are --version X.Y.Z, --build <folder>, --out <file> and --yes`);
  }
  if (!/^\d+\.\d+\.\d+$/.test(out.version ?? "")) throw new Stop("--version X.Y.Z is missing");
  return out;
}

/**
 * All of it. Everything from outside is a parameter; the command below gives the real ones, and only those.
 * @param {object} o
 * @param {{ sign(input: object): Promise<object> }} o.signer   firefox-signer.mjs says what it answers
 * @param {(...args: string[]) => string} o.git   throws when git does
 * @param {(url: string) => Promise<object | null>} o.getJson   null for "not there", throws for anything else
 * @param {() => string} o.build   builds the add-on, returns its folder
 * @param {(folder: string) => Promise<{ ok: boolean, output: string }>} o.lint
 * @param {((question: string) => Promise<string>) | null} o.ask   null without a terminal
 * @returns {Promise<number>} the exit code
 */
export async function signRelease({ argv, env, signer, git, getJson, build, lint, ask, log, tools = [...TOOL_TIERS.keys()], root = ROOT }) {
  const { keys, missing } = readKeys(env);
  const clean = cleaner(keys);
  const say = (text) => log(clean(text));
  const work = mkdtempSync(join(tmpdir(), "autodom-firefox-"));
  try {
    const o = parse(argv);
    const { version } = o;
    const out = resolve(o.out ?? join(root, "dist", `autodom-firefox-${version}.xpi`));
    if (missing.length) throw new Stop(`missing in the environment: ${missing.join(", and ")}. docs/RELEASE-SIGNING.md says where they come from`);

    const commit = (name) => {
      try {
        return git("rev-parse", "--verify", "--quiet", `${name}^{commit}`).trim();
      } catch {
        return null;
      }
    };
    const tag = commit(`refs/tags/v${version}`);
    if (!tag) throw new Stop(`there is no tag v${version}`);
    if (tag !== commit("HEAD")) throw new Stop(`this checkout is not v${version}. Sign from the tag: git worktree add ../autodom-release v${version}`);
    if (git("status", "--porcelain", "--untracked-files=no").trim()) throw new Stop("this checkout has changes of its own");
    const release = await getJson(`${RELEASE}${version}`);
    if (!release || release.draft) throw new Stop(`v${version} is not released yet. Release it first`);

    const asset = `autodom-firefox-${version}.xpi`;
    if (existsSync(out)) throw new Stop(`${out} is there already`);
    if (release.assets?.some((a) => a.name === asset)) throw new Stop(`version ${version} is signed already: ${asset} is in its release`);
    const live = (await getJson(CHANNEL))?.addons?.[FIREFOX_ID]?.updates?.at(-1)?.version;
    if (live && compareExtensionVersions(version, live) <= 0) throw new Stop(`version ${version} is not new: ${live} is signed and published`);

    // web-ext leaves out everything in a folder whose name begins with a dot, also above the add-on, and
    // writes a file beside the manifest. So it gets a copy.
    const built = o.build ? resolve(o.build) : build();
    const sourceDir = join(work, "addon");
    cpSync(built, sourceDir, { recursive: true });
    const manifest = JSON.parse(readFileSync(join(sourceDir, "manifest.json"), "utf8"));
    if (manifest.version !== version) throw new Stop(`the build is version ${manifest.version}, not ${version}`);
    const id = manifest.browser_specific_settings?.gecko?.id;
    if (!id) throw new Stop("the manifest has no gecko.id");
    if (id !== FIREFOX_ID) throw new Stop(`the manifest has another gecko.id than ${FIREFOX_ID}`);

    const linted = await lint(sourceDir);
    if (!linted.ok) throw new Stop(`web-ext lint found errors:\n${linted.output}`);
    const wrong = checkDeclaration(manifest, tools);
    if (wrong.length) throw new Stop(`the declared data does not fit what AutoDOM does:\n  ${wrong.join("\n  ")}`);

    say(`All checks passed. This sends version ${version} of ${id} to Mozilla, to be signed for our own distribution (unlisted).`);
    if (!o.yes) {
      if (!ask) throw new Stop("there is no terminal to ask in. --yes goes on without the question");
      if ((await ask("Type the version to send it: ")).trim() !== version) throw new Stop("that is not the version");
    }

    const artifactsDir = join(work, "signed");
    mkdirSync(artifactsDir);
    const notes = join(root, "docs", "FIREFOX-REVIEW-NOTES.md");
    const result = await signer.sign({ sourceDir, version, artifactsDir, keys, timeoutMs: 15 * 60_000, notes: existsSync(notes) ? readFileSync(notes, "utf8") : undefined, log: say });
    if (result.state !== "signed") {
      say(`✘ ${SAID[result.state] ?? SAID.failed}. Version ${version} is NOT signed.\n${result.message ?? ""}`);
      return 1;
    }
    let count;
    try {
      count = await checkSignedFirefox({ xpi: result.xpi, build: built });
    } catch (err) {
      say(`✘ What came back is not used, and version ${version} does NOT count as signed: ${err.message}`);
      return 1;
    }
    mkdirSync(dirname(out), { recursive: true });
    copyFileSync(result.xpi, out);
    say(`✓ ${out}: signed by Mozilla, unlisted. Its ${count} other files are the ones of the build.`);
    return 0;
  } catch (err) {
    say(`✘ ${err instanceof Stop ? "Nothing was sent: " : ""}${err.message}`);
    return 1;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// GitHub answers only a few questions an hour without a token, and a workflow shares its address with others.
const getJsonWith = (token) => async (url) => {
  const auth = token && url.startsWith("https://api.github.com/") ? { Authorization: `Bearer ${token}` } : {};
  const res = await fetch(url, { headers: { Accept: "application/json", "User-Agent": "autodom-release", ...auth }, signal: AbortSignal.timeout(20000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${url} answered with HTTP ${res.status}`);
  return res.json();
};

async function main() {
  const env = { ...process.env };
  // The programs started here (git, the build, the lint) have no use for the keys.
  for (const name of KEYS.flat()) delete process.env[name];
  const run = (cmd, args) => execFileSync(cmd, args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  const terminal = process.stdin.isTTY && process.stdout.isTTY;
  return signRelease({
    argv: process.argv.slice(2),
    env,
    signer: webExtSigner,
    git: (...args) => run("git", args),
    getJson: getJsonWith(env.GITHUB_TOKEN),
    build: () => {
      run(process.execPath, [join(ROOT, "scripts", "build-extensions.mjs")]);
      return join(ROOT, "dist", "firefox");
    },
    lint: lintAddon,
    ask: terminal
      ? async (question) => {
          const rl = createInterface({ input: process.stdin, output: process.stdout });
          try {
            return await rl.question(question);
          } finally {
            rl.close();
          }
        }
      : null,
    log: (text) => console.log(text),
  });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
