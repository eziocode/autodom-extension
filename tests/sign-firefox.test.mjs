// scripts/sign-firefox.mjs against a stand-in for addons.mozilla.org on this machine. Nothing here
// contacts Mozilla: the address is given, and the script sends its keys to that address only.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FIREFOX_ID } from "../scripts/firefox-manifest.mjs";
import { releaseNotes } from "../scripts/sign-firefox.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/sign-firefox.mjs", import.meta.url));
const KEYS = { AMO_JWT_ISSUER: "user:1:2", AMO_JWT_SECRET: "the-api-secret" };

// answers: "METHOD path" → a list of [status, body], the last one again and again.
async function mozilla(t, answers = {}) {
  const seen = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    seen.push({ line: `${req.method} ${req.url}`, auth: req.headers.authorization, type: req.headers["content-type"], body: Buffer.concat(chunks).toString("latin1") });
    const list = { ...usual(`http://127.0.0.1:${server.address().port}`), ...answers }[`${req.method} ${req.url}`] ?? [[404, "none"]];
    const [status, body, headers] = list.length > 1 ? list.shift() : list[0];
    if (status === "drop") return req.socket.destroy();
    res.writeHead(status, headers).end(typeof body === "string" ? body : JSON.stringify(body));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  return { seen, base: `http://127.0.0.1:${server.address().port}` };
}
const API = "/api/v5/addons";
const calls = {};
const SUBMIT = `POST ${API}/addon/${FIREFOX_ID}/versions/`;
const usual = (base) =>
  (calls[base] ??= {
    [`POST ${API}/upload/`]: [[201, { uuid: "u1" }]],
    [`GET ${API}/upload/u1/`]: [[200, { processed: false }], [200, { processed: true, valid: true, uuid: "u1" }]],
    [SUBMIT]: [[201, { id: 7, edit_url: "https://amo.test/edit" }]],
  });

const LISTING = "# Texts\n\n## Release notes 9.0.0\n\n- New: this.\n- And that.\n\n## Release notes 8.0.0\n\nOld.\n";

function run(base, { env = KEYS, listing = LISTING } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sign-firefox-"));
  const [zip, notes, page] = ["autodom-firefox-9.0.0.zip", "notes.md", "listing.md"].map((f) => join(dir, f));
  writeFileSync(zip, "the add-on");
  writeFileSync(notes, "for the reviewers");
  writeFileSync(page, listing);
  return new Promise((resolve) =>
    execFile(process.execPath, [SCRIPT, "--zip", zip, "--version", "9.0.0", "--notes", notes, "--listing", page], { env: { PATH: process.env.PATH, AUTODOM_AMO_URL: base, AUTODOM_AMO_POLL_MS: "5", ...env } }, (err, stdout, stderr) =>
      resolve({ code: err?.code ?? 0, text: stdout + stderr }),
    ),
  );
}

test("uploads for the listing, waits for the validation, makes a version, says where to follow it, and ends", async (t) => {
  const { seen, base } = await mozilla(t);
  const r = await run(base);
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /Version 9\.0\.0 is submitted[\s\S]*https:\/\/amo\.test\/edit/);
  assert.deepEqual(seen.map((s) => s.line), [`POST ${API}/upload/`, `GET ${API}/upload/u1/`, `GET ${API}/upload/u1/`, SUBMIT], "nothing is asked after it");
  assert.match(seen[0].type, /^multipart\/form-data/);
  assert.match(seen[0].body, /name="channel"\r\n\r\nlisted\r\n/);
  assert.match(seen[0].body, /name="upload"; filename="autodom-firefox-9\.0\.0\.zip"[\s\S]*the add-on/);
  assert.deepEqual(JSON.parse(seen[3].body), { upload: "u1", compatibility: ["firefox"], approval_notes: "for the reviewers", release_notes: { "en-US": "- New: this.\n- And that." } });

  // Each request has a token of its own, signed with the secret, which is sent and shown nowhere.
  const tokens = seen.map((s) => /^JWT (\S+)$/.exec(s.auth)[1]);
  assert.equal(new Set(tokens).size, tokens.length);
  for (const token of tokens) {
    const [head, body, sig] = token.split(".");
    assert.equal(sig, createHmac("sha256", KEYS.AMO_JWT_SECRET).update(`${head}.${body}`).digest("base64url"));
    const { iss, iat, exp } = JSON.parse(Buffer.from(body, "base64url"));
    assert.equal(iss, KEYS.AMO_JWT_ISSUER);
    assert.equal(exp - iat, 300);
  }
  assert.ok(!(r.text + JSON.stringify(seen)).includes(KEYS.AMO_JWT_SECRET));
});

