// scripts/sign-firefox.mjs against a stand-in for addons.mozilla.org on this machine. Nothing here
// contacts Mozilla: the address is given, and the script sends its keys to that address only.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FIREFOX_ID } from "../scripts/firefox-manifest.mjs";
import { downloadFrom } from "../scripts/sign-firefox.mjs";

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
const usual = (base) =>
  (calls[base] ??= {
    [`POST ${API}/upload/`]: [[201, { uuid: "u1" }]],
    [`GET ${API}/upload/u1/`]: [[200, { processed: false }], [200, { processed: true, valid: true, uuid: "u1" }]],
    [`PUT ${API}/addon/${FIREFOX_ID}/`]: [[200, { version: { id: 7, edit_url: "https://amo.test/edit" } }]],
    [`GET ${API}/addon/${FIREFOX_ID}/versions/7/`]: [[200, { file: { status: "unreviewed" } }], [200, { file: { status: "public", url: `${base}/files/a.xpi` } }]],
    "GET /files/a.xpi": [[200, "the signed add-on"]],
  });

function run(base, { env = KEYS } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sign-firefox-"));
  const [zip, notes, out] = ["autodom-firefox-9.0.0.zip", "notes.md", "a.xpi"].map((f) => join(dir, f));
  writeFileSync(zip, "the add-on");
  writeFileSync(notes, "for the reviewers");
  return new Promise((resolve) =>
    execFile(process.execPath, [SCRIPT, "--zip", zip, "--notes", notes, "--out", out], { env: { PATH: process.env.PATH, AUTODOM_AMO_URL: base, AUTODOM_AMO_POLL_MS: "5", ...env } }, (err, stdout, stderr) =>
      resolve({ code: err?.code ?? 0, text: stdout + stderr, signed: existsSync(out) ? readFileSync(out, "utf8") : null }),
    ),
  );
}

test("uploads unlisted, waits, submits with the notes, waits, and downloads", async (t) => {
  const { seen, base } = await mozilla(t);
  const r = await run(base);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.signed, "the signed add-on");
  assert.deepEqual(seen.map((s) => s.line), [
    `POST ${API}/upload/`, `GET ${API}/upload/u1/`, `GET ${API}/upload/u1/`, `PUT ${API}/addon/${FIREFOX_ID}/`,
    `GET ${API}/addon/${FIREFOX_ID}/versions/7/`, `GET ${API}/addon/${FIREFOX_ID}/versions/7/`, "GET /files/a.xpi",
  ]);
  assert.match(seen[0].type, /^multipart\/form-data/);
  assert.match(seen[0].body, /name="channel"\r\n\r\nunlisted\r\n/);
  assert.match(seen[0].body, /name="upload"; filename="autodom-firefox-9\.0\.0\.zip"[\s\S]*the add-on/);
  assert.deepEqual(JSON.parse(seen[3].body), { version: { upload: "u1", approval_notes: "for the reviewers" } });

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
    [{ [`PUT ${API}/addon/${FIREFOX_ID}/`]: [[409, { version: "exists" }]] }, /Submission: HTTP 409 .*exists/, `PUT ${API}/addon/${FIREFOX_ID}/`],
  ]) {
    const { seen, base } = await mozilla(t, answers);
    const r = await run(base);
    assert.equal(r.code, 1);
    assert.match(r.text, text);
    assert.equal(r.signed, null);
    assert.equal(seen.at(-1).line, last);
    assert.ok(!r.text.includes(KEYS.AMO_JWT_SECRET));
  }
});

const VERSION = `GET ${API}/addon/${FIREFOX_ID}/versions/7/`;

