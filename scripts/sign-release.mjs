#!/usr/bin/env node
// Signs a published release, so that installs take it. For the maintainer, on their own computer, after the
// release workflow has finished:
//
//   node scripts/sign-release.mjs 8.8.0
//
// It does not trust GitHub: it compares both published archives file by file with the commit in this
// checkout, shows that commit, asks, signs, and publishes updates-signed.json beside updates.json. Until
// then installs stay on their version. The key is scripts/release-key.mjs's.
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { bundleArtifact, downloadVerifiedArchive, extractZipArchive, signUpdate, validateUpdateMetadata, verifyUpdate } from "../server/update-utils.js";
import { askAll, askPassphrase } from "./release-prompt.mjs";

const EXTENSION_ID = "kpjdffgogiajnkajnjneiboaincnaokf";
const PREFIX = "https://github.com/eziocode/autodom-extension/releases/download/";
// AUTODOM_* here are test hooks, like those of server/index.js.
const METADATA_URL = process.env.AUTODOM_UPDATE_METADATA_URL || "https://eziocode.github.io/autodom-extension/updates.json";
const root = resolve(process.env.AUTODOM_RELEASE_ROOT || join(dirname(fileURLToPath(import.meta.url)), ".."));
const keyFile = join(process.env.AUTODOM_RELEASE_DIR || join(homedir(), ".autodom-release"), "update-key.pem");
const git = (args, options = {}) => execFileSync("git", args, { cwd: root, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], ...options });
const text = (args) => git(args).toString("utf8").trim();

// Made by scripts/pack-release.sh, not part of the source.
const PACKED = (version) => new Set(["QUICKSTART.txt", `autodom-chrome-${version}.zip`]);
// The release workflow writes the version and the extension's public key into these.
const STAMPED = { "extension/manifest.json": ["version", "key"], "server/package.json": ["version"] };

function* filesIn(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* filesIn(path);
    else yield path;
  }
}

function sameSource(path, bytes, commit) {
  let source;
  try {
    source = git(["cat-file", "blob", `${commit}:${path}`]);
  } catch {
    return `${path} is not in the commit`;
  }
  if (source.equals(bytes)) return null;
  if (!STAMPED[path]) return `${path} differs from the commit`;
  const plain = (buffer) => {
    const json = JSON.parse(buffer.toString("utf8"));
    const own = STAMPED[path].map((k) => [k, json[k]]);
    for (const [k] of own) delete json[k];
    return { rest: JSON.stringify(json), own: Object.fromEntries(own) };
  };
  const [a, b] = [plain(source), plain(bytes)];
  if (a.rest !== b.rest || JSON.stringify(a.own) !== JSON.stringify(b.own)) return `${path} differs from the commit`;
  return null;
}

// What the archive holds and the commit does not, as readable lines.
function differences(dir, { commit, version, prefix = "", zipSha = null }) {
  const out = [];
  for (const file of filesIn(dir)) {
    const name = relative(dir, file).split(sep).join("/");
    const bytes = readFileSync(file);
    if (!prefix && PACKED(version).has(name)) {
      if (name.endsWith(".zip") && createHash("sha256").update(bytes).digest("hex") !== zipSha) out.push(`${name} is not the published one`);
      continue;
    }
    const problem = sameSource(prefix + name, bytes, commit);
    if (problem) out.push(problem);
  }
  return out;
}

async function fetchOk(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res;
}

