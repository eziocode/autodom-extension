// The Firefox programs of a computer and what works in each (server/setup/firefox.js), and the add-on with
// Mozilla's signature (server/setup/mozilla.js). Nothing here uses the network or a real Firefox.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import "./helpers/no-network.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findFirefoxes, firefoxAt, MODES, modesFor, readEdition, whyNot } from "../server/setup/firefox.js";
import { checkSigned, fetchSigned, findSigned, FIREFOX_UPDATES_URL } from "../server/setup/mozilla.js";
import { zip } from "./helpers/zip.mjs";

const ID = "aswin2kumarforme@gmail.com";
const ini = (remoting, source, version = "162.0.2", name = "Firefox") => `; a comment\n[App]\nVendor=Mozilla\nName=${name}\nRemotingName=${remoting}\nVersion=${version}\nSourceRepository=${source}\n\n[Gecko]\nMinVersion=1.0\nVersion=9\n`;
const HG = "https://hg.mozilla.org/";

test("the edition needs both the name and the repository to fit; anything else is unknown", () => {
  for (const [remoting, source, edition] of [
    ["firefox", "releases/mozilla-release", "release"],
    ["firefox-beta", "releases/mozilla-beta", "beta"],
    ["firefox-esr", "releases/mozilla-esr153", "esr"],
    ["firefox-dev", "releases/mozilla-beta", "devedition"],
    ["firefox-nightly", "mozilla-central", "nightly"],
    ["firefox-esr", "releases/mozilla-release", "unknown"],
    ["firefox", "releases/mozilla-esr153", "unknown"],
    ["firefox-nightly", "try", "unknown"],
    ["firefox-default", "mozilla-central", "unknown"],
  ]) assert.deepEqual(readEdition(ini(remoting, HG + source)), { edition, version: "162.0.2" }, `${remoting} ${source}`);
  assert.equal(readEdition(ini("firefox-esr", "https://example.org/releases/mozilla-esr153")).edition, "unknown");
  assert.equal(readEdition(ini("thunderbird", "", "1", "Thunderbird")), null);
  assert.equal(readEdition(""), null);
  assert.equal(readEdition(ini("firefox", `${HG}releases/mozilla-release`).replaceAll("\n", "\r\n")).edition, "release");
});

test("the table: what each edition is offered, first the recommended one", () => {
  const unsigned = ["esr", "devedition", "nightly"];
  for (const edition of ["release", "beta", "unknown", ...unsigned]) {
    const keeps = unsigned.includes(edition) ? ["dev-persistent"] : [];
    assert.deepEqual(modesFor({ edition, signed: true, clone: true }), ["signed", ...keeps, "dev"], edition);
    assert.deepEqual(modesFor({ edition, signed: false, clone: true }), [...keeps, "dev"], edition);
    assert.deepEqual(modesFor({ edition, signed: true, clone: false }), ["signed"], edition);
    assert.deepEqual(modesFor({ edition, signed: false, clone: false }), [], edition);
    assert.deepEqual(modesFor({ edition, old: true, signed: true, clone: true }), [], edition);
  }
  assert.deepEqual(modesFor({ edition: "esr", signed: false, clone: true, closed: "snap" }), ["dev"]);
  // whyNot has an answer exactly where the mode is not offered.
  for (const edition of ["release", "esr", "unknown"]) for (const signed of [true, false]) for (const clone of [true, false]) for (const old of [true, false]) for (const mode of MODES) {
    const o = { edition, version: "1", signed, clone, old };
    assert.equal(whyNot(mode, o) === null, modesFor(o).includes(mode), JSON.stringify({ mode, ...o }));
  }
});

// A computer made of files: path → text. Links: path → where it leads.
function computer(platform, files, { env = {}, links = {}, home = "/home/u" } = {}) {
  const gone = () => {
    throw new Error("not there");
  };
  const exists = (p) => p in files || p in links || Object.keys(files).some((f) => f.startsWith(`${p}/`));
  return {
    platform, env, home, exists, has: () => false,
    files: {
      read: (p) => files[p] ?? gone(),
      real: (p) => links[p] ?? (exists(p) ? p : gone()),
      list: (dir) => {
        const names = new Set(Object.keys(files).filter((f) => f.startsWith(`${dir}/`)).map((f) => f.slice(dir.length + 1).split("/")[0]));
        return names.size ? [...names] : gone();
      },
    },
  };
}
const RELEASE = ini("firefox", `${HG}releases/mozilla-release`);
const ESR = ini("firefox-esr", `${HG}releases/mozilla-esr153`, "153.9.0");
const NIGHTLY = ini("firefox-nightly", `${HG}mozilla-central`, "164.0a1");
const brief = (list) => list.map(({ path, edition, version, old, closed }) => [path, edition, version, old, closed]);

