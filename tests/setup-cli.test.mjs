// `autodom setup` (server/setup/cli.js) with every outside effect faked: io collects the lines,
// run records the commands instead of running them, status and the clock are scripted. The app
// folder, the helper's home and the browser folders are fresh temporary folders, so nothing here
// opens a window, writes the clipboard, touches the real home folder, a real browser's
// NativeMessagingHosts folder or the Windows registry, or uses a port.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { installNativeHost } from "../server/native-host-install.js";
import { addonPublished, runSetup } from "../server/setup/cli.js";
import { FIREFOX_ADDON_API, FIREFOX_ADDON_URL } from "../server/setup/platform.js";

// On Windows the helper is registered in one manifest file whatever the browser folders say.
const opts = { skip: process.platform === "win32" };
const PAGE = "chrome://extensions";

// registered: a helper registration exists before setup runs. true: for <app>/server, as the npm
// postinstall writes it; "clone": for another server folder, as setup.sh in a clone writes it.
// state: { file, data } written into the data folder (AUTODOM_HOME), as the bridge saves it.
function sandbox(t, { installed = true, browserDirs = 2, apps = [], registered = false, state = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), "autodom-setup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = join(root, "AutoDOM");
  mkdirSync(join(app, "server"), { recursive: true });
  writeFileSync(join(app, "server", "native-host.js"), "// stand-in\n");
  if (installed) {
    mkdirSync(join(app, "extension"), { recursive: true });
    writeFileSync(join(app, "extension", "manifest.json"), "{}\n");
  }
  const dirs = [];
  for (let i = 0; i < browserDirs; i++) {
    dirs.push(join(root, `browser-${i}`));
    mkdirSync(dirs[i], { recursive: true });
  }
  const env = {
    ...process.env,
    AUTODOM_APP_DIR: app,
    AUTODOM_HOME: join(root, "data"),
    AUTODOM_NATIVE_HOST_HOME: join(root, "host"),
    AUTODOM_BROWSER_DIRS: dirs.join(delimiter),
  };
  if (registered === "clone" || registered === "deleted clone") {
    const clone = join(root, "clone", "server");
    mkdirSync(clone, { recursive: true });
    writeFileSync(join(clone, "native-host.js"), "// stand-in clone\n");
    installNativeHost({ serverDir: clone, env });
    if (registered === "deleted clone") rmSync(join(clone, "native-host.js"));
  } else if (registered) {
    installNativeHost({ serverDir: join(app, "server"), env });
  }
  if (state) {
    mkdirSync(env.AUTODOM_HOME, { recursive: true });
    writeFileSync(join(env.AUTODOM_HOME, state.file), JSON.stringify(state.data));
  }
  const appSet = new Set(apps.map((a) => `/Applications/${a}.app`));
  return { root, app, ext: join(app, "extension"), env, exists: (p) => appSet.has(p) };
}

// Fake IDE config functions (server/setup/ide-configs.js): findOldEntries answers `entries` and
// `unreadable`; rewriteEntry records the entry and returns a backup path, or throws `fail(entry)`
// when that gives a message. Nothing reads or writes a real config file.
function fakeIde({ entries = [], unreadable = [], fail = () => null } = {}) {
  const calls = { locations: [], find: [], rewrite: [] };
  const locations = [{ tool: "Codex", file: "/nowhere/config.toml", format: "toml-codex" }];
  return {
    calls,
    configLocations: (o) => {
      calls.locations.push(o);
      return locations;
    },
    findOldEntries: (o) => {
      calls.find.push(o);
      return { entries, unreadable };
    },
    rewriteEntry: (entry, o) => {
      calls.rewrite.push({ entry, o });
      const message = fail(entry);
      if (message) throw new Error(message);
      return { backup: `${entry.file}.autodom-backup-20261219-101500` };
    },
  };
}

// An old entry as findOldEntries reports it, in a file under the sandbox's home folder.
function oldEntry(sb, tool, rel) {
  return {
    tool,
    file: join(sb.root, ...rel.split("/")),
    format: "json-mcpServers",
    name: "autodom",
    scope: null,
    oldCommand: "node",
    oldArgs: [join(sb.root, "clone", "server", "index.js")],
    port: null,
  };
}

// A setup run with fakes. statuses: what status() answers, in turn; the last one repeats. Or a
// function of the fake clock. bridge: what ensureBridge() resolves to. probe: the answer to the
// first status() question, asked right after the helper is claimed for an old bridge (an owned
// bridge by default); it is recorded in calls.probe, so calls.status holds only the wait's
// questions. probes: the first answer for other ports (an old entry's own port), also recorded in
// calls.probe. answers: what io.ask answers, in turn (else always `answer`). ide, retire,
// readLock: the fakes for those injectables (retired may be a function of the port).
async function setup(
  sb,
  {
    argv = [],
    runResult = true,
    statuses = [[]],
    isTTY = true,
    answer = "",
    answers = null,
    bridge = { ok: true, spawned: false },
    platform = "darwin",
    probe = { browsers: [], install: { kind: "owned", root: sb.app } },
    probes = {},
    ide = fakeIde(),
    retired = { ok: true, pid: 1 },
    lock = null,
    published = true,
    onPage = "10.0.1",
  } = {},
) {
  let clock = 0;
  const calls = { run: [], ask: [], ensure: [], status: [], probe: [], retire: [], readLock: [], published: [], sleep: 0 };
  const lines = [];
  const io = {
    isTTY,
    log: (line) => lines.push(line),
    ask: async (q) => {
      calls.ask.push(q);
      return answers ? answers.shift() : answer;
    },
  };
  let i = 0;
  let probed = false;
  const probedPorts = new Set();
  const code = await runSetup({
    ideConfigs: ide,
    isPublished: async (url) => {
      calls.published.push(url);
      return { published, version: onPage };
    },
    retire: async (port) => {
      calls.retire.push(port);
      return typeof retired === "function" ? retired(port) : retired;
    },
    readLock: async (port) => {
      calls.readLock.push(port);
      return lock;
    },
    argv,
    env: sb.env,
    platform,
    home: sb.root,
    exists: sb.exists,
    has: () => false,
    io,
    run: async (cmd, args, options = {}) => {
      calls.run.push({ cmd, args, options });
      return runResult;
    },
    sleep: async (ms) => {
      calls.sleep++;
      clock += ms;
    },
    now: () => clock,
    ensureBridge: async (port) => {
      calls.ensure.push(port);
      return bridge;
    },
    status: async (port) => {
      if (!probed) {
        probed = true;
        calls.probe.push(port);
        return probe;
      }
      if (Object.hasOwn(probes, port) && !probedPorts.has(port)) {
        probedPorts.add(port);
        calls.probe.push(port);
        return probes[port];
      }
      calls.status.push(port);
      const s = typeof statuses === "function" ? statuses(clock) : statuses[Math.min(i++, statuses.length - 1)];
      return s === null ? null : { browsers: s };
    },
  });
  return { code, lines, calls, clock };
}

