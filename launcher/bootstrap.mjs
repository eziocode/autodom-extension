// The npm launcher's logic, kept apart from the bin so tests can import it.
//
// The npm package carries a copy of server/ and extension/. On first run the launcher copies
// both into the folder AutoDOM owns (~/AutoDOM, see server/app-home.js) and from then on starts
// only what lives there, so the updater keeps that folder current without npm. A half that is
// already there is never touched: it may be newer than the package.
//
// Node built-ins only (plus the package's own server/app-home.js): this runs before anything is
// installed, and on the server path it must never write to stdout (the MCP channel).
import { existsSync, readFileSync } from "node:fs";
import { copyFile, lstat, mkdir, readdir, realpath, rm, stat } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { ensureInstallMarker, readInstallRecord, renameWithRetry, writeInstallRecord } from "../server/app-home.js";

export { launcherTooOld } from "../server/app-home.js";

const writeNote = (line) => process.stderr.write(`${line}\n`);

// Commands that setup/cli.js takes as a flag, so that an older launcher reaches them too:
// `autodom setup --status`.
const SETUP_COMMANDS = { revoke: "--revoke", status: "--status", doctor: "--status", uninstall: "--uninstall", firefox: "--firefox" };

/**
 * What the command line asks for. Flags that are not the launcher's go to the server untouched; a
 * first word that is no command is "unknown", so that a typing error does not start a server.
 */
export function resolveCommand(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const first = args[0];
  if (first === "setup") return { kind: "setup", args: args.slice(1) };
  if (Object.hasOwn(SETUP_COMMANDS, String(first))) return { kind: "setup", args: [SETUP_COMMANDS[first], ...args.slice(1)] };
  if (first === "--postinstall") return { kind: "postinstall", args: args.slice(1) };
  if (first === "--version" || first === "-v") return { kind: "version", args: args.slice(1) };
  if (first === "--help" || first === "-h") return { kind: "help", args: args.slice(1) };
  if (first !== undefined && first !== "" && !String(first).startsWith("-")) return { kind: "unknown", args: [...args] };
  return { kind: "server", args: [...args] };
}

/**
 * The npm postinstall runs only for a real per-user global install: never as root (a root-owned
 * ~/AutoDOM and a helper registered for root help nobody), never for a local install, and never
 * when AUTODOM_SKIP_POSTINSTALL is set. A global install is npm_config_global=true or, as newer
 * npm reports it, npm_config_location=global.
 */
export function shouldRunPostinstall({ uid, env }) {
  const e = env || {};
  if (uid === 0) return false;
  if (e.npm_config_global !== "true" && e.npm_config_location !== "global") return false;
  if (e.AUTODOM_SKIP_POSTINSTALL !== undefined && e.AUTODOM_SKIP_POSTINSTALL !== "") return false;
  return true;
}

