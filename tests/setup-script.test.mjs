// setup.sh in a copy of the clone, as somebody runs it who has just fetched it: no packages yet. npm,
// sudo and what opens windows are stand-ins; the home folder is a temporary one.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { freePort } from "./helpers/free-port.mjs";

const opts = { skip: process.platform === "win32" };
const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");

function clone() {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "fresh clone-"))); // the space is deliberate
  const root = join(top, "autodom-extension");
  for (const file of execFileSync("git", ["ls-files", "setup.sh", "server", "scripts", "extension/manifest.json", "enterprise"], { cwd: REPO, encoding: "utf8" }).split("\n").filter(Boolean)) {
    if (!existsSync(join(REPO, file))) continue;
    mkdirSync(dirname(join(root, file)), { recursive: true });
    cpSync(join(REPO, file), join(root, file));
  }
  const bin = join(top, "bin");
  mkdirSync(bin);
  const log = join(top, "called.log");
  const stub = (name, more = "") => {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\n${more}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  for (const name of ["open", "pbcopy", "xdg-open", "sudo"]) stub(name);
  stub("npm", `[ -e node_modules ] || ln -s "${join(REPO, "server", "node_modules")}" node_modules`);
  const home = join(top, "home");
  mkdirSync(join(home, "tmp"), { recursive: true });
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), AUTODOM_HOME: join(home, ".autodom"), TMPDIR: join(home, "tmp"), AUTODOM_BROKER_ORPHAN_EXIT_MS: "2000", PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(":") };
  for (const k of ["AUTODOM_NATIVE_HOST_HOME", "AUTODOM_BROWSER_DIRS", "AUTODOM_APP_DIR"]) delete env[k];
  const run = (...argv) => {
    const r = spawnSync("/bin/bash", [join(root, "setup.sh"), ...argv], { env, cwd: home, encoding: "utf8", timeout: 90000 });
    return { code: r.status, text: r.stdout + r.stderr };
  };
  return { root, home, run, called: () => (existsSync(log) ? readFileSync(log, "utf8") : "") };
}

test("a fresh clone: packages, test, then what was asked for; no administrator's password", opts, async () => {
  const c = clone();
  const port = String(await freePort());
  const r = c.run("--name", "autodom-edge", "--port", port, "--no-auto-update", "--clients", "cursor", "--yes");
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /--no-auto-update does nothing any more/);
  assert.match(r.text, /Packages installed[\s\S]*server answers on port[\s\S]*✓ Cursor/);
  const { mcpServers } = JSON.parse(readFileSync(join(c.home, ".cursor/mcp.json"), "utf8"));
  assert.deepEqual(mcpServers, { "autodom-edge": { command: "node", args: [join(c.root, "server", "index.js"), "--port", port] } });
  assert.match(c.called(), /^npm install .*\n$/, "npm, and nothing else");
});

test("status and a dry run work before anything is installed, and install nothing", opts, () => {
  const c = clone();
  const dry = c.run("--dry-run", "--browsers", "chrome", "--clients", "codex");
  assert.equal(dry.code, 0, dry.text);
  assert.match(dry.text, /nothing was changed/);
  const status = c.run("--status");
  assert.equal(status.code, 0, status.text);
  assert.equal(c.run("--uninstall", "--all", "--yes").code, 0);
  assert.equal(c.run("--help").code, 0);
  assert.equal(c.called(), "");
  assert.equal(existsSync(join(c.home, ".codex")) || existsSync(join(c.home, "Library")) || existsSync(join(c.root, "server/node_modules")), false);
});

test("the browser policy only with --company-policy; a wrong value stops before anything", opts, async () => {
  const c = clone();
  for (const argv of [["--port"], ["--port", "x"], ["--extension-id", "nope"], ["--company-policy", "--dry-run"]]) assert.equal(c.run(...argv).code, 3, argv.join(" "));
  assert.equal(c.called(), "");
  const r = c.run("--company-policy", "--port", String(await freePort()), "--clients", "codex", "--yes");
  assert.equal(r.code, 0, r.text);
  assert.match(c.called(), /sudo -E bash .*enterprise\/install\.sh/);
  // Without a terminal and without a list it says what is missing.
  const none = c.run("--port", String(await freePort()));
  assert.equal(none.code, 3, none.text);
  assert.match(none.text, /\.\/setup\.sh --browsers chrome,firefox/);
  const d = clone();
  for (const argv of [[], ["--brwosers", "chrome"], ["--port", "70000", "--clients", "codex", "--yes"], ["--clients", "emacs", "--yes"], ["--clients", "codex"]]) assert.equal(d.run(...argv).code, 3, argv.join(" "));
  assert.equal(d.called(), "", "checked before anything is installed");
});
