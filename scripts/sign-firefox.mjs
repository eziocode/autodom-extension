#!/usr/bin/env node
// Has Mozilla sign the Firefox add-on, unlisted, with nothing but Node: this runs where Mozilla's
// keys are, and other people's code should not (scripts/pack-crx.mjs, the same for Chromium).
//
//   AMO_JWT_ISSUER=… AMO_JWT_SECRET=… node scripts/sign-firefox.mjs --zip dist/autodom-firefox-1.2.3.zip \
//     --notes docs/FIREFOX-REVIEW-NOTES.md --out dist/autodom-firefox-1.2.3.xpi
//
// The same requests as `web-ext sign --channel unlisted` (10.10.0) makes: upload, wait for the
// validation, make a version of it, wait for the approval, download. Mozilla documents them at
// https://mozilla.github.io/addons-server/topics/api/addons.html
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { FIREFOX_ID } from "./firefox-manifest.mjs";

const VALIDATION_MS = 5 * 60_000;
const APPROVAL_MS = 15 * 60_000;
const DOWNLOAD_MS = 2 * 60_000;
const MOZILLA = "https://addons.mozilla.org";

// A new one for each request: it holds for five minutes.
function token({ issuer, secret }) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const iat = Math.floor(Date.now() / 1000);
  const text = `${part({ alg: "HS256", typ: "JWT" })}.${part({ iss: issuer, jti: randomUUID(), iat, exp: iat + 300 })}`;
  return `${text}.${createHmac("sha256", secret).update(text).digest("base64url")}`;
}

/**
 * Where the signed add-on may be fetched from: the service itself, or over https another address of
 * Mozilla's, which gets no keys. Throws for any other.
 */
export function downloadFrom(address, base) {
  const url = new URL(address, base);
  if (url.origin === new URL(base).origin) return { url: url.href, withKeys: true };
  const mozillas = new URL(base).origin === MOZILLA && url.protocol === "https:" && /(^|\.)mozilla\.(org|net)$/.test(url.hostname);
  if (!mozillas) throw new Error(`Download: ${url.origin} is no address of Mozilla's`);
  return { url: url.href, withKeys: false };
}

