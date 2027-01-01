// node scripts/firefox-channel-guard.mjs <live firefox-updates.json> <version>
// Fails when the version is older than the live one. No file yet: anything may be published.
import { existsSync, readFileSync } from "node:fs";
import { compareExtensionVersions } from "../server/update-utils.js";
import { FIREFOX_ID } from "./firefox-manifest.mjs";

const [file, version] = process.argv.slice(2);
if (existsSync(file)) {
  const live = JSON.parse(readFileSync(file, "utf8")).addons[FIREFOX_ID]?.updates.at(-1).version; // none: up to 10.0.0 the add-on had another ID
  if (live && compareExtensionVersions(version, live) < 0) {
    console.error(`✘ ${version} is older than the live Firefox version ${live}`);
    process.exit(1);
  }
}
