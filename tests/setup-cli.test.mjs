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

// A setup run with fakes. statuses: what status() answers, in turn; the last one repeats. Or a
// function of the fake clock. bridge: what ensureBridge() resolves to.
async function setup(
  sb,
  {
    argv = [],
    runResult = true,
    statuses = [[]],
    isTTY = true,
    answer = "",
    bridge = { ok: true, spawned: false },
    platform = "darwin",
  } = {},
) {
  let clock = 0;
  const calls = { run: [], ask: [], ensure: [], status: [], sleep: 0 };
  const lines = [];
  const io = {
    isTTY,
    log: (line) => lines.push(line),
    ask: async (q) => {
      calls.ask.push(q);
      return answer;
    },
  };
  let i = 0;
  const code = await runSetup({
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