export async function signAddon({
  zip, name, notes, keys, base = MOZILLA, pollMs = 5000,
  validationMs = VALIDATION_MS, approvalMs = APPROVAL_MS, downloadMs = DOWNLOAD_MS, log = console.log,
}) {
  const api = (path) => new URL(`/api/v5/addons/${path}`, base).href;

  // No redirect is followed: each would take the keys, or what is sent, somewhere else.
  async function request(what, url, { method = "GET", body, withKeys = true } = {}) {
    const headers = {
      "User-Agent": "autodom-release",
      ...(withKeys && { Authorization: `JWT ${token(keys)}` }),
      ...(typeof body === "string" && { "Content-Type": "application/json" }),
    };
    const res = await fetch(url, { method, body, headers, redirect: "manual", signal: AbortSignal.timeout(120_000) }).catch((err) => {
      throw Object.assign(new Error(`${what}: ${err.cause?.message || err.message}`), { passing: true });
    });
    if (res.ok || (res.status >= 300 && res.status < 400)) return res;
    const error = new Error(`${what}: HTTP ${res.status} ${(await res.text().catch(() => "")).slice(0, 2000)}`);
    throw Object.assign(error, { passing: res.status >= 500 || res.status === 429 });
  }
  async function json(...args) {
    const res = await request(...args);
    if (!res.ok) throw new Error(`${args[0]}: an unexpected redirect (HTTP ${res.status})`);
    return res.json();
  }
  // Asks until there is an answer that counts, also past failures that may pass. { found } or { last }: why not.
  // For questions only: nobody knows whether something sent has arrived, so that is never repeated.
  async function until(ms, ask) {
    let last = null;
    for (const end = Date.now() + ms; ; await sleep(pollMs)) {
      try {
        const found = await ask();
        if (found) return { found };
        last = null;
      } catch (err) {
        if (!err.passing) throw err;
        last = err;
      }
      if (Date.now() > end) return { last };
    }
  }
  const because = (last) => (last ? ` (${last.message})` : "");
  async function download(address) {
    let at = downloadFrom(address, base);
    for (let i = 0; i < 4; i++) {
      const res = await request("Download", at.url, { withKeys: at.withKeys });
      if (res.ok) return Buffer.from(await res.arrayBuffer());
      at = downloadFrom(new URL(res.headers.get("location") || "", at.url), base);
    }
    throw new Error("Download: too many redirects");
  }

  const form = new FormData();
  form.set("channel", "unlisted");
  form.set("upload", new File([zip], name));
  const { uuid } = await json("Upload", api("upload/"), { method: "POST", body: form });
  log("Uploaded. Waiting for the validation…");
  const validation = await until(validationMs, async () => {
    const upload = await json("Validation", api(`upload/${uuid}/`));
    return upload.processed && upload;
  });
  if (!validation.found) throw new Error(`Mozilla did not finish the validation in time${because(validation.last)}`);
  if (!validation.found.valid) throw new Error(`Mozilla found errors:\n${JSON.stringify(validation.found.validation, null, 2).slice(0, 20_000)}`);

  const { version } = await json("Submission", api(`addon/${FIREFOX_ID}/`), {
    method: "PUT",
    body: JSON.stringify({ version: { upload: uuid, approval_notes: notes } }),
  });
  log("Submitted. Waiting for the approval…");
  const approval = await until(approvalMs, async () => {
    const { file } = await json("Approval", api(`addon/${FIREFOX_ID}/versions/${version.id}/`));
    return file?.status === "public" && file.url;
  });
  if (!approval.found) throw new Error(`Mozilla has not approved it yet. Once it has, the signed add-on is at ${version.edit_url}${because(approval.last)}`);
  const signed = await until(downloadMs, () => download(approval.found));
  if (!signed.found) throw new Error(`The signed add-on is at ${version.edit_url}, but could not be fetched${because(signed.last)}`);
  return signed.found;
}

// A test hook, for this machine only: the keys would go there.
function testAddress(address) {
  if (!address) return MOZILLA;
  const url = URL.canParse(address) ? new URL(address) : null;
  if (url?.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) {
    throw new Error("AUTODOM_AMO_URL is for tests and takes an http address of this machine only; nothing was sent");
  }
  return url.origin;
}

async function main(argv, env) {
  const arg = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
  const [zip, notes, out] = ["--zip", "--notes", "--out"].map(arg);
  if (!zip || !notes || !out) throw new Error("needs --zip, --notes and --out");
  const missing = ["AMO_JWT_ISSUER", "AMO_JWT_SECRET"].filter((name) => !env[name]);
  if (missing.length) throw new Error(`nothing was sent; missing: ${missing.map((n) => `secret ${n}`).join(", ")}. See docs/RELEASE-SIGNING.md for how to get them.`);
  const signed = await signAddon({
    zip: readFileSync(zip),
    name: basename(zip),
    notes: readFileSync(notes, "utf8"),
    keys: { issuer: env.AMO_JWT_ISSUER, secret: env.AMO_JWT_SECRET },
    // AUTODOM_* here are test hooks.
    base: testAddress(env.AUTODOM_AMO_URL),
    ...(env.AUTODOM_AMO_POLL_MS && { pollMs: Number(env.AUTODOM_AMO_POLL_MS) }),
    ...(env.AUTODOM_AMO_LIMIT_MS && { validationMs: Number(env.AUTODOM_AMO_LIMIT_MS), approvalMs: Number(env.AUTODOM_AMO_LIMIT_MS), downloadMs: Number(env.AUTODOM_AMO_LIMIT_MS) }),
  });
  writeFileSync(out, signed);
  console.log(`${out}: signed by Mozilla, unlisted`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2), process.env).catch((err) => {
    console.error(`✘ ${err.message}`);
    process.exit(1);
  });
}