test("macOS: both folders for programs, copies, folders of one's own; other programs of that name are not Firefox", () => {
  const app = (path, text) => ({ [`${path}/Contents/MacOS/firefox`]: "", [`${path}/Contents/Resources/application.ini`]: text });
  const ctx = computer("darwin", {
    ...app("/Applications/Firefox.app", RELEASE),
    ...app("/Applications/Firefox 2.app", ini("firefox", `${HG}releases/mozilla-release`, "140.0")),
    ...app("/Applications/Browsers/Firefox ESR.app", ESR),
    ...app("/Users/u/Applications/Firefox Nightly.app", NIGHTLY),
    "/Applications/Firefox Bookmarks.app/Contents/Info.plist": "",
  }, { home: "/Users/u" });
  assert.deepEqual(brief(findFirefoxes(ctx)).map(([p, ...r]) => [p.replace("/Contents/MacOS/firefox", ""), ...r]), [
    ["/Applications/Firefox.app", "release", "162.0.2", false, undefined],
    ["/Applications/Browsers/Firefox ESR.app", "esr", "153.9.0", false, undefined],
    ["/Applications/Firefox 2.app", "release", "140.0", true, undefined],
    ["/Users/u/Applications/Firefox Nightly.app", "nightly", "164.0", false, undefined],
  ]);
  const own = { ...ctx, env: { FIREFOX_BIN: "/Applications/Browsers/Firefox ESR.app/Contents/MacOS/firefox" } };
  assert.equal(findFirefoxes(own)[0].edition, "esr");
  assert.equal(findFirefoxes(own).length, 4);
  assert.equal(firefoxAt(ctx, "/Applications/Firefox.app").edition, "release", "the app itself is a name for it too");
  assert.equal(firefoxAt(ctx, "/Applications/None.app"), null);
});

test("Linux: PATH and the usual folders, one program once; a snap and a flatpak are named as closed", () => {
  const ctx = computer("linux", {
    "/usr/lib/firefox-esr/firefox-esr": "", "/usr/lib/firefox-esr/firefox": "", "/usr/lib/firefox-esr/application.ini": ESR,
    "/opt/firefox/firefox": "", "/opt/firefox/application.ini": NIGHTLY,
    "/snap/firefox/current/usr/lib/firefox/application.ini": RELEASE,
    "/home/u/.local/share/flatpak/exports/bin/org.mozilla.firefox": "",
    "/usr/bin/firefox": "#!/bin/sh\nexec /snap/bin/firefox",
  }, { env: { PATH: "/usr/bin:/snap/bin:relative" }, links: { "/usr/bin/firefox-esr": "/usr/lib/firefox-esr/firefox-esr", "/snap/bin/firefox": "/usr/bin/snap" } });
  assert.deepEqual(brief(findFirefoxes(ctx)), [
    ["/usr/bin/firefox-esr", "esr", "153.9.0", false, undefined],
    ["/opt/firefox/firefox", "nightly", "164.0", false, undefined],
    ["/snap/bin/firefox", "release", "162.0.2", false, "snap"],
    ["/home/u/.local/share/flatpak/exports/bin/org.mozilla.firefox", "unknown", null, false, "flatpak"],
  ]);
});

test("Windows: the usual folders, without the registry", () => {
  const dir = "C:\\Program Files\\Firefox Nightly";
  const ctx = computer("win32", { [`${dir}\\firefox.exe`]: "", [`${dir}\\application.ini`]: NIGHTLY }, { env: { PROGRAMFILES: "C:\\Program Files" } });
  assert.deepEqual(brief(findFirefoxes(ctx)), [[`${dir}\\firefox.exe`, "nightly", "164.0", false, undefined]]);
});

// ─── The signed add-on ───────────────────────────────────────

const LINK = "https://github.com/eziocode/autodom-extension/releases/download/v10.2.0/autodom-firefox-10.2.0.xpi";
const channel = (update, id = ID) => ({ addons: { [id]: { updates: [update] } } });
const HASH = "a".repeat(64);
const good = { version: "10.2.0", update_link: LINK, update_hash: `sha256:${HASH}` };
const answers = (body, status = 200) => async (url) => {
  assert.equal(url, FIREFOX_UPDATES_URL);
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
};

