// `autodom setup` (server/setup/cli.js) with every outside effect faked: io collects the lines,
// run records the commands instead of running them, status and the clock are scripted. The app
// folder, the helper's home and the browser folders are fresh temporary folders, so nothing here
// opens a window, writes the clipboard, touches the real home folder, a real browser's
// NativeMessagingHosts folder or the Windows registry, or uses a port.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { installNativeHost } from "../server/native-host-install.js";
import { runSetup } from "../server/setup/cli.js";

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
// questions. answers: what io.ask answers, in turn (else always `answer`). ide, retire, readLock:
// the fakes for those injectables.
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
    ide = fakeIde(),
    retired = { ok: true, pid: 1 },
    lock = null,
  } = {},
) {
  let clock = 0;
  const calls = { run: [], ask: [], ensure: [], status: [], probe: [], retire: [], readLock: [], sleep: 0 };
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
  const code = await runSetup({
    ideConfigs: ide,
    retire: async (port) => {
      calls.retire.push(port);
      return retired;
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
    "  ✓ Chrome extensions page opened",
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
  // Right after `npm install -g autodom`: the postinstall registered the helper for this app's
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
    "  ! No Chromium browser found to register the helper for",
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
  assert.ok(picked.lines.includes("  ✓ Chrome extensions page opened"));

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
  assert.ok(lines.includes("  ✓ Chrome extensions page opened"));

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
    "  ✗ AutoDOM is not installed in ~/AutoDOM. Run: npm install -g autodom",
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

test("a closed prompt (Ctrl-C, Ctrl-D) rewrites nothing and asks no more", opts, async (t) => {
  const sb = sandbox(t);
  const ide = fakeIde({ entries: [oldEntry(sb, "Claude Desktop", "Library/Application Support/Claude/claude_desktop_config.json"), oldEntry(sb, "Cursor", ".cursor/mcp.json")] });
  const { code, lines, calls } = await setup(sb, { argv: NO_WAIT, ide, answers: [null, "y"] });
  assert.equal(code, 0);
  assert.deepEqual(ide.calls.rewrite, []);
  assert.equal(calls.ask.length, 1);
  assertInOrder(lines, ["  - Claude Desktop left as it is", "  - Cursor left as it is", "  1. Turn on Developer mode (top right)"]);
  assert.ok(!lines.some((l) => l.includes("Restart those tools")), lines.join("\n"));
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
    fromStatus.lines.includes('  ! The old AutoDOM bridge is still running. To stop it, run: node "/old/AutoDOM clone/server/index.js" --stop'),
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
    fromLock.lines.includes('  ! The old AutoDOM bridge is still running. To stop it, run: node "/old/share/server/index.js" --stop'),
    fromLock.lines.join("\n"),
  );
});

test("an old bridge that does not retire and whose folder is unknown", opts, async (t) => {
  const sb = sandbox(t);
  const { lines, calls } = await setup(sb, { argv: NO_WAIT, probe: { browsers: [] }, retired: { ok: false }, lock: null });
  assert.deepEqual(calls.retire, [9876]);
  assert.ok(
    lines.includes("  ! The old AutoDOM bridge is still running. Close your AI tools and browser, then run autodom setup again."),
    lines.join("\n"),
  );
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
