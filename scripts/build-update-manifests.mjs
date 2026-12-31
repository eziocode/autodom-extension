#!/usr/bin/env node
/**
 * scripts/build-update-manifests.mjs
 *
 * Regenerates the auto-update endpoint served from gh-pages:
 *
 *   updates.xml           — Chromium Omaha gupdate response
 *   updates.json          — checksummed metadata for the unpacked/share updater
 *   firefox-updates.json  — Firefox update manifest, only with --xpi-url
 *
 * Inputs (env or CLI flags):
 *   --version       <X.Y.Z>           default: extension/manifest.json version
 *   --extension-id  <32-char id>      env: EXTENSION_ID            (Chromium)
 *   --crx-url       <https://…/.crx>  env: CRX_URL
 *   --crx-sha256    <64 hex chars>    env: CRX_SHA256
 *   --zip-url       <https://…/.zip>  env: ZIP_URL
 *   --zip-sha256    <64 hex chars>    env: ZIP_SHA256
 *   --share-url     <https://…/.zip>  env: SHARE_URL     (optional, with sha256)
 *   --share-sha256  <64 hex chars>    env: SHARE_SHA256  (optional, with url)
 *   --xpi-url       <https://…/.xpi>  env: XPI_URL       (optional, with sha256)
 *   --xpi-sha256    <64 hex chars>    env: XPI_SHA256    (optional, with url)
 *   --published-at  <ISO timestamp>   env: PUBLISHED_AT (default: now)
 *   --out-dir       <path>            default: dist/update-manifests
 *
 * With the signed Firefox add-on and no Chromium artifact, it writes only
 * firefox-updates.json: signing is a separate, optional step of a release.
 *
 * The script REPLACES the entire updates.xml on disk with a single-version
 * document. Older CRXs still exist as GitHub Release assets, but the auto-
 * update channel always points at the newest one.
 *
 * Usage from the release workflow:
 *
 *   node scripts/build-update-manifests.mjs \
 *     --extension-id "$CHROME_EXTENSION_ID" \
 *     --crx-url "https://github.com/eziocode/autodom-extension/releases/download/v${V}/autodom-${V}.crx" \
 *     --crx-sha256 "$CRX_SHA256" \
 *     --zip-url "https://github.com/eziocode/autodom-extension/releases/download/v${V}/autodom-chrome-${V}.zip" \
 *     --zip-sha256 "$ZIP_SHA256"
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FIREFOX_ID } from "./firefox-manifest.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      out[key] = true;
    } else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

function escapeXmlAttr(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&apos;",
  }[ch]));
}

function loadJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  const chromeManifest = loadJson(join(ROOT, "extension/manifest.json"));

  const version = args.version || process.env.RELEASE_VERSION || chromeManifest.version;
  const extensionId = args["extension-id"] || process.env.EXTENSION_ID || process.env.CHROME_EXTENSION_ID;
  const crxUrl = args["crx-url"] || process.env.CRX_URL;
  const crxSha256 = args["crx-sha256"] || process.env.CRX_SHA256;
  const zipUrl = args["zip-url"] || process.env.ZIP_URL;
  const zipSha256 = args["zip-sha256"] || process.env.ZIP_SHA256;
  // The share bundle (server + extension) lets an installed bridge update its
  // own server. Optional so metadata for releases without one stays valid.
  const shareUrl = args["share-url"] || process.env.SHARE_URL;
  const shareSha256 = args["share-sha256"] || process.env.SHARE_SHA256;
  const xpiUrl = args["xpi-url"] || process.env.XPI_URL;
  const xpiSha256 = args["xpi-sha256"] || process.env.XPI_SHA256;
  const firefoxOnly = Boolean(xpiUrl || xpiSha256) && !(crxUrl || crxSha256 || zipUrl || zipSha256 || shareUrl || shareSha256);
  const publishedAt = args["published-at"] || process.env.PUBLISHED_AT || new Date().toISOString();
  const outDir = resolve(ROOT, args["out-dir"] || "dist/update-manifests");

  const errors = [];
  if (!version) errors.push("missing --version (or RELEASE_VERSION env)");
  if (!firefoxOnly) {
    if (!extensionId) errors.push("missing --extension-id (or EXTENSION_ID env)");
    if (!crxUrl) errors.push("missing --crx-url (or CRX_URL env)");
    if (!crxSha256) errors.push("missing --crx-sha256 (or CRX_SHA256 env)");
    if (!zipUrl) errors.push("missing --zip-url (or ZIP_URL env)");
    if (!zipSha256) errors.push("missing --zip-sha256 (or ZIP_SHA256 env)");
  }
  if (xpiSha256 && !xpiUrl) errors.push("missing --xpi-url (or XPI_URL env)");
  if (xpiUrl && !xpiSha256) errors.push("missing --xpi-sha256 (or XPI_SHA256 env)");
  if (errors.length) {
    console.error("[build-update-manifests] aborting:");
    for (const e of errors) console.error("  - " + e);
    process.exit(2);
  }

  if (!/^\d+\.\d+\.\d+(\.\d+)?$/.test(version)) errors.push("version must be X.Y.Z or X.Y.Z.W");
  if (!firefoxOnly) {
    if (!/^[a-p]{32}$/.test(extensionId)) errors.push("extension id must be 32 lowercase a-p chars");
    if (!/^https:\/\//i.test(crxUrl)) errors.push("CRX URL must use HTTPS");
    if (!/^https:\/\//i.test(zipUrl)) errors.push("ZIP URL must use HTTPS");
    if (!/^[a-f0-9]{64}$/i.test(crxSha256 || "")) errors.push("CRX SHA-256 must be 64 hex chars");
    if (!/^[a-f0-9]{64}$/i.test(zipSha256 || "")) errors.push("ZIP SHA-256 must be 64 hex chars");
  }
  if (xpiUrl && !/^https:\/\//i.test(xpiUrl)) errors.push("XPI URL must use HTTPS");
  if (xpiUrl && !/^[a-f0-9]{64}$/i.test(xpiSha256)) errors.push("XPI SHA-256 must be 64 hex chars");
  if (Boolean(shareUrl) !== Boolean(shareSha256)) errors.push("share bundle needs both --share-url and --share-sha256");
  if (shareUrl && !/^https:\/\//i.test(shareUrl)) errors.push("SHARE URL must use HTTPS");
  if (shareSha256 && !/^[a-f0-9]{64}$/i.test(shareSha256)) errors.push("SHARE SHA-256 must be 64 hex chars");
  if (!Number.isFinite(Date.parse(publishedAt))) errors.push("published-at must be an ISO timestamp");
  if (errors.length) {
    console.error("[build-update-manifests] aborting:");
    for (const e of errors) console.error("  - " + e);
    process.exit(2);
  }

  mkdirSync(outDir, { recursive: true });

  if (xpiUrl) {
    const update = { version, update_link: xpiUrl, update_hash: `sha256:${xpiSha256.toLowerCase()}` };
    const firefoxPath = join(outDir, "firefox-updates.json");
    writeFileSync(firefoxPath, JSON.stringify({ addons: { [FIREFOX_ID]: { updates: [update] } } }, null, 2) + "\n", "utf8");
    console.log(`[build-update-manifests] wrote ${firefoxPath} (v${version}, ${xpiUrl})`);
    if (firefoxOnly) return;
  }

  const xml =
    `<?xml version='1.0' encoding='UTF-8'?>\n` +
    `<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>\n` +
    `  <app appid='${escapeXmlAttr(extensionId)}'>\n` +
    `    <updatecheck codebase='${escapeXmlAttr(crxUrl)}' version='${escapeXmlAttr(version)}' />\n` +
    `  </app>\n` +
    `</gupdate>\n`;

  const xmlPath = join(outDir, "updates.xml");
  writeFileSync(xmlPath, xml, "utf8");

  const metadata = {
    schemaVersion: 1,
    extensionId,
    version,
    publishedAt: new Date(publishedAt).toISOString(),
    artifacts: {
      crx: { url: crxUrl, sha256: crxSha256.toLowerCase() },
      zip: { url: zipUrl, sha256: zipSha256.toLowerCase() },
      ...(shareUrl
        ? { share: { url: shareUrl, sha256: shareSha256.toLowerCase() } }
        : {}),
    },
  };
  const jsonPath = join(outDir, "updates.json");
  writeFileSync(jsonPath, JSON.stringify(metadata, null, 2) + "\n", "utf8");

  console.log(`[build-update-manifests] wrote ${xmlPath}`);
  console.log(`[build-update-manifests]   version       = ${version}`);
  console.log(`[build-update-manifests]   chrome ext id = ${extensionId}`);
  console.log(`[build-update-manifests]   crx url       = ${crxUrl}`);
  console.log(`[build-update-manifests]   zip url       = ${zipUrl}`);
  if (shareUrl) console.log(`[build-update-manifests]   share url     = ${shareUrl}`);
  console.log(`[build-update-manifests]   metadata      = ${jsonPath}`);
}

main();
