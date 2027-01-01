// `autodom setup`, `status` and `uninstall` (server/setup/flow.js) with every outside effect faked: the
// answers are given, commands are recorded and not run, the server's status and the clock are scripted.
// Files are real, in a temporary home folder each. At the end the command itself (cli.js) runs as a
// child process in such a home, with stand-ins for the programs that open windows.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { installNativeHost } from "../server/native-host-install.js";
import { askHelper } from "../server/setup/cli.js";
import { makeDevProfile } from "../server/setup/firefox-dev.js";
import { runFlow } from "../server/setup/flow.js";
import { openRecord } from "../server/setup/record.js";
import { FIREFOX_XPI_URL } from "../server/setup/mozilla.js";

const opts = { skip: process.platform === "win32" };
const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const PAGE = "chrome://extensions";
const OLD = "/src/autodom-extension/server/index.js";

function put(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
}
const data = (file) => JSON.parse(readFileSync(file, "utf8"));
// Every file below a folder with its text, to see that nothing changed.
const all = (dir) => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).map((e) => [join(e.parentPath, e.name), e.isFile() ? readFileSync(join(e.parentPath, e.name), "utf8") : null]));

const SOURCE = { firefox: "releases/mozilla-release", "firefox-beta": "releases/mozilla-beta", "firefox-esr": "releases/mozilla-esr153", "firefox-dev": "releases/mozilla-beta", "firefox-nightly": "mozilla-central" };
// The application.ini of a Firefox.
const ini = (remoting, version = "162.0.2") => `[App]\nVendor=Mozilla\nName=Firefox\nRemotingName=${remoting}\nVersion=${version}\nSourceRepository=https://hg.mozilla.org/${SOURCE[remoting]}\n\n[Gecko]\nMinVersion=1\n`;

// apps: on macOS, those in /Applications. clone: this AutoDOM is a clone and no npm install. firefoxes: the
// application.ini of each, by the app's name.
function machine({ apps = [], tools = [], platform = "darwin", clone = false, firefoxes = {} } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "setup-")));
  const root = clone ? join(home, "src", "autodom-extension") : join(home, "AutoDOM");
  put(join(root, "server", "index.js"), "");
  put(join(root, "server", "native-host.js"), "");
  put(join(root, "extension", "manifest.json"), {});
  if (clone) put(join(root, "scripts", "build-extensions.mjs"), "");
  const appData = join(home, ...(platform === "darwin" ? ["Library", "Application Support"] : [".config"]));
  const hosts = { chrome: join(appData, platform === "darwin" ? "Google/Chrome" : "google-chrome"), edge: join(appData, platform === "darwin" ? "Microsoft Edge" : "microsoft-edge") };
  const manifest = {
    chrome: join(hosts.chrome, "NativeMessagingHosts/com.autodom.bridge.json"),
    edge: join(hosts.edge, "NativeMessagingHosts/com.autodom.bridge.json"),
    firefox: platform === "darwin" ? join(appData, "Mozilla/NativeMessagingHosts/com.autodom.bridge.json") : join(home, ".mozilla/native-messaging-hosts/com.autodom.bridge.json"),
  };
  const set = new Set([...apps, ...Object.keys(firefoxes)].flatMap((a) => [`/Applications/${a}.app`, `/Applications/${a}.app/Contents/MacOS/firefox`]));
  const gone = () => {
    throw new Error("not there");
  };
  const files = {
    list: (dir) => (dir === "/Applications" ? Object.keys(firefoxes).map((a) => `${a}.app`) : dir.startsWith(home) ? readdirSync(dir) : gone()),
    read: (file) => firefoxes[/^\/Applications\/(.*)\.app\/Contents\/Resources\/application\.ini$/.exec(file)?.[1]] ?? gone(),
    real: (path) => path,
  };
  return { files, home, root, platform, clone, manifest, appData, has: (b) => b === "autodom" || b === "node" || tools.includes(b), exists: (p) => set.has(p) || (!p.startsWith("/Applications/") && existsSync(p)) };
}

const SIGNED = { state: "there", version: "10.2.0", url: "https://x.test/a.xpi", sha256: "0".repeat(64) };
const NO_FILE = { state: "none" };
const label = (id) => ({ chrome: "Google Chrome", edge: "Microsoft Edge", firefox: "Firefox" })[id];
const link = (id, more) => ({ instanceId: `i-${id}`, label: label(id), ...more });

// tick: { Browsers, AI, Skill } → labels to tick, or a function of the items. yes: answers to yes/no in
// turn (default true). waits: answers to "press Enter when done" in turn; without one it waits for the
// link. bridge: the status by the clock and the question's number; default: every browser asked for
// links a second after its page was opened.
async function run(m, argv, { isTTY = true, tick = {}, yes = [], waits = [], bridge = null, spawned = false, ok = true, signed = SIGNED, pick: choices = [], fetched = null, worked = true, retired = { ok: true }, lock = null, cwd = m.home, helper, env = {}, home = m.home } = {}) {
  let clock = 0;
  const lines = [];
  const calls = { run: [], checkbox: [], confirm: [], wait: [], select: [], ensure: [], retire: [], published: [], fetched: [], status: 0 };
  const pick = (title) => Object.entries(tick).find(([k]) => title.startsWith(k))?.[1];
  const code = await runFlow({
    argv,
    env: { PATH: "/nowhere", AUTODOM_HOME: join(m.home, ".autodom"), AUTODOM_APP_DIR: join(m.home, "AutoDOM"), ...env },
    platform: m.platform,
    home,
    cwd,
    install: { root: m.root, owned: !m.clone },
    has: m.has,
    exists: m.exists,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      await new Promise((r) => setImmediate(r));
    },
    io: {
      isTTY,
      log: (line) => lines.push(...line.split("\n")),
      prompt: {
        checkbox: async (title, items) => {
          calls.checkbox.push({ title, items });
          const want = pick(title);
          if (want === null) return null;
          return items.flatMap((i, n) => ((want ? want.includes(i.label) : i.checked) ? [n] : []));
        },
        confirm: async (q) => (calls.confirm.push(q), yes.length ? yes.shift() : true),
        select: async (title, items) => (calls.select.push({ title, items }), choices.length ? choices.shift() : 0),
        wait: async (q, until) => (calls.wait.push(q), waits.length ? waits.shift() : until.then(() => "until")),
      },
    },
    run: async (cmd, args, options = {}) => (calls.run.push({ cmd, args, options }), worked),
    ensureBridge: async (port) => (calls.ensure.push(port), { ok, spawned }),
    status: async (port) => {
      calls.status++;
      if (bridge) return bridge(clock, port, calls);
      if (!calls.ensure.length) return null;
      const shown = lines.flatMap((l) => ["chrome", "edge", "firefox"].filter((id) => l === `  ${label(id)}`));
      return { install: { kind: "owned", root: m.root }, browsers: shown.map((id) => link(id, id === "firefox" ? { install: "installed", siteAccess: true } : {})) };
    },
    retire: async (port) => (calls.retire.push(port), typeof retired === "function" ? retired(port) : retired),
    readLock: async () => lock,
    revoke: async () => 0,
    askHelper: helper ?? (async () => ({ ok: true, serverDir: join(m.root, "server") })),
    files: m.files,
    findSigned: async () => (calls.published.push("asked"), signed),
    fetchSigned: async (found, dir) => {
      if (fetched) throw new Error(fetched);
      const file = join(dir, "signed.xpi");
      writeFileSync(file, "signed");
      calls.fetched.push(file);
      return file;
    },
    buildFirefox: (root) => {
      const file = join(root, "built.zip");
      writeFileSync(file, "the unsigned add-on");
      return file;
    },
  });
  return { code, lines, text: lines.join("\n"), calls, clock };
}
const has = (r, ...parts) => parts.forEach((p) => assert.ok(p instanceof RegExp ? p.test(r.text) : r.text.includes(p), `missing ${p}\n--- got:\n${r.text}`));
const hasNot = (r, ...parts) => parts.forEach((p) => assert.ok(!(p instanceof RegExp ? p.test(r.text) : r.text.includes(p)), `there is ${p}\n--- got:\n${r.text}`));
const NONE = { Browsers: [], AI: [], Skill: [] };
const YES = (...argv) => [["--yes", ...argv], { isTTY: false }];

// ─── What is set up ──────────────────────────────────────────

test("questions: what is on the computer comes first and is ticked; only what is ticked is set up", opts, async () => {
  const m = machine({ apps: ["Google Chrome", "Firefox"] });
  mkdirSync(join(m.home, ".cursor"));
  const r = await run(m, [], { tick: { Browsers: ["Firefox"] } });
  assert.equal(r.code, 0, r.text);
  const [browsers, clients, skills] = r.calls.checkbox.map((c) => c.items);
  assert.deepEqual(browsers.filter((i) => i.checked).map((i) => i.label), ["Google Chrome", "Firefox"]);
  assert.deepEqual(browsers.slice(0, 2).map((i) => i.label), ["Google Chrome", "Firefox"]);
  assert.match(browsers[2].hint, /not found/);
  assert.deepEqual(clients.filter((i) => i.checked).map((i) => i.label), ["Cursor"]);
  assert.ok(!browsers.some((i) => /folder/.test(i.label)));
  assert.equal(skills.length, 4);
  assert.ok(existsSync(m.manifest.firefox));
  assert.equal(existsSync(m.manifest.chrome), false, "not ticked: not registered");
  assert.deepEqual(data(join(m.home, ".cursor/mcp.json")), { mcpServers: { autodom: { command: "autodom" } } });
  has(r, "What will be changed:", "new file: ~/.cursor/mcp.json", "register: ~/Library/Application Support/Mozilla/NativeMessagingHosts/com.autodom.bridge.json", "✓ Firefox: linked, and installed for good", "✓ Cursor: starts AutoDOM", "Restart these so that they load AutoDOM: Cursor");
});