function assertInOrder(lines, expected) {
  let at = 0;
  for (const want of expected) {
    const found = lines.indexOf(want, at);
    assert.ok(found >= 0, `missing (in order) ${JSON.stringify(want)}\n--- got:\n${lines.join("\n")}`);
    at = found + 1;
  }
}

const pageOpened = (calls) => calls.run.filter((c) => c.args.includes(PAGE));

test("the happy path prints the steps and the link", opts, async (t) => {
  const sb = sandbox(t, { apps: ["Google Chrome"] });
  const { code, lines, calls } = await setup(sb, { statuses: [[], [{ instanceId: "c1", label: "Chrome" }]] });
  assert.equal(code, 0);
  assertInOrder(lines, [
    "AutoDOM setup",
    "  ✓ Installed to ~/AutoDOM",
    "  ✓ Helper registered for 2 browsers",
    "  ✓ Folder opened, path copied",
    "  ✓ Google Chrome extensions page opened",
    "",
    "  1. Turn on Developer mode (top right)",
    '  2. Drag the highlighted "extension" folder onto the page',
    `     (or press Load unpacked and paste: ${sb.ext})`,
    "",
    "  Waiting for the extension…",
    "  ✓ Linked: Chrome. You're done.",
  ]);
  assert.deepEqual(calls.run[0], { cmd: "open", args: ["-R", sb.ext], options: {} });
  assert.deepEqual(calls.run[1], { cmd: "pbcopy", args: [], options: { input: sb.ext } });
  assert.deepEqual(pageOpened(calls).map((c) => c.args), [["-a", "Google Chrome", PAGE]]);
  assert.deepEqual(calls.ensure, [9876]);
  assert.ok(calls.status.every((p) => p === 9876));
});

test("a browser that was already linked does not end the wait", opts, async (t) => {
  const sb = sandbox(t, { apps: ["Google Chrome"] });
  const chrome = { instanceId: "c1", label: "Chrome" };
  const { code, lines, calls } = await setup(sb, {
    statuses: [[chrome], [chrome], [chrome], [chrome, { instanceId: "u1", label: "Ulaa" }]],
  });
  assert.equal(code, 0);
  assert.ok(lines.includes("  ✓ Linked: Ulaa. You're done."), lines.join("\n"));
  assert.ok(!lines.some((l) => l.includes("Linked: Chrome")));
  assert.equal(calls.status.length, 4);
  assert.equal(calls.sleep, 3);
});

// The bridge was just started, so the first status is empty: an extension that was already
// installed reconnects within its 30 s alarm and must not count as the new one. "Already
// installed" is known from the bridge's saved browser state, or a helper registration for another
// server folder (a clone); the registration npm's postinstall wrote for this app does not count.
for (const [name, earlier] of [
  ["a saved browser state", { state: { file: "active-browser-19921.json", data: { instanceId: null, lastActive: "old" } } }],
  ["an earlier clone registration makes setup wait for old extensions", { registered: "clone" }],
]) {
  test(`an extension that was already installed does not end the wait after a cold start: ${name}`, opts, async (t) => {
    const sb = sandbox(t, { apps: ["Google Chrome"], ...earlier });
    const old = { instanceId: "old", label: "Chrome" };
    const { code, lines } = await setup(sb, {
      argv: ["--port", "19921"],
      bridge: { ok: true, spawned: true },
      statuses: (clock) => (clock < 5000 ? null : clock < 40000 ? [old] : [old, { instanceId: "new", label: "Ulaa" }]),
    });
    assert.equal(code, 0, lines.join("\n"));
    assert.ok(lines.includes("  ✓ Linked: Ulaa. You're done."), lines.join("\n"));
    assert.ok(!lines.some((l) => l.includes("Linked: Chrome")));
    // Nothing extra is printed while the baseline settles.
    assert.equal(lines[lines.indexOf("  Waiting for the extension…") + 1], "  ✓ Linked: Ulaa. You're done.");
  });
}

test("a fresh machine does not wait 35 seconds", opts, async (t) => {
  // Right after `npm install -g @aswincodes/autodom`: the postinstall registered the helper for this app's
  // server, and that does not count. A state file for another port does not count either.
  const sb = sandbox(t, {
    apps: ["Google Chrome"],
    registered: true,
    state: { file: "active-browser.json", data: { instanceId: "x", lastActive: "x" } },
  });
  const { code, lines, clock } = await setup(sb, {
    argv: ["--port", "19921"],
    bridge: { ok: true, spawned: true },
    statuses: [[], [], [{ instanceId: "n1", label: "Chrome" }]],
  });
  assert.equal(code, 0, lines.join("\n"));
  assert.ok(lines.includes("  ✓ Linked: Chrome. You're done."), lines.join("\n"));
  assert.ok(clock < 35000, `the fake clock reached ${clock} ms`);
});

test("a registration for a deleted clone does not make setup wait", opts, async (t) => {
  // The clone that registered the helper was deleted: its native-host.js is gone, so no
  // extension can be served from it, and a fresh link must end the wait at once.
  const sb = sandbox(t, { apps: ["Google Chrome"], registered: "deleted clone" });
  const { code, lines, clock } = await setup(sb, {
    argv: ["--port", "19921"],
    bridge: { ok: true, spawned: true },
    statuses: [[], [], [{ instanceId: "n1", label: "Chrome" }]],
  });
  assert.equal(code, 0, lines.join("\n"));
  assert.ok(lines.includes("  ✓ Linked: Chrome. You're done."), lines.join("\n"));
  assert.ok(clock < 35000, `the fake clock reached ${clock} ms`);
});

test("a legacy placeholder never ends the wait", opts, async (t) => {
  const sb = sandbox(t, { apps: ["Google Chrome"] });
  const { code, lines } = await setup(sb, {
    statuses: [[], [{ instanceId: "legacy", label: "Browser" }], [{ instanceId: "real", label: "Ulaa" }]],
  });
  assert.equal(code, 0, lines.join("\n"));
  assert.ok(lines.includes("  ✓ Linked: Ulaa. You're done."), lines.join("\n"));
  assert.ok(!lines.some((l) => l.includes("Linked: Browser")));
});

