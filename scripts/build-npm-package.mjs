#!/usr/bin/env node
// Builds the npm package `autodom`: the launcher (launcher/ → bin/) plus copies of server/ and
// extension/. On first run the launcher copies those two into ~/AutoDOM and from then on starts
// only what lives there (see launcher/bootstrap.mjs).
//
//   node scripts/build-npm-package.mjs [--out <dir>] [--name <npm name>]
//
// Defaults: --out dist/npm, --name autodom. The output folder is replaced. This script only
// builds; nothing here publishes.
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, isAbsolute, parse, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const opts = { out: join(ROOT, "dist", "npm"), name: "autodom" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--out") opts.out = resolve(value());
    else if (a === "--name") opts.name = value();
    else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

// Dev junk left out everywhere, as scripts/build-chrome.sh does for the extension.
const junk = (name) => name === ".DS_Store" || name.endsWith(".swp");

function copyTree(from, to, skipTop = []) {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (junk(entry.name) || skipTop.includes(entry.name)) continue;
    const src = join(from, entry.name);
    const dst = join(to, entry.name);
    if (entry.isDirectory()) copyTree(src, dst);
    else if (entry.isFile()) copyFileSync(src, dst);
  }
}

// The output folder is deleted first: refuse anything that is, or contains, the repository.
function assertSafeOut(out) {
  const rel = relative(out, ROOT);
  const outside = rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  if (out === parse(out).root || !outside) {
    throw new Error(`refusing to replace ${out}: it is or contains the repository`);
  }
}

function main() {
  const { out, name } = parseArgs(process.argv.slice(2));
  assertSafeOut(out);
  const server = JSON.parse(readFileSync(join(ROOT, "server", "package.json"), "utf8"));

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
    files: ["bin/", "server/", "extension/"],
    scripts: { postinstall: "node bin/autodom.mjs --postinstall" },
    engines: server.engines,
    dependencies: server.dependencies,
  };
  writeFileSync(join(out, "package.json"), JSON.stringify(pkg, null, 2) + "\n");

  copyFileSync(join(ROOT, "launcher", "autodom.mjs"), join(out, "bin", "autodom.mjs"));
  chmodSync(join(out, "bin", "autodom.mjs"), 0o755);
  copyFileSync(join(ROOT, "launcher", "bootstrap.mjs"), join(out, "bin", "bootstrap.mjs"));
  copyFileSync(join(ROOT, "launcher", "README.md"), join(out, "README.md"));

  copyTree(join(ROOT, "server"), join(out, "server"), ["node_modules", "test"]);
  copyTree(join(ROOT, "extension"), join(out, "extension"));

  process.stdout.write(`[OK] ${name}@${server.version} → ${out}\n`);
}

try {
  main();
} catch (err) {
  process.stderr.write(`build-npm-package: ${err.message}\n`);
  process.exit(1);
}