test("Firefox only, Chromium only, both", opts, async () => {
  for (const [list, there] of [["firefox", ["firefox"]], ["chrome,edge", ["chrome", "edge"]], ["chrome,firefox", ["chrome", "firefox"]]]) {
    const m = machine();
    const r = await run(m, ...YES("--browsers", list));
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(Object.keys(m.manifest).filter((id) => existsSync(m.manifest[id])), there);
    if (there.includes("firefox")) assert.deepEqual(data(m.manifest.firefox).allowed_extensions, ["aswin2kumarforme@gmail.com"]);
    assert.equal(r.calls.published.length, there.includes("firefox") ? 1 : 0, "the signed add-on is looked for only for Firefox");
  }
});

test("several clients and skill files; a second run changes nothing and makes no duplicate", opts, async () => {
  const m = machine();
  const args = YES("--clients", "claude-code,codex,vscode", "--skills", "claude-code,codex");
  const r = await run(m, ...args);
  assert.equal(r.code, 0, r.text);
  const files = [".claude.json", ".codex/config.toml", "Library/Application Support/Code/User/mcp.json", ".claude/skills/autodom/SKILL.md", ".agents/skills/autodom/SKILL.md"];
  assert.ok(files.every((f) => existsSync(join(m.home, f))));
  assert.deepEqual(r.calls.ensure, [], "no browser: no server is started");
  const before = all(m.home);
  const again = await run(m, ...args);
  assert.equal(again.code, 0);
  assert.deepEqual(all(m.home), before);
  has(again, "nothing, it is set up");
  assert.ok(!again.calls.confirm.length);
});

test("Firefox is added to a setup with Chrome, which stays as it is and is not asked about again", opts, async () => {
  const m = machine({ apps: ["Google Chrome", "Firefox"] });
  await run(m, ...YES("--browsers", "chrome"));
  const chrome = readFileSync(m.manifest.chrome, "utf8");
  const r = await run(m, [], { tick: { ...NONE, Browsers: ["Google Chrome", "Firefox"] }, bridge: (t, _p, c) => ({ install: { kind: "owned", root: m.root }, browsers: [link("chrome"), ...(c.wait.length ? [link("firefox")] : [])] }) });
  assert.equal(r.code, 0, r.text);
  assert.match(r.calls.checkbox[0].items[0].hint, /is set up/);
  assert.equal(readFileSync(m.manifest.chrome, "utf8"), chrome);
  assert.equal(r.calls.wait.length, 1, "Chrome is linked: no steps");
  hasNot(r, "Developer mode");
});

test("what is not ticked in a rerun is left alone", opts, async () => {
  const m = machine();
  await run(m, ...YES("--browsers", "chrome", "--clients", "cursor"));
  const before = all(m.home);
  const r = await run(m, [], { tick: NONE });
  assert.equal(r.code, 0);
  has(r, "Nothing was chosen");
  assert.deepEqual(all(m.home), before);
});

test("the port and the name go into the entry", opts, async () => {
  const m = machine();
  await run(m, ...YES("--clients", "cursor", "--port", "9877", "--name", "second"));
  assert.deepEqual(data(join(m.home, ".cursor/mcp.json")).mcpServers, { second: { command: "autodom", args: ["--port", "9877"] } });
});

test("from a clone the clients start the clone, and Firefox gets the steps for a temporary add-on", opts, async () => {
  const m = machine({ clone: true });
  const r = await run(m, ["--browsers", "firefox", "--clients", "cursor", "--yes", "--no-wait"], { isTTY: false, signed: NO_FILE });
  assert.equal(r.code, 2);
  assert.deepEqual(data(join(m.home, ".cursor/mcp.json")).mcpServers.autodom, { command: "node", args: [join(m.root, "server", "index.js")] });
  has(r, "Load Temporary Add-on", "removed when Firefox restarts", "Firefox ESR", "✓ Cursor", "! Firefox");
  assert.ok(!existsSync(join(m.root, "install.json")), "the marker is for the npm install");
  has(r, "To look again later: ./setup.sh --status");
  hasNot(r, /\bautodom (setup|status)\b/);
});

test("for one project", opts, async () => {
  const m = machine();
  const project = join(m.home, "work", "app");
  mkdirSync(join(project, ".git"), { recursive: true });
  const r = await run(m, [], { cwd: project, tick: { ...NONE, Skill: ["Cursor"] }, yes: [true, true] });
  assert.equal(r.code, 0, r.text);
  assert.match(r.calls.confirm[0], /only for this project \(~\/work\/app\)/);
  assert.ok(existsSync(join(project, ".cursor/skills/autodom/SKILL.md")));
  for (const cwd of [m.home, dirname(m.home), m.root]) {
    const bad = await run(m, ["--skills", "cursor", "--scope", "project", "--yes"], { cwd });
    assert.equal(bad.code, 3, cwd);
  }
  assert.equal(existsSync(join(m.home, ".cursor")), false);
});

// ─── What must not be touched ────────────────────────────────

test("a dry run writes, opens, starts and copies nothing", opts, async () => {
  const m = machine({ apps: ["Google Chrome"] });
  put(join(m.home, ".cursor/mcp.json"), { mcpServers: { autodom: { command: "node", args: [OLD] } } });
  const before = all(m.home);
  for (const [argv, o] of [[["--dry-run", "--browsers", "chrome,firefox", "--clients", "cursor,codex", "--skills", "all"], { isTTY: false }], [["--dry-run"], {}]]) {
    const r = await run(m, argv, o);
    assert.equal(r.code, 0, r.text);
    has(r, "change: ~/.cursor/mcp.json", "register: ~/Library", "nothing was changed");
    assert.deepEqual([r.calls.run, r.calls.ensure, r.calls.retire, r.calls.published, r.calls.confirm], [[], [], [], [], []]);
    assert.deepEqual(all(m.home), before);
  }
});

test("no to the summary, and Ctrl-C at each question before it, change nothing", opts, async () => {
  const m = machine({ apps: ["Google Chrome"] });
  const before = all(m.home);
  assert.equal((await run(m, [], { yes: [false] })).code, 0);
  for (const o of [{ yes: [null] }, { tick: { Browsers: null } }, { tick: { AI: null } }, { tick: { Skill: null } }]) {
    const r = await run(m, [], o);
    assert.equal(r.code, 130);
    has(r, "Nothing was changed");
  }
  assert.deepEqual(all(m.home), before);
});

test("without a terminal it needs --yes and a list, and says so with an example", opts, async () => {
  const m = machine({ apps: ["Google Chrome"] });
  const before = all(m.home);
  for (const argv of [[], ["--yes"], ["--browsers", "chrome"], ["--dry-run"], ["--no-wait"]]) {
    const r = await run(m, argv, { isTTY: false });
    assert.equal(r.code, 3, argv.join(" "));
    has(r, /autodom setup --browsers chrome,firefox --clients .* --yes/);
  }
  assert.deepEqual(all(m.home), before);
});

test("an unknown option, browser, client or value is an error that lists the known ones", opts, async () => {
  const m = machine();
  const before = all(m.home);
  for (const [argv, what] of [
    [["--browsers", "netscape"], /"netscape".*chrome, edge.*firefox/],
    [["--browser", "netscape"], /firefox/],
    [["--clients", "emacs"], /claude-code/],
    [["--skills", "emacs"], /agents/],
    [["--brwosers", "chrome"], /--browsers/],
    [["--browsers"], /needs a list/],
    [["--browsers", "--yes"], /needs a list/],
    [["--browsers", "all,chrome"], /stand alone/],
    [["--port", "x"], /65535/],
    [["--port", "0"], /65535/],
    [["--scope", "world"], /project/],
    [["--name", "a b"], /letters/],
    [["--extension-id", "nope"], /Invalid extension ID 'nope'/],
    [["--extension-id", "a".repeat(32), "--clients", "cursor"], /--browsers/],
    [["--all"], /does not go with setup/],
    [["--status", "--yes"], /does not go with status/],
  ]) {
    const r = await run(m, [...argv, ...(argv.includes("--yes") ? [] : argv[0] === "--status" ? [] : ["--yes"])], { isTTY: false });
    assert.equal(r.code, 3, argv.join(" "));
    has(r, what);
  }
  assert.deepEqual(all(m.home), before);
});

test("one area that fails does not stop or undo the others; its text is never printed", opts, async () => {
  const m = machine();
  put(join(m.home, ".cursor/mcp.json"), '{\n  "token": "ghp_secret" oops\n}');
  put(join(m.home, ".gemini/settings.json"), { mcpServers: { autodom: { command: "other", env: { T: "ghp_secret" } } } });
  const r = await run(m, ...YES("--browsers", "chrome", "--clients", "claude-code,cursor,gemini,codex"));
  assert.equal(r.code, 1, r.text);
  has(r, "✗ Cursor: ~/.cursor/mcp.json: line 2 cannot be read", '"command": "autodom"', "! Gemini CLI", "✓ Claude Code", "✓ Codex", "✓ Google Chrome");
  hasNot(r, "ghp_", "oops");
  assert.ok(existsSync(join(m.home, ".codex/config.toml")));
  assert.equal(data(join(m.home, ".gemini/settings.json")).mcpServers.autodom.command, "other");

  // A failure while writing.
  const n = machine();
  put(join(n.home, ".cursor/mcp.json"), {});
  chmodSync(join(n.home, ".cursor/mcp.json"), 0o400);
  const w = await run(n, ...YES("--clients", "cursor,codex"));
  if (process.getuid() !== 0) {
    assert.equal(w.code, 1);
    has(w, /✗ Cursor: .*read-only/, "✓ Codex");
  }
});