test("a link with a generic label is named after the browser that was picked", opts, async (t) => {
  // Ulaa reports no brand of its own, so the bridge lists it as "Browser".
  const sb = sandbox(t, { apps: ["Ulaa"] });
  const { code, lines } = await setup(sb, { statuses: [[], [{ instanceId: "u1", label: "Browser" }]] });
  assert.equal(code, 0, lines.join("\n"));
  assert.ok(lines.includes("  ✓ Ulaa extensions page opened"), lines.join("\n"));
  assert.ok(lines.includes("  ✓ Linked: Ulaa. You're done."), lines.join("\n"));

  // No browser picked: the bridge's label is all there is.
  const none = await setup(sb, { argv: ["--browser", "none"], statuses: [[], [{ instanceId: "u2", label: "Browser 2" }]] });
  assert.ok(none.lines.includes("  ✓ Linked: Browser 2. You're done."), none.lines.join("\n"));
});

test("a re-add in the same browser is noticed", opts, async (t) => {
  const sb = sandbox(t, { apps: ["Google Chrome"] });
  const { code, lines } = await setup(sb, {
    statuses: [[{ instanceId: "a", label: "Chrome" }], [{ instanceId: "a", label: "Chrome" }], [{ instanceId: "b", label: "Chrome" }]],
  });
  assert.equal(code, 0, lines.join("\n"));
  assert.ok(lines.includes("  ✓ Linked: Chrome. You're done."), lines.join("\n"));
});

test("a bridge that cannot start is named in the checklist", opts, async (t) => {
  const sb = sandbox(t, { apps: ["Google Chrome"] });
  const { code, lines } = await setup(sb, { argv: ["--port", "19921"], bridge: { ok: false, spawned: false }, statuses: [[]] });
  assert.equal(code, 2);
  assertInOrder(lines, [
    "  The extension has not linked yet. Check:",
    "   - AutoDOM could not start its bridge on port 19921; another program may be using it",
    '  Run "autodom setup" again at any time.',
  ]);
});

test("on Windows the folder path reaches clip as UTF-16 with a byte-order mark", opts, async (t) => {
  const sb = sandbox(t);
  const { calls } = await setup(sb, { argv: ["--no-wait"], platform: "win32" });
  const clip = calls.run.find((c) => c.cmd === "clip");
  assert.ok(Buffer.isBuffer(clip.options.input), JSON.stringify(clip));
  assert.equal(clip.options.input.toString("utf16le"), `﻿${sb.ext}`);
});

test("on Windows explorer is started detached with its arguments passed verbatim", opts, async (t) => {
  const sb = sandbox(t);
  const { calls } = await setup(sb, { argv: ["--no-wait"], platform: "win32" });
  const explorer = calls.run.find((c) => c.cmd === "explorer");
  assert.deepEqual(explorer, { cmd: "explorer", args: [`/select,"${sb.ext}"`], options: { detached: true, verbatim: true } });
});

test("nothing can be opened", opts, async (t) => {
  const sb = sandbox(t, { browserDirs: 0 });
  const { code, lines, calls } = await setup(sb, { argv: ["--no-wait"], runResult: false });
  assert.equal(code, 0);
  assertInOrder(lines, [
    "AutoDOM setup",
    "  ✓ Installed to ~/AutoDOM",
    "  ! No browser found to register the helper for",
    `  Open this page in your browser: ${PAGE}`,
    "  1. Turn on Developer mode (top right)",
    '  2. Drag the highlighted "extension" folder onto the page',
    `     (or press Load unpacked and paste: ${sb.ext})`,
  ]);
  assert.ok(!lines.some((l) => /Folder opened|Path copied/.test(l)), lines.join("\n"));
  assert.ok(!lines.some((l) => l.includes("Waiting")));
  assert.deepEqual(calls.ensure, []);
  assert.deepEqual(calls.status, []);
});

test("several browsers without a terminal", opts, async (t) => {
  const sb = sandbox(t, { apps: ["Google Chrome", "Ulaa"] });
  const { code, lines, calls } = await setup(sb, { argv: ["--no-wait"], isTTY: false });
  assert.equal(code, 0);
  assert.deepEqual(pageOpened(calls), []);
  assert.deepEqual(calls.ask, []);
  assert.ok(lines.includes(`  Open this page in your browser: ${PAGE}`), lines.join("\n"));
});

test("several browsers on a terminal: the answer picks one, an empty answer none", opts, async (t) => {
  const sb = sandbox(t, { apps: ["Google Chrome", "Ulaa"] });
  const picked = await setup(sb, { argv: ["--no-wait"], answer: "2" });
  assert.deepEqual(picked.calls.ask, ["  Which browser? [1] Google Chrome  [2] Ulaa "]);
  assert.deepEqual(pageOpened(picked.calls).map((c) => c.args), [["-a", "Ulaa", PAGE]]);
  assert.ok(picked.lines.includes("  ✓ Ulaa extensions page opened"));

  for (const answer of ["", "7", "chrome"]) {
    const none = await setup(sb, { argv: ["--no-wait"], answer });
    assert.equal(none.calls.ask.length, 1);
    assert.deepEqual(pageOpened(none.calls), [], `answer ${JSON.stringify(answer)}`);
    assert.ok(none.lines.includes(`  Open this page in your browser: ${PAGE}`));
  }
});

test("--browser picks without asking", opts, async (t) => {
  const sb = sandbox(t, { apps: ["Google Chrome", "Ulaa"] });
  const { code, lines, calls } = await setup(sb, { argv: ["--browser", "ulaa", "--no-wait"] });
  assert.equal(code, 0);
  assert.deepEqual(calls.ask, []);
  assert.deepEqual(pageOpened(calls).map((c) => c.args), [["-a", "Ulaa", PAGE]]);
  assert.ok(lines.includes("  ✓ Ulaa extensions page opened"));

  const none = await setup(sb, { argv: ["--browser", "none", "--no-wait"] });
  assert.deepEqual(none.calls.ask, []);
  assert.deepEqual(pageOpened(none.calls), []);
  assert.ok(none.lines.includes(`  Open this page in your browser: ${PAGE}`));
});

test("no link in time", opts, async (t) => {
  const sb = sandbox(t, { apps: ["Google Chrome"] });
  const { code, lines, clock } = await setup(sb, { argv: ["--port", "19921"], statuses: [[]] });
  assert.equal(code, 2);
  assertInOrder(lines, [
    "  Waiting for the extension…",
    "  The extension has not linked yet. Check:",
    '   - Developer mode is on, and the "extension" folder from ~/AutoDOM is the one you added',
    '   - the AutoDOM popup: "Set up AutoDOM" means the browser needs a restart to see the helper',
    '  Run "autodom setup" again at any time.',
  ]);
  assert.ok(!lines.some((l) => l.includes("Linked:") || l.includes("could not start")));
  assert.equal(clock, 110000);

  // With an earlier clone registration, an unanswered first status settles for 35 s first, and
  // the 110 s start after that. Without one, there is no settle.
  const cloned = sandbox(t, { apps: ["Google Chrome"], registered: "clone" });
  const late = await setup(cloned, { statuses: [null, []] });
  assert.equal(late.code, 2);
  assert.equal(late.clock, 35000 + 110000);
  const fresh = await setup(sandbox(t, { apps: ["Google Chrome"], registered: true }), { statuses: [null, []] });
  assert.equal(fresh.code, 2);
  assert.equal(fresh.clock, 110000);
});

