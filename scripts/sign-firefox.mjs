#!/usr/bin/env node
// Submits a released version of the Firefox add-on to its page at addons.mozilla.org, with nothing
// but Node: this runs where Mozilla's keys are, and other people's code should not
// (scripts/pack-crx.mjs, the same for Chromium).
//
//   AMO_JWT_ISSUER=… AMO_JWT_SECRET=… node scripts/sign-firefox.mjs --zip dist/autodom-firefox-1.2.3.zip \
//     --version 1.2.3 --notes docs/FIREFOX-REVIEW-NOTES.md --listing docs/FIREFOX-LISTING.md
//
// Upload, wait for the validation, make a version of it. It does not wait until Mozilla publishes the
// version: that can take days if somebody reviews it by hand. The requests are described at
// https://mozilla.github.io/addons-server/topics/api/addons.html. The page has its name, summary and
// categories already, and a new version takes over the licence of the one before.
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { FIREFOX_ID } from "./firefox-manifest.mjs";

const VALIDATION_MS = 5 * 60_000;
const MOZILLA = "https://addons.mozilla.org";

// A new one for each request: it holds for five minutes.
function token({ issuer, secret }) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const iat = Math.floor(Date.now() / 1000);
  const text = `${part({ alg: "HS256", typ: "JWT" })}.${part({ iss: issuer, jti: randomUUID(), iat, exp: iat + 300 })}`;
  return `${text}.${createHmac("sha256", secret).update(text).digest("base64url")}`;
}

/** The text under "## Release notes <version>" in docs/FIREFOX-LISTING.md, or null. */
export function releaseNotes(listing, version) {
  const [, ...sections] = `\n${listing.replaceAll("\r\n", "\n")}`.split("\n## ");
  const own = sections.find((text) => text.split("\n", 1)[0].trim() === `Release notes ${version}`);
  return own?.slice(own.indexOf("\n")).trim() || null;
}

/** Resolves to the version Mozilla made: { id, edit_url, … }. */
export async function submitAddon({ zip, name, notes, changes, keys, base = MOZILLA, pollMs = 5000, validationMs = VALIDATION_MS, log = console.log }) {
  const api = (path) => new URL(`/api/v5/addons/${path}`, base).href;

  // No redirect is followed: each would take the keys, or what is sent, somewhere else.
  async function json(what, url, { method = "GET", body } = {}) {
    const headers = {
      "User-Agent": "autodom-release",
      Authorization: `JWT ${token(keys)}`,
      ...(typeof body === "string" && { "Content-Type": "application/json" }),
    };
    const res = await fetch(url, { method, body, headers, redirect: "manual", signal: AbortSignal.timeout(120_000) }).catch((err) => {
      throw Object.assign(new Error(`${what}: ${err.cause?.message || err.message}`), { passing: true });
    });
    if (res.status >= 300 && res.status < 400) throw new Error(`${what}: an unexpected redirect (HTTP ${res.status})`);
    if (res.ok) return res.json();
    const error = new Error(`${what}: HTTP ${res.status} ${(await res.text().catch(() => "")).slice(0, 2000)}`);
    throw Object.assign(error, { passing: res.status >= 500 || res.status === 429 });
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

  const form = new FormData();
  form.set("channel", "listed");
  form.set("upload", new File([zip], name));
  const { uuid } = await json("Upload", api("upload/"), { method: "POST", body: form });
  log("Uploaded. Waiting for the validation…");
  const validation = await until(validationMs, async () => {
    const upload = await json("Validation", api(`upload/${uuid}/`));
    return upload.processed && upload;
  });
  if (!validation.found) throw new Error(`Mozilla did not finish the validation in time${validation.last ? ` (${validation.last.message})` : ""}. No version was made, so this can be run again.`);
  if (!validation.found.valid) throw new Error(`Mozilla found errors:\n${JSON.stringify(validation.found.validation, null, 2).slice(0, 20_000)}`);

  // Only ever a new version of the add-on that is there: this request cannot make another add-on.
  return json("Submission", api(`addon/${FIREFOX_ID}/versions/`), {
    method: "POST",
    // Firefox on computers only, with the versions of the manifest: 2.1.0 was for Android too.
    body: JSON.stringify({ upload: uuid, compatibility: ["firefox"], approval_notes: notes, release_notes: { "en-US": changes } }),
  });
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
  const [zip, version, notes, listing] = ["--zip", "--version", "--notes", "--listing"].map(arg);
  if (!zip || !version || !notes || !listing) throw new Error("needs --zip, --version, --notes and --listing");
  const missing = ["AMO_JWT_ISSUER", "AMO_JWT_SECRET"].filter((name) => !env[name]);
  if (missing.length) throw new Error(`nothing was sent; missing: ${missing.map((n) => `secret ${n}`).join(", ")}. See docs/RELEASE-SIGNING.md for how to get them.`);
  const changes = releaseNotes(readFileSync(listing, "utf8"), version);
  if (!changes) throw new Error(`nothing was sent; ${listing} has no text under "## Release notes ${version}"`);
  const made = await submitAddon({
    zip: readFileSync(zip),
    name: basename(zip),
    notes: readFileSync(notes, "utf8"),
    changes,
    keys: { issuer: env.AMO_JWT_ISSUER, secret: env.AMO_JWT_SECRET },
    // AUTODOM_* here are test hooks.
    base: testAddress(env.AUTODOM_AMO_URL),
    ...(env.AUTODOM_AMO_POLL_MS && { pollMs: Number(env.AUTODOM_AMO_POLL_MS) }),
    ...(env.AUTODOM_AMO_LIMIT_MS && { validationMs: Number(env.AUTODOM_AMO_LIMIT_MS) }),
  });
  console.log(`Version ${version} is submitted. Mozilla checks it, signs it and puts it on the page. It may review it by hand, before or after that.`);
  console.log(`Follow it here: ${made.edit_url || `${MOZILLA}/developers/addon/autodom/versions`}`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2), process.env).catch((err) => {
    console.error(`✘ ${err.message}`);
    process.exit(1);
  });
}