function publish(doc, version) {
  const dir = mkdtempSync(join(tmpdir(), "autodom-pages-"));
  try {
    git(["fetch", "--quiet", "origin", "gh-pages"]);
    git(["worktree", "add", "--quiet", "--detach", join(dir, "pages"), "FETCH_HEAD"]);
    const cwd = join(dir, "pages");
    writeFileSync(join(cwd, "updates-signed.json"), JSON.stringify(doc, null, 2) + "\n");
    git(["add", "updates-signed.json"], { cwd });
    git(["commit", "--quiet", "-m", `Sign the update to v${version}`], { cwd });
    git(["push", "--quiet", "origin", "HEAD:gh-pages"], { cwd });
  } finally {
    try {
      git(["worktree", "remove", "--force", join(dir, "pages")]);
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const version = String(process.argv[2] || "").replace(/^v/, "");
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Which version? node scripts/sign-release.mjs 8.8.0");
  statSync(keyFile, { throwIfNoEntry: false }) ?? fail(`No key at ${keyFile}. Make one with: node scripts/release-key.mjs`);

  const metadata = await (await fetchOk(METADATA_URL)).json();
  if (metadata.version !== version) throw new Error(`The published version is ${metadata.version}, not ${version}.`);
  const zip = validateUpdateMetadata(metadata, EXTENSION_ID);
  const share = bundleArtifact(metadata) ?? fail("This release has no share bundle.");

  // The tag as GitHub has it has to be the one here, so a tag that was moved there is noticed.
  const commit = text(["rev-parse", `v${version}^{commit}`]);
  const there = text(["ls-remote", "origin", `refs/tags/v${version}`, `refs/tags/v${version}^{}`]).split("\n").filter(Boolean).at(-1)?.split(/\s/)[0];
  if (there !== commit) throw new Error(`v${version} is ${commit.slice(0, 12)} here and ${String(there).slice(0, 12)} on GitHub. Find out why before you sign.`);

  const dir = mkdtempSync(join(tmpdir(), "autodom-sign-"));
  let problems = [];
  try {
    for (const [name, archive, where] of [
      ["zip", zip, { prefix: "extension/" }],
      ["share", share, {}],
    ]) {
      const url = process.env.AUTODOM_UPDATE_DOWNLOAD_BASE ? archive.url.replace(PREFIX, process.env.AUTODOM_UPDATE_DOWNLOAD_BASE) : archive.url;
      const file = join(dir, `${name}.zip`);
      await downloadVerifiedArchive(await fetchOk(url), file, archive.sha256);
      await extractZipArchive(file, join(dir, name));
      const top = name === "share" ? join(dir, name, `autodom-${version}-share`) : join(dir, name);
      problems = problems.concat(differences(top, { commit, version, zipSha: zip.sha256, ...where }));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (problems.length) {
    throw new Error(`The published files are not this commit. Do not sign.\n  ${problems.slice(0, 20).join("\n  ")}${problems.length > 20 ? `\n  and ${problems.length - 20} more` : ""}`);
  }

  console.error(`v${version}: every published file is the one in your checkout.\n\n${text(["log", "-1", "--format=%h  %an, %ad%n    %s", commit])}\n`);
  // One reader for all answers, since stdin may be a pipe.
  const approve = (typed) => {
    if (typed.trim().replace(/^v/i, "") !== version) throw new Error(`Not signed. To sign, type the version: ${version}`);
  };
  let passphrase;
  if (process.stdin.isTTY) {
    const [yes] = await askAll([`Type ${version} to sign this release: `]);
    approve(yes);
    [passphrase] = await askPassphrase(["Passphrase: "]);
  } else {
    const [yes, secret] = await askPassphrase(["", ""]);
    approve(yes);
    passphrase = secret;
  }
  let key;
  try {
    key = createPrivateKey({ key: readFileSync(keyFile), passphrase });
  } catch {
    throw new Error("The passphrase is wrong, or the key file is damaged.");
  }

  // Installs that take this update accept the next one only if they know its key.
  const { keys } = JSON.parse(git(["cat-file", "blob", `${commit}:server/update-keys.json`]).toString("utf8"));
  const mine = createPublicKey(key).export({ type: "spki", format: "der" }).toString("base64");
  if (!keys.includes(mine)) throw new Error(`v${version} does not carry your public key in server/update-keys.json. Installs could not check the next update.`);

  const doc = signUpdate({ ...metadata, commit }, key);
  verifyUpdate(doc, keys);
  publish(doc, version);
  console.error(`Signed and published. Installs take v${version} from now on.`);
}

function fail(message) {
  throw new Error(message);
}

try {
  await main();
} catch (err) {
  console.error(`✘ ${err.message}`);
  process.exit(1);
}