test("not installed", opts, async (t) => {
  const sb = sandbox(t, { installed: false, apps: ["Google Chrome"] });
  const { code, lines, calls } = await setup(sb);
  assert.equal(code, 1);
  assert.deepEqual(lines, [
    "AutoDOM setup",
    "  ✗ AutoDOM is not installed in ~/AutoDOM. Run: npm install -g @aswincodes/autodom",
  ]);
  assert.deepEqual(calls.run, []);
});

test("commands get argument arrays", opts, async (t) => {
  const sb = sandbox(t, { apps: ["Google Chrome", "Ulaa"] });
  const { calls } = await setup(sb, {
    argv: ["--browser", "chrome"],
    statuses: [[], [{ instanceId: "c1", label: "Chrome" }]],
  });
  assert.ok(calls.run.length >= 3, JSON.stringify(calls.run));
  for (const { cmd, args } of calls.run) {
    assert.ok(Array.isArray(args), `${cmd}: args is not an array`);
    assert.ok(!/\s/.test(cmd), `${cmd}: the command name has a space`);
    const whole = [cmd, ...args].join(" ");
    for (const a of args) assert.notEqual(a, whole, `${cmd}: an argument holds the whole command line`);
  }
});

// ─── The move from a clone or share bundle ───────────────────

const NO_WAIT = ["--no-wait", "--browser", "none"];
const OLD_STEP_2 = '  2. Drag the highlighted "extension" folder onto the page';
const MOVE_STEP_2 = '  2. Remove the AutoDOM you loaded from the old folder, then drag the highlighted "extension" folder onto the page';
const COMPANY = "     (An AutoDOM installed by your company stays as it is.)";
const RETIRED = "  ✓ The old AutoDOM bridge will stop once nothing is using it";
const STILL_RUNNING = "  ! The old AutoDOM bridge is still running.";

test("old IDE entries are offered one by one", opts, async (t) => {
  const sb = sandbox(t);
  const desktop = oldEntry(sb, "Claude Desktop", "Library/Application Support/Claude/claude_desktop_config.json");
  const cursor = oldEntry(sb, "Cursor", ".cursor/mcp.json");
  const ide = fakeIde({ entries: [desktop, cursor] });
  const { code, lines, calls } = await setup(sb, { argv: NO_WAIT, ide, answers: ["", "n"] });
  assert.equal(code, 0);
  assert.deepEqual(calls.ask, [
    "  Use autodom in Claude Desktop (~/Library/Application Support/Claude/claude_desktop_config.json)? [Y/n] ",
    "  Use autodom in Cursor (~/.cursor/mcp.json)? [Y/n] ",
  ]);
  assert.deepEqual(ide.calls.rewrite, [{ entry: desktop, o: { platform: "darwin" } }]);
  assert.deepEqual(ide.calls.locations, [{ platform: "darwin", home: sb.root, env: sb.env }]);
  assert.equal(ide.calls.find.length, 1);
  assert.equal(ide.calls.find[0].appDir, sb.app);
  assertInOrder(lines, [
    "  ✓ Helper registered for 2 browsers",
    "  Found AutoDOM in 2 tool settings that point at an old folder:",
    "  ✓ Claude Desktop now uses autodom (backup: ~/Library/Application Support/Claude/claude_desktop_config.json.autodom-backup-20261219-101500)",
    "  - Cursor left as it is",
    "  Restart those tools to use the new setting.",
    "  ✓ Folder opened, path copied",
  ]);
  assert.ok(lines.some((l) => l.startsWith("  ✓ Claude Desktop now uses autodom (backup: ")));
});

test("a closed prompt (Ctrl-C, Ctrl-D) stops setup: exit 130 and nothing more is changed", opts, async (t) => {
  const sb = sandbox(t, { apps: ["Google Chrome"] });
  const ide = fakeIde({
    entries: [oldEntry(sb, "Claude Desktop", "Library/Application Support/Claude/claude_desktop_config.json"), oldEntry(sb, "Cursor", ".cursor/mcp.json")],
    unreadable: [{ tool: "Codex", file: join(sb.root, ".codex", "config.toml"), error: "bad" }],
  });
  const { code, lines, calls } = await setup(sb, {
    ide,
    answers: [null, "y"],
    probe: { browsers: [], install: { kind: "clone", root: join(sb.root, "clone") } },
    statuses: [[], [{ instanceId: "c1", label: "Chrome" }]],
  });
  assert.equal(code, 130);
  assert.deepEqual(ide.calls.rewrite, []);
  assert.equal(calls.ask.length, 1);
  assert.deepEqual(calls.retire, [], "no retire");
  assert.deepEqual(calls.run, [], "no folder reveal, clipboard or browser page");
  assert.deepEqual(calls.ensure, [], "no wait");
  assert.deepEqual(calls.status, [], "no wait");
  assert.equal(lines.at(-1), "  - Cursor left as it is", lines.join("\n"));
  assertInOrder(lines, ["  - Claude Desktop left as it is", "  - Cursor left as it is"]);
  assert.ok(!lines.some((l) => l.includes("Restart those tools") || l.includes("Add this yourself")), lines.join("\n"));
});

test("without a terminal nothing is rewritten", opts, async (t) => {
  const sb = sandbox(t);
  const ide = fakeIde({
    entries: [oldEntry(sb, "Claude Desktop", "Library/Application Support/Claude/claude_desktop_config.json"), oldEntry(sb, "Cursor", ".cursor/mcp.json")],
  });
  const { code, lines, calls } = await setup(sb, { argv: NO_WAIT, ide, isTTY: false });
  assert.equal(code, 0);
  assert.deepEqual(ide.calls.rewrite, []);
  assert.deepEqual(calls.ask, []);
  assertInOrder(lines, [
    '  Found AutoDOM in 2 tool settings that point at an old folder. Run "autodom setup" in a terminal to update them, or change each to the command autodom.',
    "    Claude Desktop (~/Library/Application Support/Claude/claude_desktop_config.json)",
    "    Cursor (~/.cursor/mcp.json)",
  ]);
  assert.ok(!lines.some((l) => l.includes("Restart those tools")), lines.join("\n"));
});