test("somebody else's entry is asked about by itself, and its command is not shown", opts, async () => {
  const m = machine();
  const file = join(m.home, ".cursor/mcp.json");
  put(file, { mcpServers: { autodom: { command: "/opt/ghp_secret" } } });
  const tick = { ...NONE, AI: ["Cursor"] };
  const no = await run(m, [], { tick, yes: [false] });
  assert.equal(no.code, 2);
  assert.match(no.calls.confirm[0], /Replace it\?/);
  assert.equal(no.calls.checkbox[1].items.find((i) => i.label === "Cursor").checked, false);
  assert.ok(!JSON.stringify([no.text, no.calls]).includes("ghp_"));
  assert.equal(data(file).mcpServers.autodom.command, "/opt/ghp_secret");
  const yes = await run(m, [], { tick, yes: [true, true] });
  assert.equal(yes.code, 0, yes.text);
  assert.equal(data(file).mcpServers.autodom.command, "autodom");
});

test("AutoDOM that is not installed", opts, async () => {
  const m = machine();
  rmSync(join(m.root, "extension"), { recursive: true });
  const r = await run(m, ...YES("--browsers", "chrome"));
  assert.equal(r.code, 1);
  has(r, "not installed in ~/AutoDOM. Run: npm install -g @aswincodes/autodom");
  assert.equal(existsSync(m.manifest.chrome), false);
});

// ─── The steps in the browser ────────────────────────────────

test("Chromium: folder, path and page are opened, as argument lists, one browser after the other", opts, async () => {
  const m = machine({ apps: ["Google Chrome", "Microsoft Edge"] });
  const r = await run(m, ["--browsers", "chrome,edge", "--clients", "none", "--skills", "none"]);
  assert.equal(r.code, 0, r.text);
  const ext = join(m.root, "extension");
  assert.deepEqual(r.calls.run.slice(0, 3), [
    { cmd: "open", args: ["-R", ext], options: {} },
    { cmd: "pbcopy", args: [], options: { input: ext } },
    { cmd: "open", args: ["-a", "Google Chrome", PAGE], options: {} },
  ]);
  assert.deepEqual(r.calls.run.slice(3).at(-1).args, ["-a", "Microsoft Edge", PAGE]);
  has(r, /Google Chrome\n[\s\S]*Turn on Developer mode[\s\S]*Linked: Google Chrome\n[\s\S]*Microsoft Edge\n[\s\S]*Linked: Microsoft Edge/, ext);
  assert.equal(r.calls.wait.length, 2);
  // Scripts do not open windows.
  assert.deepEqual((await run(machine({ apps: ["Google Chrome"] }), ...YES("--browsers", "chrome"))).calls.run, []);
});

test("Enter without a link, s, and Ctrl-C", opts, async () => {
  const bridge = () => ({ install: { kind: "owned" }, browsers: [] });
  const go = (waits) => run(machine(), ["--browsers", "chrome,edge", "--clients", "cursor", "--skills", "none"], { waits, bridge });
  const r = await go(["done", "skip"]);
  assert.equal(r.code, 2);
  has(r, "Not linked yet", "! Google Chrome: the helper works, but the extension is not linked", "✓ Cursor");
  const stop = await go([null]);
  assert.equal(stop.code, 130);
  has(stop, "What is set up so far stays");
  hasNot(stop, "Nothing was changed");
});

test("a link must be new and of this browser; the placeholder does not count; a nameless one is this one", opts, async () => {
  const m = machine();
  const seen = [[], [{ instanceId: "legacy", label: "Browser" }], [link("edge")], [link("edge"), { instanceId: "u", label: "Browser 2" }]];
  let n = 0;
  const r = await run(m, ["--browsers", "chrome", "--clients", "none", "--skills", "none"], { bridge: (_t, _p, c) => ({ install: { kind: "owned" }, browsers: c.wait.length ? seen[Math.min(n++, 3)] : [] }) });
  assert.equal(r.code, 0, r.text);
  has(r, "✓ Linked: Google Chrome", "✓ Google Chrome: linked");
  assert.ok(n >= 4);
});

test("extensions that were there before get half a minute to link after a cold start; a first setup does not wait", opts, async () => {
  const m = machine();
  const bridge = (t, _p, c) => (c.ensure.length ? { install: { kind: "owned" }, browsers: t >= 20000 ? [link("chrome")] : [] } : null);
  put(join(m.home, ".autodom/active-browser.json"), { instanceId: null, lastActive: "i-chrome" });
  const r = await run(m, ["--browsers", "chrome", "--clients", "none", "--skills", "none"], { spawned: true, bridge });
  assert.equal(r.code, 0, r.text);
  assert.ok(r.clock >= 20000 && r.clock < 35000);
  assert.deepEqual([r.calls.wait.length, r.calls.run.length], [0, 0], "it is linked: no steps, no window");

  const fresh = await run(machine(), ["--browsers", "chrome", "--clients", "none", "--skills", "none"], { spawned: true });
  assert.ok(fresh.clock < 10000, String(fresh.clock));
  hasNot(fresh, "half a minute");
});

test("without a terminal it waits for a link for a while, then goes on", opts, async () => {
  const r = await run(machine(), ["--browsers", "chrome,firefox", "--clients", "cursor", "--yes"], { isTTY: false, bridge: () => ({ install: { kind: "owned" }, browsers: [] }) });
  assert.equal(r.code, 2);
  assert.equal(r.clock, 220000);
  has(r, "✓ Cursor");
});

test("--no-wait starts no server and does not claim a link", opts, async () => {
  const r = await run(machine(), ["--browsers", "chrome", "--yes", "--no-wait"], { isTTY: false });
  assert.equal(r.code, 2);
  assert.deepEqual(r.calls.ensure, []);
  has(r, "Developer mode", "The extension still has to be added");
});

test("a server that cannot start is named", opts, async () => {
  const r = await run(machine(), ["--browsers", "chrome", "--yes", "--port", "19921"], { isTTY: false, ok: false, bridge: () => null });
  has(r, "could not start its server on port 19921; another program may be using it");
});

test("a helper that does not start is a failure, with the fix", opts, async () => {
  const r = await run(machine(), ["--browsers", "chrome", "--yes"], { isTTY: false, helper: async () => null });
  assert.equal(r.code, 1);
  has(r, "✗ Google Chrome: the helper does not start");
});

test("Windows: the path reaches clip as UTF-16, and explorer gets its argument as written", opts, async () => {
  const { BROWSER_AREAS } = await import("../server/setup/browser-areas.js");
  const g = await BROWSER_AREAS.find((a) => a.id === "chrome").guide({ platform: "win32", extensionDir: "C:\\Users\\José\\x", has: () => false, env: {}, exists: () => false, port: 9876 });
  assert.deepEqual(g.open[0], { cmd: "explorer", args: ['/select,"C:\\Users\\José\\x"'], options: { detached: true, verbatim: true }, verbatim: true, ok: "Folder opened" });
  assert.equal(g.open[1].options.input.toString("utf16le"), "\uFEFFC:\\Users\\José\\x");
});

// ─── Firefox ─────────────────────────────────────────────────

const ONLY_FIREFOX = ["--browsers", "firefox", "--clients", "none", "--skills", "none"];
const devDir = (m) => join(m.home, ".autodom", "firefox-dev");
// What Firefox notes about the add-ons of a profile.
const extensionsJson = (signedState, more = {}) => ({ addons: [{ id: "other@x.test", location: "app-profile", active: true, signedState: 2, secret: "SECRET" }, { id: "aswin2kumarforme@gmail.com", location: "app-profile", active: true, signedState, version: "10.2.0", ...more }] });

test("Firefox: the signed file is opened in it, and is gone afterwards; site access is checked", opts, async () => {
  const m = machine({ firefoxes: { Firefox: ini("firefox") } });
  const page = await run(m, ONLY_FIREFOX);
  assert.equal(page.code, 0, page.text);
  assert.equal(page.calls.published.length, 1);
  assert.deepEqual(page.calls.run.map((c) => [c.cmd, c.args]), [["open", ["-a", "/Applications/Firefox.app", page.calls.fetched[0]]]]);
  assert.equal(existsSync(page.calls.fetched[0]), false);
  has(page, "Firefox Release 162.0.2 in /Applications/Firefox.app", "press Add", FIREFOX_XPI_URL, "Access your data for all websites");
  hasNot(page, /API key|credential/i);
  const closed = await run(machine({ apps: ["Firefox"] }), ONLY_FIREFOX, { bridge: (_t, _p, c) => ({ install: { kind: "owned" }, browsers: c.wait.length ? [link("firefox", { install: "temporary", siteAccess: false })] : [] }) });
  assert.equal(closed.code, 2);
  has(closed, "only until Firefox restarts", "It may not use websites");
});

