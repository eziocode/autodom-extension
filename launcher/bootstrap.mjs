// The npm launcher's logic, kept apart from the bin so tests can import it.
//
// The npm package carries a copy of server/ and extension/. On first run the launcher copies
// both into the folder AutoDOM owns (~/AutoDOM, see server/app-home.js) and from then on starts
// only what lives there, so the updater keeps that folder current without npm. A half that is
// already there is never touched: it may be newer than the package.
//
// Node built-ins only (plus the package's own server/app-home.js): this runs before anything is
// installed, and on the server path it must never write to stdout (the MCP channel).
import { existsSync } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readlink, rename, rm, symlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { readInstallRecord, writeInstallRecord } from "../server/app-home.js";

export { launcherTooOld } from "../server/app-home.js";

/** What the command line asks for; anything unrecognised goes to the server untouched. */
export function resolveCommand(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const first = args[0];
  if (first === "setup") return { kind: "setup", args: args.slice(1) };
  if (first === "--postinstall") return { kind: "postinstall", args: args.slice(1) };
  if (first === "--version" || first === "-v") return { kind: "version", args: args.slice(1) };
  if (first === "--help" || first === "-h") return { kind: "help", args: args.slice(1) };
  return { kind: "server", args: [...args] };
}

/**
 * The npm postinstall runs only for a real per-user global install: never as root (a root-owned
 * ~/AutoDOM and a helper registered for root help nobody), never for a local install, and never
 * when AUTODOM_SKIP_POSTINSTALL is set.
 */
export function shouldRunPostinstall({ uid, env }) {
  const e = env || {};
  if (uid === 0) return false;
  if (e.npm_config_global !== "true") return false;
  if (e.AUTODOM_SKIP_POSTINSTALL !== undefined && e.AUTODOM_SKIP_POSTINSTALL !== "") return false;
  return true;
}

// Recursive copy: folders, files (mode kept) and symlinks (copied as links, not followed).
// `skip` names entries left out at the top level only.
async function copyTree(from, to, skip = []) {
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    if (skip.includes(entry.name)) continue;
    const src = join(from, entry.name);
    const dst = join(to, entry.name);
    if (entry.isDirectory()) {
      await copyTree(src, dst);
    } else if (entry.isSymbolicLink()) {
      await symlink(await readlink(src), dst);
    } else if (entry.isFile()) {
      await copyFile(src, dst);
    }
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

// Move a staged half into place. "created" when this call put it there; "present" when another
// process got there first. A partial folder (no sentinel) is moved aside into the staging folder
// first, so it is removed with it.
async function placeHalf(staged, target, sentinel, stagingDir) {
  try {
    await rename(staged, target);
    return "created";
  } catch (err) {
    if (existsSync(join(target, sentinel))) return "present";
    if (!(await exists(target))) throw err;
  }
  await rename(target, join(stagingDir, `partial-${randomBytes(4).toString("hex")}`));
  try {
    await rename(staged, target);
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
 * rewritten when the launcher version or the source differs from the record.
 */
export async function ensureAppInstalled({ packageRoot, appDir, launcherVersion }) {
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
          await copyTree(join(packageRoot, "server"), staged, ["node_modules"]);
          const deps = join(packageRoot, "node_modules");
          if (existsSync(deps)) await copyTree(deps, join(staged, "node_modules"));
        } else {
          await copyTree(join(packageRoot, half.name), staged);
        }
        result[half.name] = await placeHalf(staged, join(appDir, half.name), half.sentinel, stagingDir);
      }
    } finally {
      await rm(stagingDir, { recursive: true, force: true });
    }
  }

  const record = readInstallRecord(appDir);
  if (record.launcherVersion !== launcherVersion || record.source !== "npm") {
    writeInstallRecord(appDir, { launcherVersion, source: "npm" });
  }
  return { server: result.server, extension: result.extension };
}