test("an unreadable file gets the snippet", opts, async (t) => {
  const sb = sandbox(t);
  const ide = fakeIde({ unreadable: [{ tool: "Codex", file: join(sb.root, ".codex", "config.toml"), error: "bad" }] });
  const { code, lines, calls } = await setup(sb, { argv: NO_WAIT, ide });
  assert.equal(code, 0);
  assert.deepEqual(calls.ask, []);
  assertInOrder(lines, [
    "  Found AutoDOM in 1 tool setting that points at an old folder:",
    "  ! Could not read ~/.codex/config.toml: bad. Add this yourself:",
    "      [mcp_servers.autodom]",
    '      command = "autodom"',
    "  Restart those tools to use the new setting.",
  ]);
  const at = lines.indexOf('      command = "autodom"');
  assert.equal(lines[at + 1], "  Restart those tools to use the new setting.");
});

// The text after "Add this yourself:" for each snippet, six-space indent dropped.
function snippetAfter(lines, lead) {
  const at = lines.findIndex((l) => l.startsWith(lead));
  assert.ok(at >= 0, `missing ${JSON.stringify(lead)}\n--- got:\n${lines.join("\n")}`);
  const out = [];
  for (let k = at + 1; k < lines.length && lines[k].startsWith("      "); k++) out.push(lines[k].slice(6));
  return out.join("\n");
}

test("fallback snippets are the popup's: TOML for Codex, servers + stdio for VS Code, steps for JetBrains", opts, async (t) => {
  const sb = sandbox(t);
  const vscodeHome = { ...oldEntry(sb, "VS Code", ".vscode/mcp.json"), port: 9877 };
  const ide = fakeIde({
    entries: [vscodeHome],
    unreadable: [
      { tool: "Codex", file: join(sb.root, ".codex", "config.toml"), error: "bad" },
      { tool: "VS Code (user)", file: join(sb.root, "Library", "Application Support", "Code", "User", "mcp.json"), error: "comments" },
      { tool: "JetBrains (Copilot and AI Assistant)", file: join(sb.root, "jb", "options", "McpToolsStoreService.xml"), error: "broken" },
    ],
    fail: () => "disk full",
  });
  const { lines } = await setup(sb, { argv: NO_WAIT, ide, answers: ["y"] });
  assert.equal(snippetAfter(lines, "  ! Could not read ~/.codex/config.toml"), '[mcp_servers.autodom]\ncommand = "autodom"');
  assert.deepEqual(JSON.parse(snippetAfter(lines, "  ! Could not read ~/Library/Application Support/Code/User/mcp.json")), {
    servers: { autodom: { type: "stdio", command: "autodom" } },
  });
  // ~/.vscode/mcp.json as setup.sh wrote it, under mcpServers: the snippet keeps that key.
  assert.deepEqual(JSON.parse(snippetAfter(lines, "  ! Could not update VS Code (~/.vscode/mcp.json)")), {
    mcpServers: { autodom: { type: "stdio", command: "autodom", args: ["--port", "9877"] } },
  });
  const steps = snippetAfter(lines, "  ! Could not read ~/jb/options/McpToolsStoreService.xml");
  assert.match(steps, /^Settings → Tools → MCP Servers → \+ → stdio\. Name: autodom\. Command: autodom$/m);
  assert.match(steps, /AI Assistant: Settings → Tools → AI Assistant → MCP Servers → enable autodom/);

  // An unreadable ~/.vscode/mcp.json whose text uses mcpServers keeps it too; on Windows, cmd /c.
  const win = fakeIde({
    unreadable: [
      { tool: "VS Code", file: join(sb.root, ".vscode", "mcp.json"), error: "comments", serversKey: "mcpServers" },
      { tool: "Codex", file: join(sb.root, ".codex", "config.toml"), error: "bad" },
    ],
  });
  const w = await setup(sb, { argv: NO_WAIT, ide: win, platform: "win32" });
  const vs = w.lines.findIndex((l) => l.includes("mcp.json: comments. Add this yourself:"));
  const codex = w.lines.findIndex((l) => l.includes("config.toml: bad. Add this yourself:"));
  assert.ok(vs >= 0 && codex >= 0, w.lines.join("\n"));
  assert.deepEqual(JSON.parse(snippetAfter(w.lines, w.lines[vs])), {
    mcpServers: { autodom: { type: "stdio", command: "cmd", args: ["/c", "autodom"] } },
  });
  assert.equal(snippetAfter(w.lines, w.lines[codex]), '[mcp_servers.autodom]\ncommand = "cmd"\nargs = ["/c", "autodom"]');
});

test("a rewrite that fails gets the snippet and the next entry is still offered", opts, async (t) => {
  const sb = sandbox(t);
  const cursor = oldEntry(sb, "Cursor", ".cursor/mcp.json");
  const gemini = oldEntry(sb, "Gemini CLI", ".gemini/settings.json");
  const message = `${cursor.file} changed while it was being rewritten; try again`;
  const ide = fakeIde({ entries: [cursor, gemini], fail: (e) => (e === cursor ? message : null) });
  const { code, lines } = await setup(sb, { argv: NO_WAIT, ide, answers: ["y", "YES"] });
  assert.equal(code, 0);
  assert.deepEqual(ide.calls.rewrite.map((c) => c.entry), [cursor, gemini]);
  assertInOrder(lines, [
    `  ! Could not update Cursor (~/.cursor/mcp.json): ${message}. Add this yourself:`,
    "      {",
    '        "mcpServers": {',
    '          "autodom": {',
    '            "command": "autodom"',
    "          }",
    "        }",
    "      }",
    "  ✓ Gemini CLI now uses autodom (backup: ~/.gemini/settings.json.autodom-backup-20261219-101500)",
    "  Restart those tools to use the new setting.",
  ]);
});

test("an old bridge is retired", opts, async (t) => {
  const sb = sandbox(t);
  const { code, lines, calls } = await setup(sb, {
    argv: NO_WAIT,
    probe: { browsers: [], install: { kind: "clone", root: join(sb.root, "clone") } },
  });
  assert.equal(code, 0);
  assert.deepEqual(calls.retire, [9876]);
  assertInOrder(lines, ["  ✓ Helper registered for 2 browsers", RETIRED, "  ✓ Folder opened, path copied"]);
  assert.ok(!lines.some((l) => l.startsWith(STILL_RUNNING)), lines.join("\n"));
});