test("Firefox: a signed file that is not right is not opened, and that is a failure", opts, async () => {
  const r = await run(machine({ firefoxes: { Firefox: ini("firefox") } }), ONLY_FIREFOX, { fetched: "it is another add-on" });
  assert.equal(r.code, 1, r.text);
  assert.deepEqual(r.calls.run, []);
  assert.equal(r.calls.wait.length, 0);
  has(r, "✗ Firefox: the signed add-on was not used: it is another add-on");
});

test("Firefox: no signed file. From npm nothing is offered, and what a permanent install needs is said", opts, async () => {
  const r = await run(machine({ firefoxes: { Firefox: ini("firefox") } }), ONLY_FIREFOX, { signed: NO_FILE });
  assert.equal(r.code, 2);
  assert.equal(r.calls.wait.length, 0, "there is nothing to wait for");
  assert.equal(r.calls.select.length, 0);
  has(r, "There is no AutoDOM for Firefox with Mozilla's signature at the moment", "Firefox Release needs that signature", "from a clone", "INSTALL.md");
  has(await run(machine({ firefoxes: { Firefox: ini("firefox") } }), ONLY_FIREFOX, { signed: { state: "unknown" } }), "could not be looked up");
});

test("Firefox: release without a signed file, from a clone: dev only, started or by hand", opts, async () => {
  const m = machine({ clone: true, firefoxes: { Firefox: ini("firefox") } });
  const start = await run(m, ONLY_FIREFOX, { signed: NO_FILE });
  assert.equal(start.code, 0, start.text);
  assert.ok(start.calls.select[0].items.every((i) => /^dev:/.test(i.label)), "nothing else is offered");
  const [c] = start.calls.run;
  assert.deepEqual([c.cmd, c.args, c.options.env], [process.execPath, [join(m.root, "scripts", "dev-firefox.mjs")], { FIREFOX_BIN: "/Applications/Firefox.app/Contents/MacOS/firefox" }]);
  has(start, "removed when that Firefox closes or restarts", "Firefox Release needs that signature");
  const byHand = await run(m, ONLY_FIREFOX, { signed: NO_FILE, pick: [1] });
  assert.deepEqual(byHand.calls.run, []);
  has(byHand, "about:debugging#/runtime/this-firefox", "removed when Firefox restarts");
  assert.equal(existsSync(devDir(m)), false);
});

test("Firefox: the question offers each edition what works there, the recommended way first", opts, async () => {
  for (const [name, signed, want] of [
    ["firefox", SIGNED, ["signed", "dev", "dev"]], ["firefox", NO_FILE, ["dev", "dev"]],
    ["firefox-beta", SIGNED, ["signed", "dev", "dev"]], ["firefox-beta", NO_FILE, ["dev", "dev"]],
    ...["firefox-esr", "firefox-dev", "firefox-nightly"].flatMap((n) => [[n, SIGNED, ["signed", "dev-persistent", "dev", "dev"]], [n, NO_FILE, ["dev-persistent", "dev", "dev"]]]),
  ]) {
    const r = await run(machine({ clone: true, firefoxes: { Firefox: ini(name) } }), ONLY_FIREFOX, { signed, pick: [null] });
    assert.equal(r.code, 130);
    assert.deepEqual(r.calls.select[0].items.map((i) => i.label.split(":")[0]), want, name);
  }
});

test("Firefox: several programs are asked about; one that is too old is named and not offered", opts, async () => {
  const m = machine({ clone: true, firefoxes: { Firefox: ini("firefox"), "Firefox ESR": ini("firefox-esr", "153.9.0"), "Firefox old": ini("firefox", "140.0") } });
  const r = await run(m, ONLY_FIREFOX, { signed: NO_FILE, pick: [1, 0] });
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(r.calls.select[0].items.map((i) => i.label), ["Firefox Release 162.0.2", "Firefox ESR 153.9.0"]);
  has(r, "Firefox Release 140.0 in /Applications/Firefox old.app: too old");
  assert.equal(r.calls.run[0].cmd, "/Applications/Firefox ESR.app/Contents/MacOS/firefox");
});

test("dev-persistent: one folder of its own, opened again with autodom firefox, and taken out again", opts, async () => {
  const m = machine({ clone: true, firefoxes: { "Firefox ESR": ini("firefox-esr", "153.9.0") } });
  const theirs = join(m.appData, "Firefox", "Profiles", "x.default", "prefs.js");
  put(theirs, "// theirs\n");
  put(join(m.appData, "Firefox", "profiles.ini"), "[Profile0]\n");
  const before = all(join(m.appData, "Firefox"));
  const argv = ["--browsers", "firefox", "--firefox-mode", "dev-persistent", "--yes", "--no-wait"];
  const r = await run(m, argv, { isTTY: false, signed: NO_FILE });
  assert.equal(r.code, 2, r.text);
  assert.deepEqual(r.calls.run, [], "without a terminal nothing is started");
  has(r, "new file: ~/.autodom/firefox-dev (a Firefox profile of its own", "./setup.sh --firefox");
  const profile = join(devDir(m), "profile");
  assert.equal(readFileSync(join(profile, "extensions", "aswin2kumarforme@gmail.com.xpi"), "utf8"), "the unsigned add-on");
  assert.deepEqual(readFileSync(join(profile, "user.js"), "utf8").trim().split("\n").sort(), ['user_pref("extensions.autoDisableScopes", 14);', 'user_pref("extensions.startupScanScopes", 1);', 'user_pref("xpinstall.signatures.required", false);']);
  for (const d of [devDir(m), profile]) assert.equal(statSync(d).mode & 0o777, 0o700);
  const id = data(join(devDir(m), "autodom.json")).id;
  assert.equal((await run(m, argv, { isTTY: false, signed: NO_FILE })).code, 2);
  assert.equal(data(join(devDir(m), "autodom.json")).id, id, "a second run renews it");

  const open = await run(m, ["--firefox"], { isTTY: false });
  assert.equal(open.code, 0, open.text);
  assert.deepEqual(open.calls.run.map((c) => [c.cmd, c.args]), [["/Applications/Firefox ESR.app/Contents/MacOS/firefox", ["--profile", profile]]]);

  const ff = (install) => ({ isTTY: false, bridge: () => ({ browsers: [link("firefox", { install, version: "10.2.0", siteAccess: true })] }) });
  put(join(profile, "extensions.json"), extensionsJson(0));
  has(await run(m, ["--status"], ff("installed")), "✓ Firefox: linked, and installed for good: unsigned, in the dev profile");
  has(await run(m, ["--status"], ff("temporary")), "as a temporary add-on");

  const dry = await run(m, ["--uninstall", "--browsers", "firefox", "--dry-run"], { isTTY: false });
  has(dry, "~/.autodom/firefox-dev (deletes the whole folder");
  assert.ok(existsSync(profile));
  assert.equal((await run(m, ["--uninstall", "--browsers", "firefox", "--yes"], { isTTY: false })).code, 0);
  assert.equal(existsSync(devDir(m)), false);
  assert.deepEqual(all(join(m.appData, "Firefox")), before, "the user's profiles are as they were");
  const none = await run(m, ["--firefox"], { isTTY: false });
  assert.equal(none.code, 1);
  has(none, "There is no Firefox profile with AutoDOM", "--firefox-mode dev-persistent");
});

test("dev-persistent: a folder that setup did not make is neither used nor taken away", opts, async () => {
  const m = machine({ clone: true, firefoxes: { "Firefox ESR": ini("firefox-esr") } });
  put(join(devDir(m), "profile", "prefs.js"), "theirs");
  const before = all(devDir(m));
  const r = await run(m, ["--browsers", "firefox", "--firefox-mode", "dev-persistent", "--yes", "--no-wait"], { isTTY: false, signed: NO_FILE });
  assert.equal(r.code, 1, r.text);
  has(r, "setup did not make it");
  await run(m, ["--uninstall", "--all", "--yes"], { isTTY: false });
  assert.equal((await run(m, ["--firefox"], { isTTY: false })).code, 1);
  assert.deepEqual(all(devDir(m)), before);
});

test("dev-persistent: the edition is read again before each start", opts, async () => {
  const firefoxes = { Firefox: ini("firefox-esr") };
  const m = machine({ clone: true, firefoxes });
  await run(m, ["--browsers", "firefox", "--firefox-mode", "dev-persistent", "--yes", "--no-wait"], { isTTY: false, signed: NO_FILE });
  for (const now of [ini("firefox"), ini("firefox-beta"), "nonsense", ini("firefox-esr").replace("esr153", "release")]) {
    firefoxes.Firefox = now;
    const r = await run(m, ["--firefox"], { isTTY: false });
    assert.equal(r.code, 1, r.text);
    assert.deepEqual(r.calls.run, []);
  }
});

test("--firefox-mode: one that does not fit is a usage error that says why, before any change", opts, async () => {
  const esr = { "Firefox ESR": ini("firefox-esr") };
  for (const [m, mode, why] of [
    [machine({ clone: true, firefoxes: { Firefox: ini("firefox") } }), "dev-persistent", /Firefox Release keeps no unsigned add-on/],
    [machine({ clone: true, firefoxes: { Firefox: ini("firefox-beta") } }), "dev-persistent", /Firefox Beta keeps no unsigned add-on/],
    [machine({ clone: true, apps: ["Firefox"] }), "dev-persistent", /not known which edition/],
    [machine({ firefoxes: esr }), "dev-persistent", /clone of the repository/],
    [machine({ firefoxes: esr }), "dev", /clone of the repository/],
    [machine({ clone: true, firefoxes: esr }), "signed", /no signed add-on/],
    [machine({ clone: true, firefoxes: { Firefox: ini("firefox", "140.0") } }), "dev", /140\.0 is too old/],
    [machine({ clone: true, firefoxes: esr }), "sideload", /signed, dev-persistent, dev/],
  ]) {
    const before = all(m.home);
    const r = await run(m, ["--browsers", "firefox", "--firefox-mode", mode, "--yes", "--no-wait"], { isTTY: false, signed: NO_FILE });
    assert.equal(r.code, 3, r.text);
    has(r, why, "Nothing was changed");
    assert.deepEqual(all(m.home), before);
  }
  assert.equal((await run(machine(), ["--browsers", "chrome", "--firefox-mode", "dev", "--yes"], { isTTY: false })).code, 3);
});

