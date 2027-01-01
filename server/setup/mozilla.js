// The add-on with Mozilla's signature: is there one, and is a downloaded file really it? The place is
// AutoDOM's own firefox-updates.json on GitHub Pages, which Firefox reads for updates too. This is setup's
// only request to another computer, and it is made only when Firefox was chosen.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FIREFOX_EXTENSION_ID } from "../native-host-install.js";
import { compareExtensionVersions, downloadVerifiedArchive, parseZipEntries, readZipEntryData } from "../update-utils.js";
import { FIREFOX_ADDON_MIN } from "./platform.js";

export const FIREFOX_UPDATES_URL = "https://eziocode.github.io/autodom-extension/firefox-updates.json";
/** The same file under an address that Firefox installs from when it is opened. */
export const FIREFOX_XPI_URL = "https://eziocode.github.io/autodom-extension/autodom-firefox.xpi";
// The one address a version is published at. Compared as parsed, so nothing in it can lead elsewhere.
const isOurs = (link, version) => {
  const url = URL.canParse(link) ? new URL(link) : null;
  return url?.href === `https://github.com/eziocode/autodom-extension/releases/download/v${version}/autodom-firefox-${version}.xpi`;
};

/**
 * { state: "there", version, url, sha256 }, { state: "none", version? } (version: one that is too old), or
 * { state: "unknown" } when that could not be found out.
 */
export async function findSigned({ fetch = globalThis.fetch, timeoutMs = 5000 } = {}) {
  try {
    const res = await fetch(FIREFOX_UPDATES_URL, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 404) return { state: "none" };
    if (!res.ok) return { state: "unknown" };
    // Up to 10.0.0 the add-on had another ID: its entry is none of ours.
    const update = (await res.json()).addons[FIREFOX_EXTENSION_ID]?.updates?.at(-1);
    if (!update) return { state: "none" };
    const { version, update_link: url, update_hash: hash } = update;
    const sha256 = /^sha256:([0-9a-f]{64})$/.exec(hash)?.[1];
    if (!/^\d+(\.\d+){0,3}$/.test(version) || !isOurs(url, version) || !sha256) return { state: "unknown" };
    return compareExtensionVersions(version, FIREFOX_ADDON_MIN) < 0 ? { state: "none", version } : { state: "there", version, url, sha256 };
  } catch {
    return { state: "unknown" };
  }
}

// Is it a PKCS#7 signature at all: one DER sequence, as long as it says, of the type signedData.
const SIGNED_DATA = Buffer.from("06092a864886f70d010702", "hex");
function looksSigned(data) {
  if (data.length < 20 || data[0] !== 0x30 || !(data[1] & 0x80)) return false;
  const size = data[1] & 0x7f;
  if (size < 1 || size > 4) return false;
  const start = 2 + size;
  return start + data.readUIntBE(2, size) === data.length && data.subarray(start, start + SIGNED_DATA.length).equals(SIGNED_DATA);
}

/**
 * Throws unless the file is our add-on in this version and has the files of a signature. Whether the signature is
 * good is not looked at here: Firefox does that, and takes no other.
 */
export function checkSigned(file, version) {
  const buffer = readFileSync(file);
  const entries = parseZipEntries(buffer);
  const part = (name) => {
    const entry = entries.find((e) => e.name === name);
    return entry && entry.uncompressedSize < 1e6 ? readZipEntryData(buffer, entry) : Buffer.alloc(0);
  };
  if (!looksSigned(part("META-INF/mozilla.rsa")) || !part("META-INF/mozilla.sf").length || !part("META-INF/manifest.mf").length) throw new Error("it carries no signature");
  const entry = entries.find((e) => e.name === "manifest.json");
  if (!entry || entry.uncompressedSize > 1e6) throw new Error("it is no add-on");
  let manifest;
  try {
    manifest = JSON.parse(readZipEntryData(buffer, entry).toString("utf8"));
  } catch {
    throw new Error("its manifest cannot be read");
  }
  if (manifest.browser_specific_settings?.gecko?.id !== FIREFOX_EXTENSION_ID) throw new Error("it is another add-on");
  if (manifest.version !== version) throw new Error(`it is not version ${version}`);
}

/** Downloads what findSigned found into `dir`, checks it, and returns its path. */
export async function fetchSigned({ version, url, sha256 }, dir, { fetch = globalThis.fetch, timeoutMs = 120000 } = {}) {
  const file = join(dir, `autodom-firefox-${version}.xpi`);
  await downloadVerifiedArchive(await fetch(url, { signal: AbortSignal.timeout(timeoutMs) }), file, sha256);
  checkSigned(file, version);
  return file;
}