test("the keys go to no other address, whatever the answer names", async (t) => {
  const other = await mozilla(t);
  const { base } = await mozilla(t, { [VERSION]: [[200, { file: { status: "public", url: `${other.base}/files/a.xpi` } }]] });
  const r = await run(base);
  assert.equal(r.code, 1);
  assert.match(r.text, /Download: http:\/\/127\.0\.0\.1:\d+ is no address of Mozilla's/);
  assert.deepEqual(other.seen, []);
});

test("an answer of the API that leads elsewhere is an error, and is not followed", async (t) => {
  const other = await mozilla(t);
  for (const line of [`POST ${API}/upload/`, `GET ${API}/upload/u1/`, `PUT ${API}/addon/${FIREFOX_ID}/`]) {
    const { base } = await mozilla(t, { [line]: [[307, "", { Location: `${other.base}${API}/x/` }]] });
    const r = await run(base);
    assert.equal(r.code, 1, line);
    assert.match(r.text, /redirect/i, line);
  }
  assert.deepEqual(other.seen, []);
});

test("the download may lead on, to an address of Mozilla's and without the keys there", async (t) => {
  const amo = "https://addons.mozilla.org";
  const at = (url, base = amo) => downloadFrom(url, base);
  assert.deepEqual(at(`${amo}/files/a.xpi`), { url: `${amo}/files/a.xpi`, withKeys: true });
  for (const url of ["https://addons.cdn.mozilla.net/a.xpi", "https://mozilla.org/a.xpi"]) assert.deepEqual(at(url), { url, withKeys: false });
  for (const url of ["http://addons.mozilla.org/a.xpi", "https://mozilla.org.evil.test/a", "https://evilmozilla.org/a", "https://evil.test/?addons.mozilla.org", "file:///etc/hosts"]) {
    assert.throws(() => at(url), /no address of Mozilla's/, url);
  }
  // Followed on the same address, a few times and not for ever.
  const hop = (to) => [[302, "", { Location: to }]];
  const { base, seen } = await mozilla(t, { "GET /files/a.xpi": hop("/files/b.xpi"), "GET /files/b.xpi": [[200, "moved"]] });
  assert.equal((await run(base)).signed, "moved");
  assert.match(seen.at(-1).auth, /^JWT /);
  const loop = await mozilla(t, { "GET /files/a.xpi": hop("/files/a.xpi") });
  const r = await run(loop.base);
  assert.match(r.text, /Download: too many redirects/);
  const away = await mozilla(t);
  const leads = await mozilla(t, { "GET /files/a.xpi": hop(`${away.base}/files/a.xpi`) });
  assert.equal((await run(leads.base)).code, 1);
  assert.deepEqual(away.seen, []);
});

test("a question that fails for a moment is asked again; nothing is sent twice", async (t) => {
  const { base, seen } = await mozilla(t, {
    [`GET ${API}/upload/u1/`]: [["drop"], [503, "busy"], [200, { processed: true, valid: true }]],
    [VERSION]: [[429, "slow down"], ["drop"], [200, { file: { status: "public", url: "/files/a.xpi" } }]],
    "GET /files/a.xpi": [[502, "bad gateway"], [200, "the signed add-on"]],
  });
  const r = await run(base);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.signed, "the signed add-on");
  for (const method of ["POST", "PUT"]) assert.equal(seen.filter((s) => s.line.startsWith(method)).length, 1, method);
  // The sending itself is never repeated: nobody knows whether it arrived.
  for (const line of [`POST ${API}/upload/`, `PUT ${API}/addon/${FIREFOX_ID}/`]) {
    for (const failure of [["drop"], [503, "busy"]]) {
      const one = await mozilla(t, { [line]: [failure] });
      assert.equal((await run(one.base)).code, 1);
      assert.equal(one.seen.filter((s) => s.line === line).length, 1, `${line} ${failure[0]}`);
    }
  }
});

test("a question that keeps failing ends with the time limit and says why; a refusal ends at once", async (t) => {
  const busy = await mozilla(t, { [VERSION]: [[503, "busy"]] });
  const r = await run(busy.base, { env: { ...KEYS, AUTODOM_AMO_LIMIT_MS: "150" } });
  assert.equal(r.code, 1);
  assert.match(r.text, /not approved it yet.*amo\.test\/edit.*HTTP 503/s);
  const refused = await mozilla(t, { [VERSION]: [[403, "no"]] });
  assert.match((await run(refused.base)).text, /Approval: HTTP 403/);
  assert.equal(refused.seen.filter((s) => s.line === VERSION).length, 1);
});

test("the address in AUTODOM_AMO_URL has to be on this machine", async () => {
  for (const url of ["https://evil.test", "http://127.0.0.1.evil.test", "https://addons.mozilla.org.evil.test", "nonsense"]) {
    const r = await run(url);
    assert.equal(r.code, 1);
    assert.match(r.text, /AUTODOM_AMO_URL/, url);
  }
});