test("--browser firefox, the old form, never makes a profile", opts, async () => {
  const m = machine({ clone: true, firefoxes: { "Firefox ESR": ini("firefox-esr") } });
  await run(m, ["--browser", "firefox", "--no-wait"], { isTTY: false, signed: NO_FILE });
  assert.equal(existsSync(devDir(m)), false);
});

test("status says signed or unsigned only when one readable profile has the add-on that is linked", opts, async () => {
  const m = machine({ firefoxes: { Firefox: ini("firefox") } });
  await run(m, ...YES("--browsers", "firefox"));
  const folder = join(m.appData, "Firefox");
  const file = (name) => join(folder, "Profiles", name, "extensions.json");
  const look = async (version = "10.2.0") => {
    const r = await run(m, ["--status"], { isTTY: false, bridge: () => ({ browsers: [link("firefox", { install: "installed", version, siteAccess: true })] }) });
    hasNot(r, /SECRET|other@x\.test/);
    return r;
  };
  const unknown = async (why, version) => assert.match((await look(version)).text, /Whether it is signed is not known/, why);
  await unknown("no profile");
  put(file("a"), extensionsJson(2));
  has(await look(), "installed for good: signed");
  await unknown("another version is linked than the one in the profile", "10.1.0");
  await unknown("an add-on that does not say its version", null);
  put(file("a"), extensionsJson(0));
  has(await look(), "unsigned, in another profile");
  put(file("a"), extensionsJson(null));
  await unknown("Firefox did not look at the signature");
  for (const other of [extensionsJson(2, { location: "app-temporary" }), extensionsJson(2, { active: false })]) {
    put(file("a"), other);
    await unknown("not installed or turned off");
  }
  // One good profile, and another that cannot be read: it may be the one in use.
  put(file("a"), extensionsJson(2));
  for (const bad of ['{"addons": SECRET', { addons: null }, ""]) {
    put(file("b"), bad);
    await unknown("a damaged file in another profile");
  }
  put(file("b"), { addons: [] });
  has(await look(), "installed for good: signed");
  put(file("b"), extensionsJson(0));
  await unknown("two profiles have it");
});

test("status reads the profiles that profiles.ini names, also elsewhere; one that is not there makes it unknown", opts, async () => {
  const m = machine({ firefoxes: { Firefox: ini("firefox") } });
  await run(m, ...YES("--browsers", "firefox"));
  const folder = join(m.appData, "Firefox");
  const status = async () => (await run(m, ["--status"], { isTTY: false, bridge: () => ({ browsers: [link("firefox", { install: "installed", version: "10.2.0", siteAccess: true })] }) })).text;
  const list = (path, relative = 0) => put(join(folder, "profiles.ini"), `[Install1]\nDefault=Profiles/a\n\n[Profile1]\nName=x\nIsRelative=1\nPath=Profiles/a\n\n[Profile0]\nName=y\nIsRelative=${relative}\nPath=${path}\n`);
  put(join(folder, "Profiles", "a", "extensions.json"), { addons: [] });
  const disk = join(m.home, "disk", "firefox");
  put(join(disk, "extensions.json"), extensionsJson(2));
  list(disk);
  assert.match(await status(), /installed for good: signed/);
  put(join(folder, "Profiles", "a", "extensions.json"), extensionsJson(2));
  assert.match(await status(), /signed is not known/, "two");
  list(join(m.home, "gone"));
  assert.match(await status(), /signed is not known/, "the one elsewhere is not there");
  list("../../../disk/firefox", 1);
  assert.match(await status(), /signed is not known/, "relative, outside the folder");
  rmSync(join(disk, "extensions.json"));
  assert.match(await status(), /installed for good: signed/);
  chmodSync(join(folder, "profiles.ini"), 0);
  if (process.getuid() !== 0) assert.match(await status(), /signed is not known/, "the list cannot be read");
});

test("status: a dev profile that Firefox has not written to yet makes signed unknown; one without the add-on does not", opts, async () => {
  const m = machine({ clone: true, firefoxes: { "Firefox ESR": ini("firefox-esr") } });
  await run(m, DEV, { isTTY: false, signed: NO_FILE });
  put(join(m.appData, "Firefox", "Profiles", "a", "extensions.json"), extensionsJson(2));
  const status = async () => (await run(m, ["--status"], { isTTY: false, bridge: () => ({ browsers: [link("firefox", { install: "installed", version: "10.2.0", siteAccess: true })] }) })).text;
  assert.match(await status(), /signed is not known/, "it may be the one in use, in its first second");
  const own = join(devDir(m), "profile", "extensions.json");
  put(own, { addons: [] });
  assert.match(await status(), /installed for good: signed/);
  put(own, extensionsJson(0));
  assert.match(await status(), /signed is not known/, "two");
});

test("the dev profile itself is made for no edition that refuses unsigned add-ons, whoever asks", opts, () => {
  for (const edition of ["release", "beta", "unknown", undefined]) {
    const home = mkdtempSync(join(tmpdir(), "dev-"));
    const ctx = { platform: "darwin", env: {}, root: home, record: openRecord(join(home, ".autodom"), {}), buildFirefox: () => assert.fail("nothing is built") };
    assert.throws(() => makeDevProfile(ctx, { edition, version: "162.0", path: "/x/firefox" }), /keeps no unsigned add-on/, edition);
    assert.deepEqual(readdirSync(home), [], "nothing was written");
  }
});

const DEV = ["--browsers", "firefox", "--firefox-mode", "dev-persistent", "--yes", "--no-wait"];

test("dev-persistent: nothing is written or started through a link", opts, async () => {
  for (const part of ["profile", "profile/extensions", "profile/user.js"]) {
    const m = machine({ clone: true, firefoxes: { "Firefox ESR": ini("firefox-esr") } });
    assert.equal((await run(m, DEV, { isTTY: false, signed: NO_FILE })).code, 2);
    const theirs = join(m.home, "theirs");
    if (part.endsWith(".js")) put(theirs, "theirs");
    else put(join(theirs, "user.js"), "theirs");
    const before = JSON.stringify(part.endsWith(".js") ? readFileSync(theirs, "utf8") : all(theirs));
    rmSync(join(devDir(m), part), { recursive: true });
    symlinkSync(theirs, join(devDir(m), part));
    const again = await run(m, DEV, { isTTY: false, signed: NO_FILE });
    assert.equal(again.code, 1, again.text);
    has(again, "is a link to another place");
    const open = await run(m, ["--firefox"], { isTTY: false });
    assert.equal(open.code, 1);
    assert.deepEqual(open.calls.run, []);
    has(open, "is a link to another place");
    assert.equal(JSON.stringify(part.endsWith(".js") ? readFileSync(theirs, "utf8") : all(theirs)), before, part);
    assert.equal((await run(m, ["--uninstall", "--browsers", "firefox", "--yes"], { isTTY: false })).code, 0);
    assert.ok(existsSync(theirs), "an uninstall takes the link and not what it leads to");
  }
});

test("dev-persistent: a setup that was broken off can go on, and a damaged record leaves the folder and names it", opts, async () => {
  const firefoxes = { "Firefox ESR": ini("firefox-esr") };
  const begun = { id: "x-1", program: "/Applications/Firefox ESR.app", edition: "esr", version: "153.9" };
  for (const left of [null, "", begun]) {
    const m = machine({ clone: true, firefoxes });
    mkdirSync(devDir(m), { recursive: true });
    if (left !== null) put(join(devDir(m), "autodom.json"), left);
    if (left === begun) {
      assert.equal((await run(m, ["--firefox"], { isTTY: false })).code, 1, "not started before it is finished");
      const out = await run(m, ["--uninstall", "--browsers", "firefox", "--yes"], { isTTY: false });
      has(out, "firefox-dev was left: it has AutoDOM's mark");
      assert.ok(existsSync(devDir(m)));
    }
    const r = await run(m, DEV, { isTTY: false, signed: NO_FILE });
    assert.equal(r.code, 2, r.text);
    assert.equal((await run(m, ["--firefox"], { isTTY: false })).code, 0);
  }
  const m = machine({ clone: true, firefoxes });
  await run(m, DEV, { isTTY: false, signed: NO_FILE });
  put(join(m.home, ".autodom", "setup.json"), "{damaged");
  const out = await run(m, ["--uninstall", "--all", "--yes"], { isTTY: false });
  has(out, "firefox-dev was left");
  assert.equal(out.code, 2);
  assert.ok(existsSync(join(devDir(m), "profile", "user.js")));
  assert.equal((await run(m, DEV, { isTTY: false, signed: NO_FILE })).code, 2);
  assert.equal((await run(m, ["--uninstall", "--all", "--yes"], { isTTY: false })).code, 0);
  assert.equal(existsSync(devDir(m)), false);
});

// ─── The move from a clone ───────────────────────────────────