test("the owned bridge is left alone", opts, async (t) => {
  const sb = sandbox(t);
  const owned = await setup(sb, { argv: NO_WAIT });
  assert.deepEqual(owned.calls.probe, [9876]);
  assert.deepEqual(owned.calls.retire, []);
  assert.ok(!owned.lines.some((l) => l === RETIRED || l.startsWith(STILL_RUNNING)), owned.lines.join("\n"));

  // No bridge answers: nothing to retire and nothing said about it.
  const none = await setup(sb, { argv: NO_WAIT, probe: null });
  assert.deepEqual(none.calls.retire, []);
  assert.ok(!none.lines.some((l) => l === RETIRED || l.startsWith(STILL_RUNNING)), none.lines.join("\n"));
});

test("an old bridge that does not retire is named with the command that stops it", opts, async (t) => {
  const sb = sandbox(t);
  // Its root from the status reply.
  const fromStatus = await setup(sb, {
    argv: NO_WAIT,
    probe: { browsers: [], install: { kind: "clone", root: "/old/AutoDOM clone" } },
    retired: { ok: false, error: "no answer" },
  });
  assert.deepEqual(fromStatus.calls.retire, [9876]);
  assert.ok(
    fromStatus.lines.includes(
      '  ! The old AutoDOM bridge is still running. Restart your AI tools, then stop it: node "/old/AutoDOM clone/server/index.js" --stop',
    ),
    fromStatus.lines.join("\n"),
  );
  assert.ok(!fromStatus.lines.includes(RETIRED));

  // A bridge from before install was reported (no install field) counts as not owned; its root
  // comes from the lock file's serverPath.
  const fromLock = await setup(sb, {
    argv: NO_WAIT,
    probe: { browsers: [] },
    retired: { ok: false, error: "no answer" },
    lock: { pid: 1, port: 9876, token: "t", serverPath: "/old/share/server/index.js" },
  });
  assert.deepEqual(fromLock.calls.retire, [9876]);
  assert.ok(
    fromLock.lines.includes('  ! The old AutoDOM bridge is still running. Restart your AI tools, then stop it: node "/old/share/server/index.js" --stop'),
    fromLock.lines.join("\n"),
  );

  // Another port is named in the command.
  const otherPort = await setup(sb, {
    argv: [...NO_WAIT, "--port", "9877"],
    probe: { browsers: [], install: { kind: "clone", root: "/old/clone" } },
    retired: { ok: false },
  });
  assert.deepEqual(otherPort.calls.retire, [9877]);
  assert.ok(
    otherPort.lines.includes('  ! The old AutoDOM bridge is still running. Restart your AI tools, then stop it: node "/old/clone/server/index.js" --stop --port 9877'),
    otherPort.lines.join("\n"),
  );
});

test("in wait mode a link through an old bridge that did not retire is not called done", opts, async (t) => {
  const sb = sandbox(t, { apps: ["Google Chrome"] });
  const linked = { instanceId: "c1", label: "Chrome" };
  const failed = await setup(sb, {
    probe: { browsers: [], install: { kind: "clone", root: "/old/clone" } },
    retired: { ok: false },
    statuses: [[], [linked]],
  });
  assert.equal(failed.code, 0);
  assert.equal(failed.lines.at(-1), "  ✓ Linked: Chrome, still through the old bridge. Stop it as shown above to finish.");
  assert.ok(!failed.lines.some((l) => l.includes("You're done")), failed.lines.join("\n"));

  // Retired: the usual finish.
  const retired = await setup(sb, { probe: { browsers: [], install: { kind: "clone", root: "/old/clone" } }, statuses: [[], [linked]] });
  assert.equal(retired.lines.at(-1), "  ✓ Linked: Chrome. You're done.");
});

test("an old bridge that does not retire and whose folder is unknown", opts, async (t) => {
  const sb = sandbox(t);
  const { lines, calls } = await setup(sb, { argv: NO_WAIT, probe: { browsers: [] }, retired: { ok: false }, lock: null });
  assert.deepEqual(calls.retire, [9876]);
  assert.ok(
    lines.includes("  ! The old AutoDOM bridge is still running. Restart your AI tools and browser, then run autodom setup again."),
    lines.join("\n"),
  );
});

test("an old entry's own port gets its old bridge retired too", opts, async (t) => {
  const sb = sandbox(t);
  const edge = { ...oldEntry(sb, "Cursor", ".cursor/mcp.json"), name: "autodom-edge", port: 9877 };
  const third = { ...oldEntry(sb, "Gemini CLI", ".gemini/settings.json"), port: 9878 };
  const declined = { ...oldEntry(sb, "Windsurf", ".codeium/windsurf/mcp_config.json"), port: 9879 };
  const same = oldEntry(sb, "Claude Desktop", "Library/Application Support/Claude/claude_desktop_config.json");
  const ide = fakeIde({ entries: [edge, third, declined, same] });
  const { lines, calls } = await setup(sb, {
    argv: NO_WAIT,
    ide,
    answers: ["y", "y", "n", "y"],
    probes: {
      9877: { browsers: [], install: { kind: "clone", root: "/old/clone" } },
      9878: { browsers: [], install: { kind: "owned", root: sb.app } },
      9879: { browsers: [], install: { kind: "clone", root: "/old/clone" } },
    },
    retired: (port) => (port === 9877 ? { ok: true, pid: 2 } : { ok: false }),
  });
  // 9876 (setup's own port, owned here) first, then each rewritten entry's other port once.
  assert.deepEqual(calls.probe, [9876, 9877, 9878]);
  assert.deepEqual(calls.retire, [9877]);
  assertInOrder(lines, ["  Restart those tools to use the new setting.", "  ✓ The old AutoDOM bridge on port 9877 will stop once nothing is using it"]);
  assert.ok(!lines.some((l) => l.includes("port 9878") || l.includes("port 9879")), lines.join("\n"));

  // When it does not retire, the ! line names that port and its stop command.
  const ide2 = fakeIde({ entries: [{ ...edge }] });
  const failed = await setup(sb, {
    argv: NO_WAIT,
    ide: ide2,
    probes: { 9877: { browsers: [], install: { kind: "clone", root: "/old/clone" } } },
    retired: { ok: false },
  });
  assert.deepEqual(failed.calls.retire, [9877]);
  assert.ok(
    failed.lines.includes(
      '  ! The old AutoDOM bridge on port 9877 is still running. Restart your AI tools, then stop it: node "/old/clone/server/index.js" --stop --port 9877',
    ),
    failed.lines.join("\n"),
  );
});