test("without release notes for the version nothing is sent", async (t) => {
  const { seen, base } = await mozilla(t);
  for (const listing of ["", LISTING.replace("9.0.0", "9.0.1"), LISTING.replace(/- New[\s\S]*that\.\n/, "")]) {
    const r = await run(base, { listing });
    assert.equal(r.code, 1);
    assert.match(r.text, /nothing was sent; .*"## Release notes 9\.0\.0"/);
  }
  assert.deepEqual(seen, []);
  assert.equal(releaseNotes(LISTING.replaceAll("\n", "\r\n"), "8.0.0"), "Old.");
});

test("with a key missing nothing is sent", async (t) => {
  const { seen, base } = await mozilla(t);
  for (const name of Object.keys(KEYS)) {
    const r = await run(base, { env: { ...KEYS, [name]: "" } });
    assert.equal(r.code, 1);
    assert.match(r.text, new RegExp(`nothing was sent; missing: secret ${name}`));
  }
  assert.deepEqual(seen, []);
});

test("errors: a refused upload, a failed validation, a refused version", async (t) => {
  for (const [answers, text, last] of [
    [{ [`POST ${API}/upload/`]: [[401, { detail: "bad signature" }]] }, /Upload: HTTP 401 .*bad signature/, `POST ${API}/upload/`],
    [{ [`GET ${API}/upload/u1/`]: [[200, { processed: true, valid: false, validation: { messages: ["no eval"] } }]] }, /found errors:[\s\S]*no eval/, `GET ${API}/upload/u1/`],
    [{ [SUBMIT]: [[409, { version: "exists" }]] }, /Submission: HTTP 409 .*exists/, SUBMIT],
    // Not this account's add-on, or none: no other one is made.
    [{ [SUBMIT]: [[404, { detail: "Not found." }]] }, /Submission: HTTP 404/, SUBMIT],
  ]) {
    const { seen, base } = await mozilla(t, answers);
    const r = await run(base);
    assert.equal(r.code, 1);
    assert.match(r.text, text);
    assert.equal(seen.at(-1).line, last);
    assert.ok(!r.text.includes(KEYS.AMO_JWT_SECRET));
  }
});

test("an answer of the API that leads elsewhere is an error, and is not followed", async (t) => {
  const other = await mozilla(t);
  for (const line of [`POST ${API}/upload/`, `GET ${API}/upload/u1/`, SUBMIT]) {
    const { base } = await mozilla(t, { [line]: [[307, "", { Location: `${other.base}${API}/x/` }]] });
    const r = await run(base);
    assert.equal(r.code, 1, line);
    assert.match(r.text, /redirect/i, line);
  }
  assert.deepEqual(other.seen, []);
});

test("a question that fails for a moment is asked again; nothing is sent twice", async (t) => {
  const { base, seen } = await mozilla(t, {
    [`GET ${API}/upload/u1/`]: [["drop"], [503, "busy"], [429, "slow down"], [200, { processed: true, valid: true }]],
  });
  const r = await run(base);
  assert.equal(r.code, 0, r.text);
  assert.equal(seen.filter((s) => s.line.startsWith("POST")).length, 2);
  // The sending itself is never repeated: nobody knows whether it arrived.
  for (const line of [`POST ${API}/upload/`, SUBMIT]) {
    for (const failure of [["drop"], [503, "busy"]]) {
      const one = await mozilla(t, { [line]: [failure] });
      assert.equal((await run(one.base)).code, 1);
      assert.equal(one.seen.filter((s) => s.line === line).length, 1, `${line} ${failure[0]}`);
    }
  }
});

test("a question that keeps failing ends with the time limit and says why; a refusal ends at once", async (t) => {
  const ASK = `GET ${API}/upload/u1/`;
  const busy = await mozilla(t, { [ASK]: [[503, "busy"]] });
  const r = await run(busy.base, { env: { ...KEYS, AUTODOM_AMO_LIMIT_MS: "150" } });
  assert.equal(r.code, 1);
  assert.match(r.text, /did not finish the validation in time.*HTTP 503.*can be run again/s);
  assert.ok(!busy.seen.some((s) => s.line === SUBMIT));
  const refused = await mozilla(t, { [ASK]: [[403, "no"]] });
  assert.match((await run(refused.base)).text, /Validation: HTTP 403/);
  assert.equal(refused.seen.filter((s) => s.line === ASK).length, 1);
});

test("the address in AUTODOM_AMO_URL has to be on this machine", async () => {
  for (const url of ["https://evil.test", "http://127.0.0.1.evil.test", "https://addons.mozilla.org.evil.test", "nonsense"]) {
    const r = await run(url);
    assert.equal(r.code, 1);
    assert.match(r.text, /AUTODOM_AMO_URL/, url);
  }
});