function moving() {
  const m = machine({ apps: ["Google Chrome"] });
  put(join(m.home, ".cursor/mcp.json"), { mcpServers: { autodom: { command: "node", args: [OLD] } } });
  put(join(m.home, ".gemini/settings.json"), { mcpServers: { autodom: { command: "node", args: [OLD, "--port", "9877"] } } });
  return m;
}
const oldServer = (root = "/old/clone") => (_t, _port, c) => ({ install: { kind: "clone", root }, browsers: c.wait.length ? [link("chrome")] : [] });

test("old entries are ticked and changed with a backup; their servers are asked to stop", opts, async () => {
  const m = moving();
  const r = await run(m, [], { bridge: oldServer(), tick: { Browsers: ["Google Chrome"] } });
  assert.equal(r.code, 0, r.text);
  assert.match(r.calls.checkbox[1].items.find((i) => i.label === "Cursor").hint, /old AutoDOM/);
  assert.deepEqual(data(join(m.home, ".cursor/mcp.json")).mcpServers.autodom, { command: "autodom" });
  assert.deepEqual(data(join(m.home, ".gemini/settings.json")).mcpServers, { autodom: { command: "autodom", args: ["--port", "9877"] } });
  assert.equal(readdirSync(join(m.home, ".cursor")).filter((f) => f.includes(".autodom-backup-")).length, 1);
  assert.deepEqual(r.calls.retire, [9876, 9877]);
  has(r, "backup: ~/.cursor/mcp.json.autodom-backup-", "The old AutoDOM server on port 9877 will stop once nothing is using it", "Remove the AutoDOM you loaded from the old folder");
});

test("an old server that does not stop is named with the command for it", opts, async () => {
  for (const [root, lock, want] of [["/old/a b", null, 'stop it: node "/old/a b/server/index.js" --stop'], [null, { serverPath: "/old/share/server/index.js" }, 'node "/old/share/server/index.js" --stop'], [null, null, "run autodom setup again"]]) {
    const r = await run(machine(), ...YES("--clients", "codex").map((x, i) => (i ? { ...x, retired: { ok: false }, lock, bridge: oldServer(root) } : x)));
    has(r, "is still running. Restart your AI tools", want);
  }
});

test("old entries that are not chosen stay, with their server, and are named", opts, async () => {
  const m = moving();
  const before = readFileSync(join(m.home, ".cursor/mcp.json"), "utf8");
  const r = await run(m, [], { bridge: oldServer(), tick: { ...NONE, Browsers: ["Google Chrome"] } });
  assert.deepEqual(r.calls.retire, []);
  assert.equal(readFileSync(join(m.home, ".cursor/mcp.json"), "utf8"), before);
  has(r, "Cursor still starts an old AutoDOM folder", "--clients cursor");
});

test("after a move an old extension that links again is not taken for the new one", opts, async () => {
  const m = machine();
  const clone = join(m.home, "clone", "server");
  put(join(clone, "native-host.js"), "");
  installNativeHost({ serverDir: clone, env: {}, home: m.home, platform: "darwin", browsers: ["chrome"] });
  const old = link("chrome");
  const r = await run(m, ["--browsers", "chrome", "--clients", "none", "--skills", "none"], {
    spawned: true,
    bridge: (t, _p, c) => (c.ensure.length ? { install: { kind: "owned" }, browsers: [...(t > 20000 ? [old] : []), ...(t > 40000 ? [{ ...old, instanceId: "new" }] : [])] } : null),
  });
  assert.equal(r.code, 0, r.text);
  assert.ok(r.clock > 40000);
  // A clone that was deleted has no extension to wait for.
  const n = machine();
  const gone = join(n.home, "gone", "server");
  put(join(gone, "native-host.js"), "");
  installNativeHost({ serverDir: gone, env: {}, home: n.home, platform: "darwin", browsers: ["edge"] });
  rmSync(gone, { recursive: true });
  hasNot(await run(n, ["--browsers", "chrome", "--clients", "none", "--skills", "none"], { spawned: true }), "half a minute", "old folder");
});

// ─── The calls from before 10.1 ──────────────────────────────

test("--browser <id> sets up that browser without a question, with or without a terminal", opts, async () => {
  for (const isTTY of [true, false]) {
    const m = machine({ apps: ["Google Chrome"] });
    const r = await run(m, ["--browser", "chrome", "--no-wait"], { isTTY });
    assert.equal(r.code, 0, r.text);
    assert.deepEqual([r.calls.checkbox, r.calls.confirm], [[], []]);
    assert.ok(existsSync(m.manifest.chrome));
    assert.equal(existsSync(m.manifest.firefox), false);
    assert.equal(r.calls.run.length, 3);
  }
  const f = await run(machine(), ["--browser", "firefox", "--no-wait"], { isTTY: false, signed: NO_FILE });
  assert.equal(f.code, 0);
  assert.equal((await run(machine(), ["--browser", "firefox"], { isTTY: false, signed: NO_FILE })).code, 2);
});

test("--browser none registers every browser that is there and names none", opts, async () => {
  const m = machine();
  mkdirSync(dirname(dirname(m.manifest.edge)), { recursive: true });
  const r = await run(m, ["--browser", "none"], { isTTY: false, bridge: (t, _p, c) => (c.ensure.length ? { install: { kind: "owned" }, browsers: t > 2000 ? [link("edge")] : [] } : null) });
  assert.equal(r.code, 0, r.text);
  assert.ok(existsSync(m.manifest.edge));
  has(r, "✓ Linked: Microsoft Edge", join(m.root, "extension"));
});

test("--browser-dir and --extension-id are registered, and a later setup keeps them", opts, async () => {
  const m = machine();
  const own = join(m.home, "my browser");
  mkdirSync(own);
  const id = "abcdefghijklmnopabcdefghijklmnop";
  const r = await run(m, ["--yes", "--no-wait", "--browsers", "chrome", "--extension-id", id, `--browser-dir=${own}`], { isTTY: false });
  has(r, id, "AUTODOM_ALLOWED_EXTENSION_IDS");
  await run(m, ...YES("--browsers", "edge", "--no-wait"));
  for (const file of [m.manifest.chrome, m.manifest.edge, join(own, "NativeMessagingHosts/com.autodom.bridge.json")]) assert.ok(data(file).allowed_origins.includes(`chrome-extension://${id}/`), file);
  const bad = await run(m, ["--yes", "--no-wait", "--browsers", "none", "--browser-dir", "/nowhere/at/all"], { isTTY: false });
  assert.equal(bad.code, 1);
  has(bad, "'/nowhere/at/all' is no browser folder");
});

// ─── status and uninstall ────────────────────────────────────

test("status shows what is set up and what is broken, changes nothing and starts nothing", opts, async () => {
  const m = machine({ apps: ["Google Chrome", "Firefox"] });
  await run(m, ...YES("--browsers", "chrome,firefox", "--clients", "cursor,codex"));
  mkdirSync(join(m.home, ".gemini"));
  put(join(m.home, ".codeium/windsurf/mcp_config.json"), "{ // mine\n}");
  const before = all(m.home);
  const idle = await run(m, ["--status"], { isTTY: false });
  assert.equal(idle.code, 0, idle.text);
  has(idle, "No server runs on port 9876", "✓ Google Chrome: the helper works. The extension was not checked", "✓ Cursor", "- Gemini CLI: not set up (autodom setup --clients gemini)", "- Windsurf: not set up. ~/.codeium/windsurf/mcp_config.json: line 1 cannot be read");
  hasNot(idle, "Claude Desktop", "Vivaldi");
  put(join(m.home, ".cursor/mcp.json"), { mcpServers: {} });
  const r = await run(m, ["--status"], { bridge: () => ({ browsers: [link("chrome"), link("firefox", { install: "temporary", siteAccess: false })] }) });
  assert.equal(r.code, 2);
  has(r, "✓ Google Chrome: linked", "! Firefox: linked, as a temporary add-on", "! Cursor: AutoDOM is not in its settings", "autodom setup --clients cursor");
  put(join(m.home, ".codex/config.toml"), "a = \n");
  assert.equal((await run(m, ["--status"])).code, 1, "a file with AutoDOM in it that cannot be read is a failure");
  put(join(m.home, ".cursor/mcp.json"), before[join(m.home, ".cursor/mcp.json")]);
  put(join(m.home, ".codex/config.toml"), before[join(m.home, ".codex/config.toml")]);
  assert.deepEqual(all(m.home), before);
  assert.ok(!idle.calls.ensure.length && !r.calls.ensure.length && !idle.calls.published.length);
});

test("status: a browser that is closed or not on this computer is no fault while another one is linked", opts, async () => {
  const m = machine({ apps: ["Google Chrome", "Firefox"] });
  await run(m, ...YES("--browsers", "chrome,edge,firefox"));
  const r = await run(m, ["--status"], { bridge: () => ({ browsers: [link("chrome")] }) });
  assert.equal(r.code, 0, r.text);
  has(r, "✓ Google Chrome: linked", "- Firefox: the helper works, but the add-on is not linked at the moment", "- Not found on this computer, but the helper is registered for it: Microsoft Edge. That does no harm (to take it out: autodom uninstall --browsers edge)");
  hasNot(r, "Start Microsoft Edge", "! ");
  // None is linked: then that is what is wrong.
  const none = await run(m, ["--status"], { bridge: () => ({ browsers: [] }) });
  assert.equal(none.code, 2);
  has(none, "! Google Chrome: the helper works, but the extension is not linked", "! Firefox");
  hasNot(none, "Start Microsoft Edge");
  // A helper that does not start is a fault, whether the browser runs or not.
  assert.equal((await run(m, ["--status"], { bridge: () => ({ browsers: [link("chrome")] }), helper: async () => ({ ok: false }) })).code, 1);
  // Only browsers that are not found: they are named as before.
  const other = machine({ apps: [] });
  await run(other, ...YES("--browsers", "edge"));
  has(await run(other, ["--status"], { bridge: () => ({ browsers: [] }) }), "! Microsoft Edge: the helper works, but the extension is not linked");
});

