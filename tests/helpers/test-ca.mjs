// A signing service of a test's own: a root certificate, one below it, and signatures for add-ons in the
// form of Mozilla's (META-INF/). Needs the command openssl, as LibreSSL or OpenSSL. Nobody else trusts it.
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const digest = (kind, data) => createHash(kind).update(data).digest("base64");

/** { root: its certificate, seal(files, change?) -> the files of META-INF }. files: { name: contents }. */
export function testCa({ id, names = {}, eku = "codeSigning" }) {
  const dir = mkdtempSync(join(tmpdir(), "test-ca-"));
  const at = (name) => join(dir, name);
  const openssl = (...args) => execFileSync("openssl", args, { stdio: ["ignore", "pipe", "pipe"] });
  const subjects = { root: "/O=Test/CN=test-root", middle: "/O=Test/CN=test-middle", signer: `/O=Addons/CN=${id}`, ...names };
  writeFileSync(at("none.cnf"), "[req]\ndistinguished_name=dn\n[dn]\n");
  const make = (name, by, extensions) => {
    writeFileSync(at(`${name}.ext`), extensions);
    openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-config", at("none.cnf"), "-subj", subjects[name], "-keyout", at(`${name}.key`), "-out", at(`${name}.csr`));
    openssl("x509", "-req", "-sha256", "-days", "30", "-in", at(`${name}.csr`), "-extfile", at(`${name}.ext`), "-set_serial", String(name.length * 7), "-out", at(`${name}.pem`),
      ...(by ? ["-CA", at(`${by}.pem`), "-CAkey", at(`${by}.key`)] : ["-signkey", at(`${name}.key`)]));
  };
  make("root", null, "basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\n");
  make("middle", "root", "basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\n");
  make("signer", "middle", `basicConstraints=CA:FALSE\nextendedKeyUsage=${eku}\n`);
  return {
    root: new X509Certificate(readFileSync(at("root.pem"))),
    seal(files) {
      const fold = (line) => line.replace(/^(.{70})(?=.)/, "$1\n ").replace(/(\n .{69})(?=[^\n])/g, "$1\n ");
      const entry = (name, data) => `${fold(`Name: ${name}`)}\nDigest-Algorithms: SHA1 SHA256\nSHA1-Digest: ${digest("sha1", data)}\nSHA256-Digest: ${digest("sha256", data)}\n`;
      const mf = `Manifest-Version: 1.0\n\n${Object.entries(files).map(([n, d]) => entry(n, d)).join("\n")}\n`;
      const sf = `Signature-Version: 1.0\nSHA1-Digest-Manifest: ${digest("sha1", mf)}\nSHA256-Digest-Manifest: ${digest("sha256", mf)}\n\n`;
      writeFileSync(at("sf"), sf);
      openssl("smime", "-sign", "-binary", "-md", "sha256", "-in", at("sf"), "-signer", at("signer.pem"), "-inkey", at("signer.key"), "-certfile", at("middle.pem"), "-outform", "DER", "-out", at("rsa"));
      return { "META-INF/manifest.mf": Buffer.from(mf), "META-INF/mozilla.sf": Buffer.from(sf), "META-INF/mozilla.rsa": readFileSync(at("rsa")) };
    },
  };
}
