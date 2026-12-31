#!/usr/bin/env node

// node scripts/verify-update-channel.mjs [base URL] [expected version] [--firefox]
// --firefox checks the Firefox channel instead of the Chromium one.
import { createHash } from "node:crypto";
import { FIREFOX_ID } from "./firefox-manifest.mjs";

const positional = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
const baseUrl = (positional[0] || "https://eziocode.github.io/autodom-extension").replace(/\/$/, "");
const expectedVersion = positional[1] || "";
const MAX_ARTIFACT_BYTES = 50 * 1024 * 1024;

function fail(message) {
  throw new Error(`[verify-update-channel] ${message}`);
}

async function fetchOk(url) {
  const response = await fetch(url, { redirect: "follow", cache: "no-store" });
  if (!response.ok) fail(`${url} returned HTTP ${response.status}`);
  return response;
}

async function sha256Response(response, label) {
  const hash = createHash("sha256");
  let bytes = 0;
  const reader = response.body?.getReader();
  if (!reader) fail(`${label} response has no body`);
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_ARTIFACT_BYTES) fail(`${label} exceeds 50 MiB safety limit`);
    hash.update(value);
  }
  return { sha256: hash.digest("hex"), bytes };
}

async function verifyFirefox() {
  const channel = await (await fetchOk(`${baseUrl}/firefox-updates.json`)).json();
  const update = channel?.addons?.[FIREFOX_ID]?.updates?.at(-1);
  if (!update) fail(`firefox-updates.json has no update for ${FIREFOX_ID}`);
  if (expectedVersion && update.version !== expectedVersion) {
    fail(`published Firefox version ${update.version} != expected ${expectedVersion}`);
  }
  if (!/^https:\/\//.test(update.update_link || "")) fail("invalid Firefox update_link");
  if (!/^sha256:[a-f0-9]{64}$/.test(update.update_hash || "")) fail("invalid Firefox update_hash");
  // The copy that `autodom setup` links to for a first install is the same file.
  for (const url of [update.update_link, `${baseUrl}/autodom-firefox.xpi`]) {
    const actual = await sha256Response(await fetchOk(url), url);
    if (`sha256:${actual.sha256}` !== update.update_hash) {
      fail(`${url} SHA-256 mismatch: ${actual.sha256} != ${update.update_hash.slice(7)}`);
    }
    console.log(`[verify-update-channel] ${url}: ${actual.bytes} bytes, sha256=${actual.sha256}`);
  }
  console.log(`[verify-update-channel] OK Firefox v${update.version} (${FIREFOX_ID})`);
}

if (process.argv.includes("--firefox")) {
  await verifyFirefox();
  process.exit(0);
}

const metadataResponse = await fetchOk(`${baseUrl}/updates.json`);
const metadata = await metadataResponse.json();
if (metadata?.schemaVersion !== 1) fail("unsupported updates.json schemaVersion");
if (!/^[a-p]{32}$/.test(metadata?.extensionId || "")) fail("invalid extensionId");
if (!/^\d+\.\d+\.\d+(\.\d+)?$/.test(metadata?.version || "")) fail("invalid version");
if (expectedVersion && metadata.version !== expectedVersion) {
  fail(`published version ${metadata.version} != expected ${expectedVersion}`);
}

const xml = await (await fetchOk(`${baseUrl}/updates.xml`)).text();
if (!xml.includes(`appid='${metadata.extensionId}'`) && !xml.includes(`appid="${metadata.extensionId}"`)) {
  fail("updates.xml extension ID does not match updates.json");
}
if (!xml.includes(`version='${metadata.version}'`) && !xml.includes(`version="${metadata.version}"`)) {
  fail("updates.xml version does not match updates.json");
}

// The share bundle is optional in the schema, but once a release publishes
// one it must download and match its checksum like the others.
const kinds = ["crx", "zip", ...(metadata?.artifacts?.share ? ["share"] : [])];
for (const kind of kinds) {
  const artifact = metadata?.artifacts?.[kind];
  if (!artifact || !/^https:\/\//.test(artifact.url || "")) fail(`invalid ${kind} URL`);
  if (!/^[a-f0-9]{64}$/.test(artifact.sha256 || "")) fail(`invalid ${kind} SHA-256`);
  const actual = await sha256Response(await fetchOk(artifact.url), kind);
  if (actual.sha256 !== artifact.sha256) {
    fail(`${kind} SHA-256 mismatch: ${actual.sha256} != ${artifact.sha256}`);
  }
  console.log(`[verify-update-channel] ${kind}: ${actual.bytes} bytes, sha256=${actual.sha256}`);
}

console.log(`[verify-update-channel] OK v${metadata.version} (${metadata.extensionId})`);
