#!/usr/bin/env node
// Builds the npm package `autodom`: the launcher (launcher/ → bin/) plus copies of server/ and
// extension/. On first run the launcher copies those two into ~/AutoDOM and from then on starts
// only what lives there (see launcher/bootstrap.mjs).
//
//   node scripts/build-npm-package.mjs [--out <dir>] [--name <npm name>] [--root <repository>]
//                                      [--allow-dirty]
//
// Defaults: --root the repository this script lives in, --out <root>/dist/npm, --name autodom.
// The output folder is replaced, but only when it is
// empty or a previous build of the same package, never a source folder. Only files git tracks
// under server/ (minus server/test/) and extension/ are packed, so it must run in a git checkout.
// Packing copies the working tree, so the build refuses uncommitted changes to tracked files
// under server/, extension/ or launcher/ unless --allow-dirty is given (untracked files are never
// packed and do not count). The package carries npm-shrinkwrap.json, made from
// server/package-lock.json, so an install gets the dependency tree the tests ran against.
// This script only builds; nothing here publishes.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, isAbsolute, parse, sep } from "node:path";
import { fileURLToPath } from "node:url";

// The repository the package is built from: the one this script lives in, unless --root names
// another (tests build from a throwaway repository). Every source path below comes from it.
let ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const opts = { out: null, name: "@aswincodes/autodom", root: ROOT, allowDirty: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--out") opts.out = resolve(value());
    else if (a === "--name") opts.name = value();
    else if (a === "--root") opts.root = resolve(value());
    else if (a === "--allow-dirty") opts.allowDirty = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!opts.out) opts.out = join(opts.root, "dist", "npm");
  return opts;
}

// Dev junk left out everywhere, as scripts/build-chrome.sh does for the extension.
const junk = (name) => name === ".DS_Store" || name.endsWith(".swp");

// Only files git tracks are packed, so an untracked .env, log or local config in a developer's
// checkout never ends up in a published package.
function trackedFiles() {
  let out;
  try {
    out = execFileSync("git", ["ls-files", "-z", "--", "server", "extension"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    throw new Error(
      `cannot list tracked files with git in ${ROOT} (git missing, or not a git checkout): ${err.message.split("\n")[0]}`,
    );
  }
  return out
    .split("\0")
    .filter(Boolean)
    .filter((f) => !f.startsWith("server/test/") && !/^server\/node_modules(\/|$)/.test(f)) // also a link of that name
    .filter((f) => !f.split("/").some(junk));
}

const DIRTY_REFUSAL =
  "Refusing to build: uncommitted changes under server/, extension/ or launcher/. Commit them, or pass --allow-dirty.";

// Tracked files under the packed folders that differ from HEAD (staged, modified or deleted).
function dirtyTree() {
  let out;
  try {
    out = execFileSync(
      "git",
      ["status", "--porcelain", "--untracked-files=no", "--", "server", "extension", "launcher"],
      { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (err) {
    throw new Error(`cannot read git status in ${ROOT}: ${err.message.split("\n")[0]}`);
  }
  return out.trim() !== "";
}

// npm-shrinkwrap.json: server/package-lock.json with the root renamed to the package, so a
// global install resolves exactly the tree that was tested.
function shrinkwrap(name, version) {
  const lock = JSON.parse(readFileSync(join(ROOT, "server", "package-lock.json"), "utf8"));
  lock.name = name;
  lock.version = version;
  if (lock.packages && lock.packages[""]) {
    lock.packages[""] = { ...lock.packages[""], name, version };
  }
  return lock;
}

function copyTracked(files, out) {
  for (const rel of files) {
    const src = join(ROOT, ...rel.split("/"));
    let info;
    try {
      info = lstatSync(src);
    } catch {
      continue; // tracked but deleted in the working tree
    }
    if (!info.isFile()) continue;
    const dst = join(out, ...rel.split("/"));
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
  }
}

const isInside = (child, parent) => {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

// The output folder is cleared before writing. Refuse the repository root, any ancestor of it,
// anything inside its source folders, and a non-empty folder that is not a previous build of
// this same package (its package.json names `name`).
function assertSafeOut(out, name) {
  if (out === parse(out).root || isInside(ROOT, out)) {
    throw new Error(`refusing to clear ${out}: it is or contains the repository`);
  }
  for (const dir of ["server", "extension", "launcher", ".git"]) {
    if (isInside(out, join(ROOT, dir))) throw new Error(`refusing to clear ${out}: it is inside ${dir}/`);
  }
  if (!existsSync(out)) return;
  if (!statSync(out).isDirectory()) throw new Error(`refusing to replace ${out}: it is not a folder`);
  if (readdirSync(out).length === 0) return;
  let previous = null;
  try {
    previous = JSON.parse(readFileSync(join(out, "package.json"), "utf8")).name;
  } catch {
    // no readable package.json
  }
  if (previous !== name) {
    throw new Error(`refusing to clear ${out}: it is not empty and not a previous build of ${name}`);
  }
}

function main() {
  const { out, name, root, allowDirty } = parseArgs(process.argv.slice(2));
  ROOT = root;
  assertSafeOut(out, name);
  if (!allowDirty && dirtyTree()) throw new Error(DIRTY_REFUSAL);
  const files = trackedFiles();
  const server = JSON.parse(readFileSync(join(ROOT, "server", "package.json"), "utf8"));
  const lock = shrinkwrap(name, server.version);

  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, "bin"), { recursive: true });

  const pkg = {
    name,
    version: server.version,
    description:
      "AutoDOM: let AI agents drive your Chromium browser. Installs the AutoDOM MCP bridge and browser extension.",
    license: server.license,
    repository: { type: "git", url: "git+https://github.com/eziocode/autodom-extension.git" },
    type: "module",
    bin: { autodom: "bin/autodom.mjs" },
    files: ["bin/", "server/", "extension/", "npm-shrinkwrap.json"],
    scripts: { postinstall: "node bin/autodom.mjs --postinstall" },
    engines: server.engines,
    dependencies: server.dependencies,
  };
  writeFileSync(join(out, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  writeFileSync(join(out, "npm-shrinkwrap.json"), JSON.stringify(lock, null, 2) + "\n");

  copyFileSync(join(ROOT, "launcher", "autodom.mjs"), join(out, "bin", "autodom.mjs"));
  chmodSync(join(out, "bin", "autodom.mjs"), 0o755);
  copyFileSync(join(ROOT, "launcher", "bootstrap.mjs"), join(out, "bin", "bootstrap.mjs"));
  copyFileSync(join(ROOT, "launcher", "README.md"), join(out, "README.md"));

  copyTracked(files, out);

  process.stdout.write(`[OK] ${name}@${server.version} → ${out}\n`);
}

try {
  main();
} catch (err) {
  process.stderr.write(`build-npm-package: ${err.message}\n`);
  process.exit(1);
}
