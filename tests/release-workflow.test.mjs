import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, mkdir, writeFile, copyFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CHECKOUT_SHA = "3d3c42e5aac5ba805825da76410c181273ba90b1";
const SETUP_NODE_SHA = "820762786026740c76f36085b0efc47a31fe5020";

async function workflow(name) {
  return readFile(join(root, ".github/workflows", name), "utf8");
}

test("GitHub Actions use reviewed immutable revisions", async () => {
  const workflows = await Promise.all([
    workflow("build.yml"),
    workflow("prepare-release.yml"),
    workflow("release.yml"),
  ]);

  for (const source of workflows) {
    assert.match(source, new RegExp(`actions/checkout@${CHECKOUT_SHA}`));
    assert.match(source, new RegExp(`actions/setup-node@${SETUP_NODE_SHA}`));
    assert.doesNotMatch(source, /actions\/(?:checkout|setup-node)@v\d/);
  }
});

// The jobs of a workflow by name, as text.
function jobs(source) {
  const text = source.slice(source.indexOf("\njobs:\n") + 7);
  const parts = text.split(/^  (?=[a-z][\w-]*:\s*$)/m).slice(1);
  return Object.fromEntries(parts.map((p) => [p.slice(0, p.indexOf(":")), p]));
}

test("the job that holds the signing key runs nothing but our own packer", async () => {
  const all = jobs(await workflow("release.yml"));
  const holders = Object.entries(all).filter(([, job]) => job.includes("secrets.CHROME_CRX_PRIVATE_KEY"));
  assert.deepEqual(holders.map(([name]) => name), ["sign"]);
  const sign = all.sign;
  assert.match(sign, /node scripts\/pack-crx\.mjs/);
  assert.doesNotMatch(sign, /\bnpm\b|\bnpx\b|\bpnpm\b|\byarn\b|curl|wget/, "installs and downloads no code");
  assert.match(sign, /permissions:\s*\n\s+contents: read/);
  assert.match(sign, /needs: build/);
  // The key reaches one step only.
  assert.equal(sign.match(/CHROME_CRX_PRIVATE_KEY/g).length, 1);
});

test("the job that holds Mozilla's keys installs nothing, runs our own script and can only read", async () => {
  const all = jobs(await workflow("release.yml"));
  const holders = Object.entries(all).filter(([, job]) => job.includes("secrets.AMO_"));
  assert.deepEqual(holders.map(([name]) => name), ["firefox-sign"]);
  const sign = all["firefox-sign"];
  assert.match(sign, /node scripts\/sign-firefox\.mjs/);
  assert.doesNotMatch(sign, /\bnpm\b|\bnpx\b|\bpnpm\b|\byarn\b|curl|wget|web-ext/, "installs and downloads no code");
  assert.match(sign, /permissions:\s*\n\s+contents: read/);
  for (const key of ["AMO_JWT_ISSUER", "AMO_JWT_SECRET"]) assert.equal(sign.match(new RegExp(`secrets\\.${key}`, "g")).length, 1, "one step only");
});

test("a job may write to the repository only where it has to", async () => {
  const release = await workflow("release.yml");
  assert.match(release.slice(0, release.indexOf("\njobs:")), /\npermissions:\s*\n\s+contents: read/);
  const all = jobs(release);
  assert.deepEqual(Object.keys(all).filter((n) => /contents: write/.test(all[n])), ["release", "firefox"]);
  for (const name of ["release", "firefox"]) assert.doesNotMatch(all[name], /npm (?:ci|i|install)\b|npx/, `${name}: no dependency runs with that right`);
  const build = await workflow("build.yml");
  assert.match(build.slice(0, build.indexOf("\njobs:")), /\npermissions:\s*\n\s+contents: read/);
  assert.doesNotMatch(build, /contents: write/);
});

test("files pass between the jobs by pinned actions", async () => {
  const source = await workflow("release.yml");
  for (const [, action, ref] of source.matchAll(/uses: (actions\/[\w-]+)@(\S+)/g)) assert.match(ref, /^[0-9a-f]{40}$/, action);
});