test("declining every old entry leaves the old bridge alone", opts, async (t) => {
  const sb = sandbox(t);
  const ide = fakeIde({ entries: [oldEntry(sb, "Cursor", ".cursor/mcp.json"), oldEntry(sb, "Gemini CLI", ".gemini/settings.json")] });
  const old = { browsers: [], install: { kind: "clone", root: "/old/clone" } };
  const declined = await setup(sb, { argv: NO_WAIT, ide, answer: "n", probe: old });
  assert.equal(declined.code, 0);
  assert.deepEqual(declined.calls.retire, []);
  assert.ok(!declined.lines.some((l) => l === RETIRED || l.startsWith(STILL_RUNNING)), declined.lines.join("\n"));
  // Step 2 still says to remove the old extension: an old bridge is still a move.
  assert.ok(declined.lines.includes(MOVE_STEP_2), declined.lines.join("\n"));

  // One yes is enough to retire it; no entries at all still retires it.
  const one = await setup(sb, { argv: NO_WAIT, ide, answers: ["n", "y"], probe: old });
  assert.deepEqual(one.calls.retire, [9876]);
  const none = await setup(sb, { argv: NO_WAIT, ide: fakeIde(), probe: old });
  assert.deepEqual(none.calls.retire, [9876]);
});

test("a Claude Code project entry names its project", opts, async (t) => {
  const sb = sandbox(t);
  const project = (dir) => ({ ...oldEntry(sb, "Claude Code", ".claude.json"), format: "json-claude-code", scope: join(sb.root, ...dir.split("/")) });
  const app = project("work/app");
  const site = project("work/site");
  const top = oldEntry(sb, "Claude Code", ".claude.json");
  const ide = fakeIde({ entries: [top, app, site] });
  const { lines, calls } = await setup(sb, { argv: NO_WAIT, ide, answers: ["n", "y", "n"] });
  assert.deepEqual(calls.ask, [
    "  Use autodom in Claude Code (~/.claude.json)? [Y/n] ",
    "  Use autodom in Claude Code for ~/work/app (~/.claude.json)? [Y/n] ",
    "  Use autodom in Claude Code for ~/work/site (~/.claude.json)? [Y/n] ",
  ]);
  assertInOrder(lines, [
    "  - Claude Code left as it is",
    "  ✓ Claude Code for ~/work/app now uses autodom (backup: ~/.claude.json.autodom-backup-20261219-101500)",
    "  - Claude Code for ~/work/site left as it is",
  ]);
});

test("a move changes step 2", opts, async (t) => {
  const sb = sandbox(t);
  const ide = fakeIde({ entries: [oldEntry(sb, "Cursor", ".cursor/mcp.json")] });
  const { code, lines } = await setup(sb, { argv: NO_WAIT, ide, answer: "n" });
  assert.equal(code, 0);
  assertInOrder(lines, [
    "  1. Turn on Developer mode (top right)",
    MOVE_STEP_2,
    `     (or press Load unpacked and paste: ${sb.ext})`,
    COMPANY,
  ]);
  assert.equal(lines[lines.indexOf(COMPANY) - 1], `     (or press Load unpacked and paste: ${sb.ext})`);
  assert.ok(!lines.includes(OLD_STEP_2), lines.join("\n"));
});

test("a fresh install keeps the old step 2", opts, async (t) => {
  const sb = sandbox(t, { registered: true });
  const { code, lines, calls } = await setup(sb, { argv: NO_WAIT });
  assert.equal(code, 0);
  assert.deepEqual(calls.retire, []);
  assertInOrder(lines, [
    "  ✓ Helper registered for 2 browsers",
    "  ✓ Folder opened, path copied",
    `  Open this page in your browser: ${PAGE}`,
    "",
    "  1. Turn on Developer mode (top right)",
    OLD_STEP_2,
    `     (or press Load unpacked and paste: ${sb.ext})`,
    "",
  ]);
  assert.ok(!lines.includes(MOVE_STEP_2) && !lines.includes(COMPANY), lines.join("\n"));
  assert.ok(!lines.some((l) => l.includes("Found AutoDOM")), lines.join("\n"));
});

test("a fresh install prints exactly today's lines", opts, async (t) => {
  const sb = sandbox(t, { registered: true });
  const { code, lines, calls } = await setup(sb, { argv: NO_WAIT, ide: fakeIde({ entries: [], unreadable: [] }) });
  assert.equal(code, 0);
  assert.deepEqual(calls.retire, []);
  assert.deepEqual(lines, [
    "AutoDOM setup",
    "  ✓ Installed to ~/AutoDOM",
    "  ✓ Helper registered for 2 browsers",
    "  ✓ Folder opened, path copied",
    `  Open this page in your browser: ${PAGE}`,
    "",
    "  1. Turn on Developer mode (top right)",
    OLD_STEP_2,
    `     (or press Load unpacked and paste: ${sb.ext})`,
    "",
  ]);
});

// ─── Firefox ─────────────────────────────────────────────────

const FIREFOX_LINK = `  1. Open this page in Firefox and press Add to Firefox: ${FIREFOX_ADDON_URL}`;
const FIREFOX_HINT = "  For Firefox, run: autodom setup --browser firefox";
const CHROMIUM_STEPS = [`  Open this page in your browser: ${PAGE}`, "  1. Turn on Developer mode (top right)"];
const DEV_LINES = [
  "  To develop AutoDOM, load it from a clone for one session: node scripts/dev-firefox.mjs",
  "  An add-on loaded that way is gone after a restart of Firefox.",
];

test("Firefox is listed, and choosing it prints the add-on's page at Mozilla", opts, async (t) => {
  const sb = sandbox(t, { apps: ["Google Chrome", "Firefox"] });
  const { code, lines, calls } = await setup(sb, { answer: "2", statuses: [[], [{ instanceId: "f1", label: "Firefox" }]] });
  assert.equal(code, 0);
  assert.deepEqual(calls.ask, ["  Which browser? [1] Google Chrome  [2] Firefox "]);
  assert.deepEqual(calls.published, [FIREFOX_ADDON_API]);
  assertInOrder(lines, [FIREFOX_LINK, ...DEV_LINES, "  Waiting for the extension…", "  ✓ Linked: Firefox. You're done."]);
  // The extension folder and the extensions page are for Chromium.
  assert.deepEqual(calls.run, []);
  // Firefox finds a helper that is registered while it runs: no restart.
  assert.ok(!lines.some((l) => /Developer mode|chrome:|Load unpacked|Folder opened|^  \d\. Restart/.test(l)), lines.join("\n"));
});

test("while the version on the page is too old, setup says so, names no link and does not wait", opts, async (t) => {
  for (const onPage of ["2.1.0", null]) {
    const { code, lines, calls } = await setup(sandbox(t), { argv: ["--browser", "firefox"], published: false, onPage });
    assert.equal(code, 2);
    const old = onPage ? ["  Mozilla's page still has version 2.1.0, which does not work with this AutoDOM."] : [];
    assertInOrder(lines, ["  AutoDOM 10.0.1 for Firefox is not published yet, so there is nothing to install in Firefox today.", ...old, ...DEV_LINES]);
    assert.ok(!lines.some((l) => /Waiting|Open this page|has not linked|addons\.mozilla|null/.test(l)), lines.join("\n"));
    assert.equal(calls.sleep, 0);
    assert.deepEqual(calls.ensure, []);
    assert.deepEqual(calls.run, []);
  }
});

