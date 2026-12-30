// Builds both packages from extension/: dist/chrome + its zips (build-chrome.sh),
// then dist/firefox + autodom-firefox-<version>.zip.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { toFirefoxManifest } from "./firefox-manifest.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist");
const OUT = join(DIST, "firefox");

execFileSync("bash", [join(ROOT, "scripts", "build-chrome.sh")], { stdio: "inherit" });

rmSync(OUT, { recursive: true, force: true });
cpSync(join(DIST, "chrome"), OUT, { recursive: true });
const firefoxOnly = join(ROOT, "extension", "firefox");
if (existsSync(firefoxOnly)) {
  cpSync(firefoxOnly, join(OUT, "firefox"), {
    recursive: true,
    filter: (path) => basename(path) !== ".DS_Store" && !path.endsWith(".swp"),
  });
}

const manifest = toFirefoxManifest(JSON.parse(readFileSync(join(OUT, "manifest.json"), "utf8")));
writeFileSync(join(OUT, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

const zip = join(DIST, `autodom-firefox-${manifest.version}.zip`);
rmSync(zip, { force: true }); // zip would add to an old archive
execFileSync("zip", ["-qr", zip, "."], { cwd: OUT });
console.log(`[OK] ${zip}`);
