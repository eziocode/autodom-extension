#!/usr/bin/env node
// Is a signed Firefox add-on the one this checkout builds, and did Mozilla sign it? Mozilla only adds
// META-INF/, so every other file has to be there with the same content, and no more. The signature is
// verified (firefox-signature.mjs), which needs the command openssl.
//
//   node scripts/build-extensions.mjs
//   node scripts/check-signed-firefox.mjs --xpi dist/autodom-firefox-1.2.3.xpi --build dist/firefox
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { FIREFOX_ID } from "./firefox-manifest.mjs";
import { filesOf, verifySignature } from "./firefox-signature.mjs";

const filesIn = (dir) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/"));

/** The number of files; throws what is wrong. root, openssl: see verifySignature, for tests only. */
export function checkSignedFirefox({ xpi, build, root, openssl }) {
  const signed = filesOf(readFileSync(xpi));
  try {
    verifySignature(signed, { id: FIREFOX_ID, root, openssl });
  } catch (err) {
    throw new Error(`${xpi}: ${err.message}`);
  }
  const names = [...signed.keys()].filter((name) => !name.startsWith("META-INF/"));
  const built = new Set(filesIn(build));
  const wrong = [
    ...names.filter((name) => !built.has(name)).map((name) => `${name} is not in the build`),
    ...[...built].flatMap((name) => {
      if (!signed.has(name)) return [`${name} is missing`];
      return signed.get(name).equals(readFileSync(join(build, name))) ? [] : [`${name} differs from the build`];
    }),
  ];
  if (wrong.length) throw new Error(`${xpi} is not what this tag builds:\n  ${wrong.slice(0, 20).join("\n  ")}`);
  return built.size;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const [xpi, build] = ["--xpi", "--build"].map((name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null));
  try {
    if (!xpi || !build) throw new Error("needs --xpi and --build");
    console.log(`${xpi}: signed by Mozilla, and its ${checkSignedFirefox({ xpi, build })} other files are the ones this tag builds`);
  } catch (err) {
    console.error(`✘ ${err.message}`);
    process.exitCode = 1;
  }
}