test("status: a skill file for all projects is not missed in a project, nor the other way round", opts, async () => {
  const m = machine({ tools: [] });
  for (const d of [".claude", ".codex"]) mkdirSync(join(m.home, d));
  const [app, other] = ["app", "other"].map((d) => join(m.home, d));
  for (const d of [app, other]) mkdirSync(join(d, ".git"), { recursive: true });
  await run(m, ["--skills", "claude-code", "--yes"], { isTTY: false });
  const r = await run(m, ["--status"], { isTTY: false, cwd: app });
  assert.equal(r.code, 0, r.text);
  has(r, "✓ Claude Code, skill file: has the skill file");
  hasNot(r, "this project");

  await run(m, ["--skills", "agents", "--scope", "project", "--yes"], { isTTY: false, cwd: app });
  const here = await run(m, ["--status"], { isTTY: false, cwd: app });
  assert.equal(here.code, 0, here.text);
  has(here, "✓ Codex, Gemini CLI, Windsurf, this project, skill file: has the skill file", "- Codex, Gemini CLI, Windsurf: not set up");
  assert.equal((await run(m, ["--status"], { isTTY: false, cwd: other })).code, 0, "nor in another project");

  // One that setup made and that is gone is still missed, where it was made.
  rmSync(join(app, ".agents"), { recursive: true });
  const gone = await run(m, ["--status"], { isTTY: false, cwd: app });
  assert.equal(gone.code, 2);
  has(gone, "! Codex, Gemini CLI, Windsurf, this project, skill file: no skill file");
});

test("uninstall takes out one area and leaves the rest", opts, async () => {
  const m = machine();
  put(join(m.home, ".cursor/mcp.json"), { mcpServers: { git: { command: "git-mcp" } } });
  await run(m, ...YES("--browsers", "chrome,firefox", "--clients", "cursor,codex", "--skills", "claude-code"));
  const before = all(m.home);
  const dry = await run(m, ["--uninstall", "--browsers", "firefox", "--clients", "cursor", "--dry-run"], { isTTY: false });
  assert.equal(dry.code, 0);
  has(dry, "take out of: ~/.cursor/mcp.json", "dry run");
  assert.deepEqual(all(m.home), before);
  const r = await run(m, ["--uninstall", "--browsers", "firefox", "--clients", "cursor", "--yes"], { isTTY: false });
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(data(join(m.home, ".cursor/mcp.json")), { mcpServers: { git: { command: "git-mcp" } } });
  assert.equal(existsSync(m.manifest.firefox), false);
  assert.ok(existsSync(m.manifest.chrome) && existsSync(join(m.home, ".codex/config.toml")));
  assert.equal((await run(m, ["--status"], { isTTY: false })).code, 0, "the rest still works");

  const rest = await run(m, ["--uninstall", "--all", "--yes"], { isTTY: false });
  assert.equal(rest.code, 0, rest.text);
  for (const f of [m.manifest.chrome, join(m.home, ".codex/config.toml"), join(m.home, ".claude/skills")]) assert.equal(existsSync(f), false, f);
  has(rest, "npm uninstall -g @aswincodes/autodom");
  has(await run(m, ["--uninstall", "--all", "--yes"], { isTTY: false }), "nothing that setup added");
});

test("uninstall on a terminal: nothing is ticked before, and it asks once more", opts, async () => {
  const m = machine();
  await run(m, ...YES("--clients", "cursor,codex"));
  const before = all(m.home);
  const none = await run(m, ["--uninstall"]);
  assert.ok(none.calls.checkbox[0].items.every((i) => !i.checked));
  for (const o of [{ tick: { What: ["Cursor"] }, yes: [false] }, { tick: { What: ["Cursor"] }, yes: [null] }, { tick: { What: null } }]) await run(m, ["--uninstall"], o);
  assert.deepEqual(all(m.home), before);
  await run(m, ["--uninstall"], { tick: { What: ["Cursor"] } });
  assert.deepEqual([existsSync(join(m.home, ".cursor/mcp.json")), existsSync(join(m.home, ".codex/config.toml"))], [false, true]);
  assert.equal((await run(m, ["--uninstall"], { isTTY: false })).code, 3);
});

test("uninstall leaves an entry that setup did not write, and says so", opts, async () => {
  const m = machine();
  put(join(m.home, ".cursor/mcp.json"), { mcpServers: { autodom: { command: "autodom" } } });
  const r = await run(m, ["--uninstall", "--all", "--yes"], { isTTY: false });
  assert.equal(r.code, 2);
  has(r, '~/.cursor/mcp.json was left: setup did not add "autodom"');
  assert.ok(data(join(m.home, ".cursor/mcp.json")).mcpServers.autodom);
});

// ─── The command itself ──────────────────────────────────────