test("the npm job publishes with trusted publishing and never holds a token", async () => {
  const source = await workflow("release.yml");
  const at = source.indexOf("\n  npm:\n");
  assert.ok(at > 0, "release.yml has an npm job");
  const job = source.slice(at);
  const release = source.slice(0, at);

  // Runs after the release job and takes the version from it, so it publishes what was released.
  assert.match(job, /needs: release/);
  assert.match(job, /needs\.release\.outputs\.version/);
  assert.match(release, /outputs:\s*\n\s+version: \$\{\{ steps\.ver\.outputs\.version \}\}/);
  assert.match(release, /outputs:\s*\n\s+version: \$\{\{ needs\.build\.outputs\.version \}\}/);

  // OIDC trusted publishing: id-token for this job only, read-only contents, npm 11.5.1+ via Node 24.
  assert.match(job, /id-token: write/);
  assert.match(job, /contents: read/);
  assert.doesNotMatch(release, /id-token/);
  assert.match(job, /node-version: 24\.x/);
  assert.match(job, /npm publish \.\/dist\/npm --access public/);

  // No long-lived npm token anywhere, and no Chrome signing secrets in the job that builds the package.
  assert.doesNotMatch(source, /NPM_TOKEN|NODE_AUTH_TOKEN/);
  assert.doesNotMatch(job, /secrets\./);

  // The package is built from the tag as committed: the release job's key injection never reaches it.
  assert.match(job, /node scripts\/build-npm-package\.mjs(?!\s+--allow-dirty)/);
  assert.doesNotMatch(job, /--allow-dirty/);
});

test("share bundle includes verified unpacked updater implementation", async () => {
  const source = await readFile(join(root, "scripts/pack-release.sh"), "utf8");
  assert.match(source, /cp scripts\/update-unpacked\.mjs "\$STAGE\/scripts\/"/);
});

test("share bundle never packs the owned folder's install marker", async () => {
  // The bridge writes extension/install-marker.json into ~/AutoDOM; it names one machine's
  // install and must never reach a release (build-chrome.sh excludes it the same way).
  const source = await readFile(join(root, "scripts/pack-release.sh"), "utf8");
  const extensionCopy = source.split("\n").find((l) => /^rsync .* extension\/ "\$STAGE\/extension\/"/.test(l));
  assert.ok(extensionCopy, "pack-release.sh has no rsync of extension/ into the stage");
  assert.match(extensionCopy, /--exclude '\/install-marker\.json'/);
});

test("share bundle ships the scripts its installers invoke", async () => {
  // setup.sh and setup.ps1 shell out to all of these. If the bundle omits
  // one, setup fails only for share-bundle users — never in-repo.
  const [pack, sh, ps1] = await Promise.all([
    readFile(join(root, "scripts/pack-release.sh"), "utf8"),
    readFile(join(root, "setup.sh"), "utf8"),
    readFile(join(root, "setup.ps1"), "utf8"),
  ]);
  for (const script of [
    "jetbrains-mcp-upsert.mjs",
    "mcp-selftest.mjs",
    "native-host-install.mjs",
  ]) {
    const referenced = sh.includes(script) || ps1.includes(script);
    assert.ok(referenced, `no installer references ${script}`);
    assert.match(
      pack,
      new RegExp(`cp scripts/${script.replace(".", "\\.")} "\\$STAGE/scripts/"`),
      `pack-release.sh does not stage ${script}`,
    );
  }
});


test("release inputs and signing secrets stay outside executable shell source", async () => {
  const source = await workflow("release.yml");
  // env accepts data; run must reference shell variables after validation.
  const runs = [...source.matchAll(/        run: \|\n([\s\S]*?)(?=\n      (?:- |#)|$)/g)].map((m) => m[1]);
  for (const run of runs) {
    assert.doesNotMatch(run, /\$\{\{\s*(?:inputs\.|secrets\.)/);
  }
  assert.match(source, /INPUT_VERSION: \$\{\{ inputs\.version \}\}/);
  // The key goes from the environment into the packer: no file, no command line.
  assert.match(source, /PEM: \$\{\{ secrets\.CHROME_CRX_PRIVATE_KEY \}\}/);
  assert.doesNotMatch(source, /KEY_FILE|keyPath/);
  assert.match(await workflow("prepare-release.yml"), /npm audit --audit-level=high/);
});

test("version bump rejects code-like versions before touching manifests", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "autodom-bump-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  await mkdir(join(temp, "scripts"));
  await mkdir(join(temp, "extension"));
  await copyFile(join(root, "scripts/bump-version.sh"), join(temp, "scripts/bump-version.sh"));
  const manifest = '{"version":"6.2.1"}\n';
  await writeFile(join(temp, "extension/manifest.json"), manifest);
  const run = promisify(execFile);
  for (const bad of ["6.2.2'; throw new Error('injected');//", "6.2.2$(touch injected)", "6.2.2-extra", "06.2.2"]) {
    await assert.rejects(run("bash", [join(temp, "scripts/bump-version.sh"), bad]), (e) => {
      assert.equal(e.code, 2);
      assert.match(e.stderr, /not a plain semver version/);
      return true;
    });
    assert.equal(await readFile(join(temp, "extension/manifest.json"), "utf8"), manifest);
  }
  const good = await run("bash", [join(temp, "scripts/bump-version.sh"), "patch", "--dry-run"]);
  assert.match(good.stdout, /6.2.1 -> 6.2.2/);
});
