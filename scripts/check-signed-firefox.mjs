#!/usr/bin/env node
// Is a signed Firefox add-on the one this checkout builds? Mozilla only adds META-INF/, so every
// other file has to be there with the same content, and no more.
// The signature itself is not verified here, only that there is one: Firefox verifies it.
//
//   node scripts/build-extensions.mjs
//   node scripts/check-signed-firefox.mjs --xpi dist/autodom-firefox-1.2.3.xpi --build dist/firefox
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { extractZipArchive } from "../server/update-utils.js";

const filesIn = (dir) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/"));

const argv = process.argv.slice(2);
const [xpi, build] = ["--xpi", "--build"].map((name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null));
const dir = mkdtempSync(join(tmpdir(), "autodom-signed-"));
try {
  if (!xpi || !build) throw new Error("needs --xpi and --build");
  await extractZipArchive(xpi, dir);
  const all = filesIn(dir);
  if (!all.some((name) => name.toLowerCase() === "meta-inf/mozilla.rsa")) throw new Error(`${xpi} carries no Mozilla signature`);
  const signed = new Set(all.filter((name) => !name.startsWith("META-INF/")));
  const built = new Set(filesIn(build));
  const wrong = [
    ...[...signed].filter((name) => !built.has(name)).map((name) => `${name} is not in the build`),
    ...[...built].flatMap((name) => {
      if (!signed.has(name)) return [`${name} is missing`];
      return readFileSync(join(dir, name)).equals(readFileSync(join(build, name))) ? [] : [`${name} differs from the build`];
    }),
  ];
  if (wrong.length) throw new Error(`${xpi} is not what this tag builds:\n  ${wrong.slice(0, 20).join("\n  ")}`);
  console.log(`${xpi}: its ${built.size} files are the ones this tag builds, and a signature was added`);
} catch (err) {
  console.error(`✘ ${err.message}`);
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
