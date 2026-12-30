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

// A new one for each request: it holds for five minutes.
function token({ issuer, secret }) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const iat = Math.floor(Date.now() / 1000);
  const text = `${part({ alg: "HS256", typ: "JWT" })}.${part({ iss: issuer, jti: randomUUID(), iat, exp: iat + 300 })}`;
  return `${text}.${createHmac("sha256", secret).update(text).digest("base64url")}`;
}

export async function signAddon({ zip, name, notes, keys, base, pollMs = 5000, validationMs = VALIDATION_MS, approvalMs = APPROVAL_MS, log = console.log }) {
  const api = new URL("/api/v5/addons/", base);
  async function request(what, url, { method = "GET", body } = {}) {
    // The answer names some addresses. The keys go to Mozilla only.
    if (new URL(url).origin !== api.origin) throw new Error(`${what}: ${new URL(url).origin} is not ${api.origin}`);
    const headers = { Authorization: `JWT ${token(keys)}`, "User-Agent": "autodom-release", ...(typeof body === "string" && { "Content-Type": "application/json" }) };
    const res = await fetch(url, { method, body, headers, signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`${what}: HTTP ${res.status} ${(await res.text()).slice(0, 2000)}`);
    return res;
  }
  const json = async (...args) => (await request(...args)).json();
  async function until(what, url, ms, ready) {
    for (const end = Date.now() + ms; ; await sleep(pollMs)) {
      const found = ready(await json(what, url));
      if (found) return found;
      if (Date.now() > end) return null;
    }
  }

  const form = new FormData();
  form.set("channel", "unlisted");
  form.set("upload", new File([zip], name));
  const { uuid } = await json("Upload", new URL("upload/", api), { method: "POST", body: form });
  log("Uploaded. Waiting for the validation…");
  const upload = await until("Validation", new URL(`upload/${uuid}/`, api), validationMs, (u) => u.processed && u);
  if (!upload) throw new Error("Mozilla did not finish the validation in time");
  if (!upload.valid) throw new Error(`Mozilla found errors:\n${JSON.stringify(upload.validation, null, 2).slice(0, 20_000)}`);

  const { version } = await json("Submission", new URL(`addon/${FIREFOX_ID}/`, api), {
    method: "PUT",
    body: JSON.stringify({ version: { upload: uuid, approval_notes: notes } }),
  });
  log("Submitted. Waiting for the approval…");
  const file = await until("Approval", new URL(`addon/${FIREFOX_ID}/versions/${version.id}/`, api), approvalMs, (v) => v.file?.status === "public" && v.file.url);
  if (!file) throw new Error(`Mozilla has not approved it yet. Once it has, the signed add-on is at ${version.edit_url}`);
  return Buffer.from(await (await request("Download", file)).arrayBuffer());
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
    base: env.AUTODOM_AMO_URL || "https://addons.mozilla.org",
    ...(env.AUTODOM_AMO_POLL_MS && { pollMs: Number(env.AUTODOM_AMO_POLL_MS) }),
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