// Recursive copy of folders and files (mode kept). Symlinks are followed and their target's
// content copied, so links that point outside the tree (pnpm's .pnpm store, npm link) still work
// once moved; a link back into one of its own ancestors and a broken link are skipped. `skip`
// names entries left out at the top level only.
async function copyTree(from, to, { skip = [], ancestors = new Set() } = {}) {
  const real = await realpath(from);
  if (ancestors.has(real)) return;
  const chain = new Set(ancestors).add(real);
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    if (skip.includes(entry.name)) continue;
    const src = join(from, entry.name);
    const dst = join(to, entry.name);
    let info;
    try {
      info = await stat(src);
    } catch {
      continue; // broken link
    }
    if (info.isDirectory()) await copyTree(src, dst, { ancestors: chain });
    else if (info.isFile()) await copyFile(src, dst);
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// The packages a package folder needs at run time: `dependencies`, minus optional ones.
function dependencyNames(pkgDir) {
  const pkg = readJson(join(pkgDir, "package.json")) || {};
  const optional = new Set(Object.keys(pkg.optionalDependencies || {}));
  return Object.keys(pkg.dependencies || {}).filter((name) => !optional.has(name));
}

// Where Node would find package `name` starting at `fromDir`: <dir>/node_modules/<name> for dir
// and each ancestor (a folder named node_modules gets no node_modules of its own), stopping
// after `stopAt` when given. Null when not found.
function findPackageDir(name, fromDir, stopAt = null) {
  let dir = fromDir;
  for (;;) {
    if (basename(dir) !== "node_modules") {
      const candidate = join(dir, "node_modules", name);
      if (existsSync(join(candidate, "package.json"))) return candidate;
    }
    if (stopAt && dir === stopAt) return null;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

function missingDependency(name, neededBy) {
  const by = neededBy ? ` (needed by ${neededBy})` : "";
  return new Error(
    `the server's dependency "${name}"${by} was not found next to the package; reinstall with: npm install -g @aswincodes/autodom`,
  );
}

// Every package the staged server needs, and everything those need, must resolve from inside the
// staged server folder; otherwise the half is never placed (it would be "present" forever and
// fail to start with ERR_MODULE_NOT_FOUND).
function verifyDependencies(serverDir) {
  const seen = new Set();
  const stack = dependencyNames(serverDir).map((name) => ({ name, from: serverDir, by: null }));
  while (stack.length) {
    const { name, from, by } = stack.pop();
    const dir = findPackageDir(name, from, serverDir);
    if (!dir) throw missingDependency(name, by);
    if (seen.has(dir)) continue;
    seen.add(dir);
    for (const dep of dependencyNames(dir)) stack.push({ name: dep, from: dir, by: name });
  }
  const req = createRequire(join(serverDir, "package.json"));
  for (const name of dependencyNames(serverDir)) {
    try {
      req.resolve(name);
    } catch (err) {
      // An import-only package (no require entry) is still there; anything else is missing.
      if (!err || err.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw missingDependency(name, null);
    }
  }
}

// Copy each package of a node_modules folder that `dest` does not have yet, leaving out dot
// entries (.bin, .pnpm, .package-lock.json) and the AutoDOM package itself.
async function copyMissingPackages(container, dest, selfReal) {
  const copyOne = async (src, dst) => {
    if (existsSync(dst)) return;
    let real;
    try {
      real = await realpath(src);
    } catch {
      return;
    }
    if (real === selfReal) return;
    await copyTree(src, dst);
  };
  for (const entry of await readdir(container)) {
    if (entry.startsWith(".")) continue;
    if (entry.startsWith("@")) {
      for (const sub of await readdir(join(container, entry))) {
        await copyOne(join(container, entry, sub), join(dest, entry, sub));
      }
    } else {
      await copyOne(join(container, entry), join(dest, entry));
    }
  }
}

// Fill <staged>/node_modules: the package's own node_modules when it has one (npm install -g),
// else the folder where its dependencies were hoisted (npx, a local-folder install), then check
// that everything resolves.
async function stageServerDependencies(packageRoot, stagedServer) {
  const dest = join(stagedServer, "node_modules");
  const own = join(packageRoot, "node_modules");
  if (existsSync(own)) await copyTree(own, dest);
  const selfReal = await realpath(packageRoot);
  for (const name of dependencyNames(stagedServer)) {
    if (existsSync(join(dest, name, "package.json"))) continue;
    const found = findPackageDir(name, packageRoot);
    if (!found) continue; // reported by verifyDependencies
    const container = name.startsWith("@") ? dirname(dirname(found)) : dirname(found);
    await copyMissingPackages(container, dest, selfReal);
  }
  verifyDependencies(stagedServer);
}

const isPidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
};

// A launcher killed mid-copy leaves its .staging-<pid>-* folder behind; remove the ones whose
// process is gone. This process's own and a live process's are left alone.
async function sweepCrashedStaging(appDir) {
  let names;
  try {
    names = await readdir(appDir);
  } catch {
    return;
  }
  for (const name of names) {
    const m = /^\.staging-(\d+)-/.exec(name);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === process.pid || isPidAlive(pid)) continue;
    await rm(join(appDir, name), { recursive: true, force: true }).catch(() => {});
  }
}

async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

// The two halves: the folder name and the file whose presence means "this half is installed".
const HALVES = [
  { name: "server", sentinel: "index.js" },
  { name: "extension", sentinel: "manifest.json" },
];

const pad = (n) => String(n).padStart(2, "0");
const stamp = (d) =>
  `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

// A free <appDir>/<half>.partial-<YYYYMMDD-HHMMSS>[-<n>] name, beside the app's halves and outside
// any staging folder, so nothing AutoDOM sweeps ever removes it.
async function partialName(appDir, half) {
  const base = join(appDir, `${half}.partial-${stamp(new Date())}`);
  let candidate = base;
  for (let n = 2; await exists(candidate); n++) candidate = `${base}-${n}`;
  return candidate;
}

// Move a staged half into place. "created" when this call put it there; "present" when another
// process got there first. A folder already at the target without its sentinel (an incomplete
// half: a user's edits, a crashed copy) is renamed aside to <half>.partial-<time>, never deleted.
// The check comes first: Windows refuses to rename onto an existing folder with EPERM, which
// renameWithRetry would retry for seconds.
async function placeHalf(staged, target, { appDir, half, sentinel, log }) {
  if (await exists(target)) {
    if (existsSync(join(target, sentinel))) return "present";
    const aside = await partialName(appDir, half);
    await renameWithRetry(target, aside);
    log(`AutoDOM: moved an incomplete ${half} folder aside to ${aside}`);
  }
  try {
    await renameWithRetry(staged, target);
    return "created";
  } catch (err) {
    if (existsSync(join(target, sentinel))) return "present";
    throw err;
  }
}

/**
 * Make sure <appDir> holds a server and an extension, copying a missing half from the package.
 * A half is staged in <appDir>/.staging-<pid>-<random>/ and renamed into place, so a reader (or a
 * second launcher starting at the same moment) never sees a half-copied folder. install.json is
 * rewritten when the launcher version or the source differs from the record. A newly placed
 * extension gets the record's install marker (ensureInstallMarker), so the bridge can still tell
 * it is the owned copy. `log` receives the one-line notes (default: stderr, never stdout).
 */
export async function ensureAppInstalled({ packageRoot, appDir, launcherVersion, log = writeNote }) {
  await sweepCrashedStaging(appDir);
  const result = {};
  const missing = [];
  for (const half of HALVES) {
    if (existsSync(join(appDir, half.name, half.sentinel))) result[half.name] = "present";
    else missing.push(half);
  }

  if (missing.length) {
    await mkdir(appDir, { recursive: true });
    const stagingDir = join(appDir, `.staging-${process.pid}-${randomBytes(6).toString("hex")}`);
    try {
      await mkdir(stagingDir);
      for (const half of missing) {
        const staged = join(stagingDir, half.name);
        if (half.name === "server") {
          await copyTree(join(packageRoot, "server"), staged, { skip: ["node_modules"] });
          await stageServerDependencies(packageRoot, staged); // throws rather than place a broken server
        } else {
          await copyTree(join(packageRoot, half.name), staged);
        }
        result[half.name] = await placeHalf(staged, join(appDir, half.name), {
          appDir,
          half: half.name,
          sentinel: half.sentinel,
          log,
        });
      }
    } finally {
      await rm(stagingDir, { recursive: true, force: true });
    }
  }

  if (result.extension === "created") {
    try {
      ensureInstallMarker(appDir); // best effort: it never throws, and this never stops a start
    } catch {
      // nothing to do
    }
  }

  const record = readInstallRecord(appDir);
  if (record.launcherVersion !== launcherVersion || record.source !== "npm") {
    writeInstallRecord(appDir, { launcherVersion, source: "npm" });
  }
  return { server: result.server, extension: result.extension };
}