test("when it cannot be told which version is there, the link comes with the one that is needed", opts, async (t) => {
  const { lines } = await setup(sandbox(t), { argv: ["--browser", "firefox", "--no-wait"], published: null, onPage: null });
  assertInOrder(lines, [FIREFOX_LINK, "     (It has to be version 10.0.1 or newer. An older one does not work with this AutoDOM.)"]);
  const known = await setup(sandbox(t), { argv: ["--browser", "firefox", "--no-wait"] });
  assert.ok(!known.lines.some((l) => l.includes("It has to be version")));
});

test("nothing is asked over the network unless Firefox is chosen", opts, async (t) => {
  const sb = sandbox(t, { apps: ["Google Chrome", "Firefox"] });
  for (const o of [{ answer: "1" }, { answer: "" }, { isTTY: false }]) {
    assert.deepEqual((await setup(sb, { argv: ["--no-wait"], ...o })).calls.published, []);
  }
});

test("Firefox as the only browser found is asked about, never chosen silently", opts, async (t) => {
  const sb = sandbox(t, { apps: ["Firefox"] });
  const yes = await setup(sb, { argv: ["--no-wait"], answer: "1" });
  assert.deepEqual(yes.calls.ask, ["  Which browser? [1] Firefox  [2] Another one (Chromium-based) "]);
  assert.ok(yes.lines.includes(FIREFOX_LINK));
  for (const answer of ["2", "", null]) {
    const other = await setup(sb, { argv: ["--no-wait"], answer });
    assertInOrder(other.lines, [...CHROMIUM_STEPS, FIREFOX_HINT]);
    assert.ok(!other.lines.includes(FIREFOX_LINK));
    assert.deepEqual(other.calls.run.map((c) => c.cmd), ["open", "pbcopy"]);
  }
});

test("without a terminal Firefox is only named, alone or beside a Chromium browser", opts, async (t) => {
  for (const apps of [[], ["Google Chrome"]]) {
    const without = await setup(sandbox(t, { apps }), { argv: ["--no-wait"], isTTY: false });
    const withIt = await setup(sandbox(t, { apps: [...apps, "Firefox"] }), { argv: ["--no-wait"], isTTY: false });
    assert.deepEqual(withIt.calls.ask, []);
    assert.equal(pageOpened(withIt.calls).length, apps.length);
    const generic = (r) => r.lines.map((l) => l.replace(/autodom-setup-\w+/g, "ROOT"));
    assert.deepEqual(generic(withIt), [...generic(without), FIREFOX_HINT]);
  }
});

test("when Firefox does not link, the checklist is about Firefox", opts, async (t) => {
  const { code, lines } = await setup(sandbox(t), { argv: ["--browser", "firefox"], statuses: [[]] });
  assert.equal(code, 2);
  const text = lines.join("\n");
  assert.match(text, /about:addons/);
  assert.match(text, /Firefox had been started once before this setup/);
  assert.doesNotMatch(text, /Developer mode|needs a restart/);
});

test("whether the add-on is published is read from the version that Mozilla's API names", async () => {
  const page = (version) => [200, JSON.stringify({ slug: "autodom", current_version: { version } })];
  const answers = {
    "/old": page("2.1.0"), "/before": page("10.0.0"), "/first": page("10.0.1"), "/later": page("10.1"), "/next": page("11.0.0"),
    "/gone": [404, '{"detail":"Not found."}'], "/off": [401, '{"detail":"x","is_disabled_by_developer":true,"is_disabled_by_mozilla":false}'],
    "/broken": [503, "busy"], "/proxy": [403, "<html>no</html>"], "/html": [200, "<html>sign in</html>"], "/other": [200, "{}"], "/odd": page("10.0.1beta"),
  };
  const server = createServer((req, res) => {
    if (req.url === "/slow") return;
    const [status, body] = answers[req.url];
    res.writeHead(status).end(body);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const unknown = { published: null, version: null };
  try {
    for (const [path, want] of Object.entries({
      "/old": { published: false, version: "2.1.0" },
      "/before": { published: false, version: "10.0.0" },
      "/first": { published: true, version: "10.0.1" },
      "/later": { published: true, version: "10.1" },
      "/next": { published: true, version: "11.0.0" },
      "/gone": { published: false, version: null },
      "/off": { published: false, version: null },
      "/broken": unknown, "/proxy": unknown, "/html": unknown, "/other": unknown, "/odd": unknown,
    })) assert.deepEqual(await addonPublished(base + path), want, path);
    assert.deepEqual(await addonPublished(`${base}/slow`, 100), unknown);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  assert.deepEqual(await addonPublished(`${base}/first`), unknown, "no connection");
});

// ─── An extension ID and a browser folder of one's own ───────

test("--extension-id and --browser-dir are registered, and the next plain setup keeps them", opts, async (t) => {
  const sb = sandbox(t);
  const own = join(sb.root, "my browser");
  mkdirSync(own);
  const id = "abcdefghijklmnopabcdefghijklmnop";
  const manifest = join(own, "NativeMessagingHosts", "com.autodom.bridge.json");
  const first = await setup(sb, { argv: ["--no-wait", "--extension-id", id, `--browser-dir=${own}`] });
  assert.equal(first.code, 0, first.lines.join("\n"));
  assert.ok(first.lines.some((l) => l.includes(id) && l.includes("AUTODOM_ALLOWED_EXTENSION_IDS")), first.lines.join("\n"));
  for (const again of [null, await setup(sb, { argv: ["--no-wait"] })]) {
    const { allowed_origins } = JSON.parse(readFileSync(manifest, "utf8"));
    assert.ok(allowed_origins.includes(`chrome-extension://${id}/`), String(again?.code));
  }
});

test("a wrong ID or folder stops setup before it changes anything, and says why", opts, async (t) => {
  for (const [argv, why] of [
    [["--extension-id", "nope"], /Invalid extension ID 'nope'/],
    [["--extension-id"], /Invalid extension ID/],
    [["--browser-dir", "/nowhere/at/all"], /'\/nowhere\/at\/all' is no browser folder/],
    [["--browser-dir"], /is no browser folder/],
  ]) {
    const { code, lines, calls } = await setup(sandbox(t), { argv: ["--no-wait", ...argv] });
    assert.equal(code, 1, argv.join(" "));
    assert.match(lines.at(-1), why);
    assert.deepEqual([calls.run, calls.ask, calls.retire], [[], [], []]);
  }
});