test("whether there is a signed add-on: only a right entry of ours counts", async () => {
  assert.deepEqual(await findSigned({ fetch: answers(channel(good)) }), { state: "there", version: "10.2.0", url: LINK, sha256: HASH });
  assert.deepEqual(await findSigned({ fetch: answers("", 404) }), { state: "none" });
  assert.deepEqual(await findSigned({ fetch: answers(channel(good, "autodom@eziocode.github.io")) }), { state: "none" }, "the ID up to 10.0.0");
  assert.deepEqual(await findSigned({ fetch: answers(channel({ ...good, version: "10.0.0", update_link: LINK.replaceAll("10.2.0", "10.0.0") })) }), { state: "none", version: "10.0.0" });
  for (const fetch of [
    answers("", 503), answers("<html>sign in</html>"), answers("{}"), answers(channel({ ...good, update_hash: "sha256:no" })),
    ...[
      "https://example.org/a.xpi", LINK.replace("github.com", "github.com@example.org"), LINK.replace("https:", "http:"), `${LINK}?x`, "no address",
      LINK.replace("v10.2.0/", "../../../../other/x/"), LINK.replace("v10.2.0/", "%2e%2e/%2e%2e/"), LINK.replaceAll("10.2.0", "10.1.0"),
    ].map((update_link) => answers(channel({ ...good, update_link }))), answers(channel({ ...good, version: "10.2.0b" })),
    async () => { throw new Error("no connection"); },
    // A server that never answers. Its open connection keeps the program running until the time is up; here a
    // timer does, since the signal's own does not (seen with Node 22).
    (_url, { signal }) => new Promise((_r, reject) => {
      const open = setTimeout(() => {}, 5000);
      signal.addEventListener("abort", () => (clearTimeout(open), reject(signal.reason)));
    }),
  ]) assert.deepEqual(await findSigned({ fetch, timeoutMs: 50 }), { state: "unknown" });
});

const manifest = (more = {}, id = ID) => JSON.stringify({ version: "10.2.0", browser_specific_settings: { gecko: { id } }, ...more });
// The outside of a signature, as setup looks at it: Firefox is the one that verifies.
const der = (body) => Buffer.concat([Buffer.from([0x30, 0x82, body.length >> 8, body.length & 255]), body]);
const SIGNED_DATA = Buffer.concat([Buffer.from("06092a864886f70d010702", "hex"), Buffer.alloc(300)]);
const SIGNATURE = { "META-INF/mozilla.rsa": der(SIGNED_DATA), "META-INF/mozilla.sf": "sf", "META-INF/manifest.mf": "mf" };

test("a download is used only when checksum, signature, ID and version fit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "signed-"));
  const get = (bytes, sha256 = createHash("sha256").update(bytes).digest("hex")) =>
    fetchSigned({ version: "10.2.0", url: LINK, sha256 }, mkdtempSync(join(dir, "x-")), { fetch: async () => new Response(bytes) });
  const right = zip({ "manifest.json": manifest(), ...SIGNATURE });
  assert.deepEqual(readFileSync(await get(right)), right);
  await assert.rejects(get(right, HASH), /SHA-256/);
  await assert.rejects(get(zip({ "manifest.json": manifest() })), /no signature/);
  for (const bad of [
    { "META-INF/mozilla.rsa": "" }, { "META-INF/mozilla.rsa": "signature" }, { "META-INF/mozilla.rsa": der(Buffer.alloc(300)) },
    { "META-INF/mozilla.rsa": Buffer.concat([der(SIGNED_DATA), Buffer.from("x")]) }, { "META-INF/mozilla.rsa": der(SIGNED_DATA).subarray(0, 200) },
    { "META-INF/mozilla.sf": "" }, { "META-INF/manifest.mf": "" },
  ]) await assert.rejects(get(zip({ "manifest.json": manifest(), ...SIGNATURE, ...bad })), /no signature/, JSON.stringify(Object.keys(bad)));
  await assert.rejects(get(zip({ "manifest.json": manifest({}, "other@x.test"), ...SIGNATURE })), /another add-on/);
  await assert.rejects(get(zip({ "manifest.json": manifest({ version: "10.1.0" }), ...SIGNATURE })), /not version 10\.2\.0/);
  await assert.rejects(get(zip({ "manifest.json": "SECRET", ...SIGNATURE })), (err) => /cannot be read/.test(err.message) && !/SECRET/.test(err.message));
  await assert.rejects(get(Buffer.from("no zip")), /ZIP/);
  assert.ok(readdirSync(dir).length);
});

test("the stand-in of the signing tests is never taken for a signed file", async () => {
  const { fakeSigner } = await import("./helpers/fake-signer.mjs");
  const dir = mkdtempSync(join(tmpdir(), "fake-"));
  writeFileSync(join(dir, "manifest.json"), manifest());
  const { xpi } = await fakeSigner({ state: "signed" }).sign({ sourceDir: dir, version: "10.2.0", artifactsDir: dir });
  assert.throws(() => checkSigned(xpi, "10.2.0"), /no signature/);
});
