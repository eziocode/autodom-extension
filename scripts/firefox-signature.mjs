// Verifies the signature of a Firefox add-on, as Firefox does for the older of its two forms
// (security/manager/ssl/AppSignatureVerification.cpp, VerifyPK7Signature):
//
//   META-INF/mozilla.rsa   a PKCS#7 signature over mozilla.sf; its certificate goes back to Mozilla's root
//   META-INF/mozilla.sf    holds the digest of manifest.mf
//   META-INF/manifest.mf   holds the digest of every other file
//
// The signature itself is checked by the `openssl` command. The way to the root is checked here: LibreSSL,
// which macOS has, refuses the dates in that root, and openssl would also take roots of the system.
// The newer form (cose.sig) is not verified, but its files are covered by manifest.mf.
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_UPDATE_BYTES, parseZipEntries, readZipEntryData } from "../server/update-utils.js";

const ROOT_FILE = join(dirname(fileURLToPath(import.meta.url)), "certs", "mozilla-addons-root.pem");
const ROOT_SHA256 = "C8:A8:0E:9A:FA:EF:4E:21:9B:6F:B5:D7:A7:1D:0F:10:12:23:BA:C5:00:1A:C2:8F:9B:0D:43:DC:59:A1:06:DB";
const CODE_SIGNING = "1.3.6.1.5.5.7.3.3";

const META = "META-INF/";
const SIGNING = ["manifest.mf", "mozilla.sf", "mozilla.rsa"].map((n) => META + n);
const KNOWN = [...SIGNING, `${META}cose.manifest`, `${META}cose.sig`];

const sha256 = (data) => createHash("sha256").update(data).digest("base64");

export function mozillaRoot() {
  const root = new X509Certificate(readFileSync(ROOT_FILE));
  if (root.fingerprint256 !== ROOT_SHA256) throw new Error(`${ROOT_FILE} is not Mozilla's root certificate`);
  return root;
}

/** The files of an archive: Map of name → contents. Throws for a name that is there twice, or a link. */
export function filesOf(archive) {
  if (archive.length > MAX_UPDATE_BYTES) throw new Error("the archive is too large");
  const files = new Map();
  let total = 0;
  for (const entry of parseZipEntries(archive)) {
    if (entry.isDirectory) continue;
    if (!entry.name || entry.isSymlink || files.has(entry.name)) throw new Error(`the archive has an entry that must not be there: ${entry.name}`);
    total += entry.uncompressedSize;
    if (total > MAX_UPDATE_BYTES) throw new Error("the archive is too large");
    files.set(entry.name, readZipEntryData(archive, entry));
  }
  return files;
}

// Sections of "Key: value" with an empty line between them. A line that begins with a space goes on with
// the one before.
function sections(data) {
  const text = data.toString("utf8").replaceAll("\r\n", "\n").replaceAll("\n ", "");
  return text.split(/\n\n+/).filter((s) => s.trim()).map((section) => {
    const fields = new Map();
    for (const line of section.split("\n").filter(Boolean)) {
      const at = line.indexOf(": ");
      const key = line.slice(0, at);
      if (at < 1 || fields.has(key)) throw new Error("a list in META-INF cannot be read");
      fields.set(key, line.slice(at + 2));
    }
    return fields;
  });
}

// The certificate that signed, and the others that came along. Throws when the signature is not good.
function signerOf(signature, content, openssl) {
  const dir = mkdtempSync(join(tmpdir(), "autodom-pkcs7-"));
  const path = (name) => join(dir, name);
  const run = (...args) => {
    try {
      return execFileSync(openssl, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 24 });
    } catch (err) {
      if (err.code === "ENOENT") throw new Error("the signature cannot be verified: the command openssl is missing. Install OpenSSL");
      throw new Error("the signature is not good: META-INF/mozilla.rsa does not fit META-INF/mozilla.sf");
    }
  };
  try {
    writeFileSync(path("rsa"), signature);
    writeFileSync(path("sf"), content);
    // -noverify leaves out the certificates only, which are looked at below; the signature is checked.
    run("smime", "-verify", "-binary", "-noverify", "-inform", "DER", "-in", path("rsa"), "-content", path("sf"), "-signer", path("signer"), "-out", path("out"));
    const pems = (text) => (text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? []).map((pem) => new X509Certificate(pem));
    const signers = pems(readFileSync(path("signer"), "utf8"));
    if (signers.length !== 1) throw new Error(`the signature has ${signers.length} signers, not one`);
    return { signer: signers[0], others: pems(run("pkcs7", "-inform", "DER", "-in", path("rsa"), "-print_certs")) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function checkChain(signer, others, root, now) {
  const inTime = (c) => Date.parse(c.validFrom) <= now && now <= Date.parse(c.validTo);
  if (signer.ca || !signer.keyUsage?.includes(CODE_SIGNING)) throw new Error("the certificate of the signature is not one for signing add-ons");
  const issued = (by, cert) => by.ca && by.subject === cert.issuer && cert.verify(by.publicKey);
  let at = signer;
  for (let i = 0; i < 4; i++) {
    if (!inTime(at)) throw new Error("a certificate of the signature is out of date");
    if (issued(root, at)) return;
    const next = others.find((c) => c.fingerprint256 !== at.fingerprint256 && issued(c, at));
    if (!next) break;
    at = next;
  }
  throw new Error("the signature is not Mozilla's: its certificate does not go back to Mozilla's root for add-ons");
}

/**
 * Throws unless the files carry a good signature for the add-on `id`. root and openssl are for tests:
 * no command has an option for them.
 */
export function verifySignature(files, { id, root = mozillaRoot(), openssl = "openssl", now = Date.now() }) {
  for (const name of files.keys()) if (/^meta-inf\//i.test(name) && !KNOWN.includes(name)) throw new Error(`${name} does not belong to a signature`);
  for (const name of SIGNING) if (!files.get(name)?.length) throw new Error(`it carries no signature: ${name} is missing or empty`);
  const [mf, sf, rsa] = SIGNING.map((name) => files.get(name));

  const { signer, others } = signerOf(rsa, sf, openssl);
  checkChain(signer, others, root, now);
  const names = signer.subject.split("\n").filter((l) => l.startsWith("CN=")).map((l) => l.slice(3));
  if (names.length !== 1 || names[0] !== id) throw new Error("the signature is for another add-on");

  if (sections(sf)[0]?.get("SHA256-Digest-Manifest") !== sha256(mf)) throw new Error("META-INF/manifest.mf is not the one that was signed");
  const listed = new Map();
  for (const fields of sections(mf).slice(1)) {
    const name = fields.get("Name");
    if (!name || listed.has(name)) throw new Error("META-INF/manifest.mf cannot be read");
    listed.set(name, fields.get("SHA256-Digest"));
  }
  for (const [name, data] of files) {
    if (SIGNING.includes(name)) continue;
    if (!listed.has(name)) throw new Error(`${name} is not covered by the signature`);
    if (listed.get(name) !== sha256(data)) throw new Error(`${name} is not as it was signed`);
  }
  for (const name of listed.keys()) if (!files.has(name) || SIGNING.includes(name)) throw new Error(`${name} was signed, but is missing`);
}