// A home of its own, and stand-ins first on PATH for what would open a window or use the clipboard.
function shell() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "cli-")));
  const bin = join(home, "bin");
  const log = join(home, "opened.log");
  for (const name of ["open", "pbcopy", "xdg-open", "wl-copy", "xclip", "explorer", "clip"]) {
    put(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"), AUTODOM_HOME: join(home, ".autodom"), TMPDIR: join(home, "tmp"), PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(":") };
  for (const k of ["AUTODOM_NATIVE_HOST_HOME", "AUTODOM_BROWSER_DIRS", "AUTODOM_APP_DIR"]) delete env[k];
  mkdirSync(join(home, "tmp"));
  return { home, log, env };
}
const CLI = join(REPO, "server", "setup", "cli.js");

test("the command from a clone: set up, look, take out", opts, async () => {
  const s = shell();
  const cli = (...argv) => spawnSync(process.execPath, [CLI, ...argv], { env: s.env, cwd: s.home, encoding: "utf8", timeout: 60000 });
  assert.equal(cli().status, 3);
  assert.equal(cli("--help").status, 0);
  const before = all(s.home);
  const dry = cli("--browsers", "chrome", "--clients", "cursor", "--dry-run", "--port", "19931");
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.deepEqual(all(s.home), before);
  const set = cli("--browsers", "chrome", "--clients", "cursor,codex", "--skills", "agents", "--yes", "--no-wait", "--port", "19931");
  assert.equal(set.status, 2, set.stdout + set.stderr);
  assert.match(set.stdout, /✓ Cursor[\s\S]*✓ Codex/);
  assert.equal(data(join(s.home, ".cursor/mcp.json")).mcpServers.autodom.args[0], join(REPO, "server", "index.js"));
  const look = cli("--status", "--port", "19931");
  assert.equal(look.status, 0, look.stdout + look.stderr);
  assert.match(look.stdout, /Google Chrome: the helper works/, "the real helper was started and answered");
  const gone = cli("--uninstall", "--all", "--yes");
  assert.equal(gone.status, 0, gone.stdout + gone.stderr);
  assert.equal(existsSync(join(s.home, ".cursor/mcp.json")), false);
  assert.equal(existsSync(s.log), false, "nothing was opened");
});

test("the helper is asked as a browser asks it; one that hangs or breaks is no answer", opts, async () => {
  const dir = mkdtempSync(join(tmpdir(), "helper-"));
  const script = (text) => {
    const file = join(mkdtempSync(join(dir, "x-")), "h.sh");
    writeFileSync(file, `#!/bin/sh\n${text}\n`);
    chmodSync(file, 0o755);
    return file;
  };
  const real = await askHelper(script(`exec "${process.execPath}" "${join(REPO, "server", "native-host.js")}"`));
  assert.equal(real.ok, true);
  assert.equal(realpathSync(real.serverDir), realpathSync(join(REPO, "server")));
  assert.equal(await askHelper(script("exit 1")), null);
  assert.equal(await askHelper(script("exec sleep 30"), { timeoutMs: 200 }), null);
  assert.equal(await askHelper(join(dir, "missing")), null);
});

// Python's pty gives the command a real terminal. argv: node, cli.js, then pairs of what to wait for
// and what to type. Prints what was drawn and exits with the command's code.
const PTY = `
import os, pty, select, sys, time
node, cli, *steps = sys.argv[1:]
pid, fd = pty.fork()
if pid == 0:
    os.execve(node, [node, cli, "--browsers", "none", "--skills", "none"], dict(os.environ, TERM="xterm"))
seen, text, end = b"", b"", time.time() + 20
while time.time() < end:
    if not select.select([fd], [], [], 1)[0]: continue
    try: piece = os.read(fd, 4096)
    except OSError: break
    if not piece: break
    seen += piece; text += piece
    if steps and steps[0].encode() in seen:
        time.sleep(0.2)
        os.write(fd, steps[1].encode()); steps, seen = steps[2:], b""
else:
    os.kill(pid, 9)
sys.stdout.buffer.write(text)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]) & 255)
`;
const python = process.platform === "win32" ? 1 : spawnSync("python3", ["-I", "-c", "import pty, os; os.waitstatus_to_exitcode"]).status;

test("in a real terminal: boxes are ticked with the keys, and Ctrl-C stops", { skip: python !== 0 && "needs python3" }, () => {
  const s = shell();
  const run = (...steps) => spawnSync("python3", ["-I", "-c", PTY, process.execPath, CLI, ...steps], { env: { ...s.env, PATH: join(s.home, "bin") + ":" + process.env.PATH }, cwd: s.home, encoding: "utf8", timeout: 40000 });
  const stop = run("Ctrl-C: stop", "\x03");
  assert.equal(stop.status, 130, stop.stdout);
  assert.match(stop.stdout, /Nothing was changed/);
  assert.equal(existsSync(join(s.home, ".autodom")), false);
  // Which clients are on PATH here is not known: all off, then the one that is found by its name.
  const drawn = stop.stdout.split("\n").filter((l) => /\[[ x]\]/.test(l));
  const at = drawn.findIndex((l) => l.includes("Codex"));
  const clear = drawn.some((l) => l.includes("[x]")) ? "aa" : "";
  const r = run("Ctrl-C: stop", `${clear}${"\x1b[B".repeat(at)} \r`, "Go on?", "y");
  assert.match(r.stdout, /AI tools that may use the browser: Codex/);
  assert.match(readFileSync(join(s.home, ".codex/config.toml"), "utf8"), /\[mcp_servers\.autodom\]/);
  assert.deepEqual(readdirSync(s.home).filter((f) => f.startsWith(".")).sort(), [".autodom", ".codex"]);
  assert.equal(existsSync(s.log), false);
});

test("when Claude Code's skill file is somebody else's, Cursor gets one of its own", opts, async () => {
  const m = machine();
  const project = join(m.home, "app");
  mkdirSync(join(project, ".git"), { recursive: true });
  put(join(project, ".claude/skills/autodom/SKILL.md"), "mine");
  const r = await run(m, ["--skills", "claude-code,cursor", "--scope", "project", "--yes"], { isTTY: false, cwd: project });
  assert.equal(r.code, 2);
  assert.equal(readFileSync(join(project, ".claude/skills/autodom/SKILL.md"), "utf8"), "mine");
  assert.ok(existsSync(join(project, ".cursor/skills/autodom/SKILL.md")));
});

// ─── After the first review ──────────────────────────────────

test("an old entry of another name: asked about by itself, not ticked, left with --yes", opts, async () => {
  const m = machine();
  const file = join(m.home, ".cursor/mcp.json");
  const before = { mcpServers: { "autodom-dev": { command: "node", args: [OLD, "--port", "9877"] } } };
  put(file, before);
  const yes = await run(m, ...YES("--clients", "cursor"));
  assert.equal(yes.code, 0, yes.text);
  assert.deepEqual(data(file).mcpServers["autodom-dev"], before.mcpServers["autodom-dev"]);
  has(yes, '"autodom-dev" in ~/.cursor/mcp.json starts the AutoDOM of another folder. It is left as it is');
  put(file, before);
  const asked = await run(m, [], { tick: { ...NONE, AI: ["Cursor"] }, yes: [true, true], bridge: oldServer() });
  assert.equal(asked.calls.checkbox[1].items.find((i) => i.label === "Cursor").checked, false);
  assert.match(asked.calls.checkbox[1].items.find((i) => i.label === "Cursor").hint, /autodom-dev/);
  assert.match(asked.calls.confirm[0], /"autodom-dev".*Let it start this one\?/);
  assert.deepEqual(data(file).mcpServers, { "autodom-dev": { command: "autodom", args: ["--port", "9877"] } });
  assert.deepEqual(asked.calls.retire, [9876, 9877]);
});

test("a setup that selects no AI tool does not ask an old server to stop", opts, async () => {
  const r = await run(machine(), ...YES("--browsers", "chrome", "--no-wait").map((x, i) => (i ? { ...x, bridge: oldServer() } : x)));
  assert.deepEqual(r.calls.retire, []);
  hasNot(r, "asked to stop");
});

test("a damaged setup.json is mentioned by setup, status and uninstall", opts, async () => {
  const m = machine();
  const file = join(m.home, ".autodom/setup.json");
  for (const argv of [["--status"], ["--uninstall", "--all", "--yes"], ["--clients", "codex", "--yes"]]) {
    put(file, "{ damaged");
    has(await run(m, argv, { isTTY: false }), "~/.autodom/setup.json cannot be read");
  }
});

test("when the AutoDOM folder was just made, that is what it says", opts, async () => {
  const m = machine();
  const env = { AUTODOM_JUST_COPIED: m.root };
  for (const [argv, o] of [[[], { isTTY: false }], [[], { tick: NONE }], [[], { tick: { Browsers: null } }], [["--clients", "codex", "--browsers", "none", "--skills", "none"], { yes: [false] }]]) {
    const r = await run(m, argv, { ...o, env });
    has(r, /Nothing else was changed: AutoDOM was copied to .*AutoDOM/);
    hasNot(r, "Nothing was changed.");
  }
});

test("the home folder is shown as ~, also through a link and with a double slash", opts, async () => {
  const m = machine();
  const link = `${m.home}-link`;
  symlinkSync(m.home, link);
  for (const home of [link, m.home.replace("/setup-", "//setup-"), `${m.home}/`]) {
    const r = await run(m, ["--clients", "cursor", "--browsers", "chrome", "--dry-run"], { isTTY: false, home });
    has(r, "new file: ~/.cursor/mcp.json");
    hasNot(r, m.home);
  }
});

test("a skill file is named as one, and a failure with its snippet is printed once", opts, async () => {
  const m = machine();
  put(join(m.home, ".codex/config.toml"), "a = \n");
  const r = await run(m, ...YES("--clients", "claude-code,codex", "--skills", "claude-code"));
  has(r, "✓ Claude Code: starts AutoDOM", "✓ Claude Code, skill file: has the skill file");
  assert.equal(r.text.split("[mcp_servers.autodom]").length, 2, r.text);
  const dry = await run(m, ["--clients", "codex", "--dry-run"], { isTTY: false });
  assert.equal(dry.text.split("[mcp_servers.autodom]").length, 2, "a dry run has no result: it says it itself");
});

test("uninstall leaves an entry that was there before setup, and names the backups", opts, async () => {
  const m = machine();
  const file = join(m.home, ".cursor/mcp.json");
  put(file, { mcpServers: { autodom: { command: "node", args: [OLD] } } });
  put(join(m.home, ".gemini/settings.json"), { theme: "x" });
  await run(m, ...YES("--clients", "cursor,gemini"));
  const r = await run(m, ["--uninstall", "--all", "--yes"], { isTTY: false });
  assert.equal(r.code, 2);
  has(r, /Cursor: ~\/\.cursor\/mcp\.json was left: "autodom" was there before setup.*How it was: ~\/\.cursor\/mcp\.json\.autodom-backup-/, /Gemini CLI: taken out \(backup: ~\/\.gemini\/settings\.json\.autodom-backup-/);
  assert.deepEqual(data(file).mcpServers.autodom, { command: "autodom" });
});

test("the summary says what an old entry will start, without the values of its options", opts, async () => {
  const m = machine();
  put(join(m.home, ".cursor/mcp.json"), { mcpServers: { autodom: { command: "node", args: [OLD, "--token", "ghp_secret", "--port", "9877"] } } });
  const r = await run(m, ["--clients", "cursor", "--dry-run"], { isTTY: false });
  has(r, '"autodom": from the AutoDOM in /src/autodom-extension to the command autodom, keeps --token, port 9877, 1 more argument');
  hasNot(r, "ghp_");
});

test("an entry started through a shell: not ticked, named, never shown", opts, async () => {
  const m = machine();
  const file = join(m.home, ".cursor/mcp.json");
  put(file, { mcpServers: { autodom: { command: "bash", args: ["-lc", `TOKEN=ghp_secret node ${OLD}`] }, "autodom-dev": { command: "env", args: ["T=ghp_secret", "node", OLD] } } });
  const before = all(dirname(file));
  for (const [argv, o] of [[["--clients", "cursor", "--yes"], { isTTY: false }], [["--clients", "cursor", "--dry-run"], { isTTY: false }], [["--status"], {}], [["--uninstall", "--all", "--yes"], {}], [[], { tick: { ...NONE, AI: ["Cursor"] } }]]) {
    const r = await run(m, argv, o);
    assert.ok(!JSON.stringify([r.text, r.calls]).includes("ghp_"), r.text);
    hasNot(r, "starts AutoDOM\n", "/src/autodom");
    if (argv[0] !== "--uninstall") has(r, "in a way setup does not change");
    if (!argv.includes("--dry-run")) assert.equal(r.code, 2, r.text);
    assert.deepEqual(r.calls.confirm, []);
    if (!argv.length) assert.equal(r.calls.checkbox[1].items.find((i) => i.label === "Cursor").checked, false);
  }
  assert.deepEqual(all(dirname(file)), before);
});

test("on Windows a clone's hint can be run as it is", opts, async () => {
  const m = machine({ clone: true });
  m.platform = "win32";
  const r = await run(m, [], { isTTY: false });
  has(r, "powershell -ExecutionPolicy Bypass -File .\\setup.ps1 --browsers chrome,firefox");
});

test("the skill list says why Cursor has none for all projects", opts, async () => {
  const m = machine();
  mkdirSync(join(m.home, ".cursor"));
  const r = await run(m, [], { tick: NONE });
  assert.match(r.calls.checkbox[2].items.find((i) => i.label === "Cursor").hint, /only for one project/);
});
