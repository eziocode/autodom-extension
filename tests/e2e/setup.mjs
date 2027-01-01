// `autodom setup`, `status` and `uninstall` with a real Chrome and a real Firefox, in throwaway
// profiles and one throwaway home:
//
//   node tests/e2e/setup.mjs
//
// The command sets up both browsers and a client; then both link by the helper it registered, and
// status says so, and which kind of add-on Firefox has. Chrome looks for helpers in its profile, so
// that folder is given with --browser-dir. Adding the extension by hand is done by the drivers.
import "../helpers/isolate.cjs"; // first: own home, temp and data folders
import { file as noNetwork } from "../helpers/no-network.mjs"; // setup looks for a signed add-on: not from here
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FIREFOX_ID } from "../../scripts/firefox-manifest.mjs";
import * as chrome from "./chrome.mjs";
import { buildExtensions, copyForPort } from "./extension.mjs";
import * as firefox from "./firefox.mjs";
import { freePort, McpClient } from "./mcp-client.mjs";
import { removeDir, tempDir, track } from "./processes.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const dir = tempDir("autodom-setup-");
const home = join(dir, "home");
const port = await freePort();
mkdirSync(join(home, "tmp"), { recursive: true });
// Nothing may open a window or use the clipboard.
const bin = join(dir, "bin");
mkdirSync(bin);
for (const name of ["open", "pbcopy", "xdg-open"]) {
  writeFileSync(join(bin, name), `#!/bin/sh\necho "$0 $*" >> "${join(dir, "opened.log")}"\n`);
  chmodSync(join(bin, name), 0o755);
}

let failed = 0;
const say = (what, ok, detail) => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${what}${ok ? "" : `\n${detail ?? ""}`}`);
};
const cli = (...argv) => {
  const r = spawnSync(process.execPath, [join(ROOT, "server", "setup", "cli.js"), ...argv, ...(argv[0] === "--uninstall" ? [] : ["--port", String(port)])], {
    env: { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, TMPDIR: join(home, "tmp"), AUTODOM_TEST_ROOT: dirname(dir), NODE_OPTIONS: `--import "${pathToFileURL(noNetwork).href}"` },
    cwd: home, encoding: "utf8", timeout: 60000,
  });
  return { code: r.status, text: r.stdout + r.stderr };
};
const until = async (fn, ms) => {
  let last;
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 500))) if ((last = fn()).ok) return last;
  return last;
};

const open = [];
try {
  const built = buildExtensions(join(dir, "build"));
  const copy = (kind) => copyForPort(built[kind], join(dir, kind), port);
  const mcp = new McpClient({ port, home, log: join(dir, "server.log"), onSpawn: track });
  open.push(mcp);
  await mcp.init();

  let set;
  open.push(await chrome.launch({
    extensionDir: copy("chrome"),
    helper: { home, tmp: join(home, "tmp"), register: (profile) => (set = cli("--browsers", "chrome,firefox", "--browser-dir", profile, "--clients", "cursor", "--yes", "--no-wait")) },
  }));
  say("setup registers the helper for both, and says that the extensions are still to be added", set.code === 2 && /✓ Cursor/.test(set.text) && !/✗/.test(set.text), set.text);
  const fox = await firefox.launch({ extensionDir: copy("firefox"), addonId: FIREFOX_ID, home, helper: "there" });
  open.push(fox);

  const status = (...want) => until(() => {
    const r = cli("--status");
    return { ok: want.every((w) => w.test(r.text)), ...r };
  }, 45000);
  const both = await status(/✓ Google Chrome: linked/, /✓ Firefox: linked, as a temporary add-on: only until Firefox restarts/);
  say("both browsers link by the helper that setup registered; Firefox's add-on is temporary", both.ok, both.text);
  await fox.revokeSiteAccess();
  const closed = await status(/! Firefox: .*It may not use websites/);
  say("Firefox without access to websites is said at once, with exit code 2", closed.ok && closed.code === 2, closed.text);

  const gone = cli("--uninstall", "--all", "--yes");
  const hosts = process.platform === "darwin" ? "Library/Application Support/Mozilla/NativeMessagingHosts" : ".mozilla/native-messaging-hosts";
  say("uninstall takes all of it out", gone.code === 0 && !existsSync(join(home, hosts, "com.autodom.bridge.json")) && !existsSync(join(home, ".cursor", "mcp.json")), gone.text);
  say("nothing was opened", !existsSync(join(dir, "opened.log")));
} catch (err) {
  say(err.stack, false);
} finally {
  for (const o of open.reverse()) await o.close().catch(() => {});
  removeDir(dir);
}
process.exit(failed ? 1 : 0);
