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

import { runSetup } from "../server/setup/cli.js";

// On Windows the helper is registered in one manifest file whatever the browser folders say.
const opts = { skip: process.platform === "win32" };
const PAGE = "chrome://extensions";

function sandbox(t, { installed = true, browserDirs = 2, apps = [] } = {}) {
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
    AUTODOM_NATIVE_HOST_HOME: join(root, "host"),
    AUTODOM_BROWSER_DIRS: dirs.join(delimiter),
  };
  const appSet = new Set(apps.map((a) => `/Applications/${a}.app`));
  return { root, app, ext: join(app, "extension"), env, exists: (p) => appSet.has(p) };
}

// A setup run with fakes. statuses: what status() answers, in turn; the last one repeats.
async function setup(sb, { argv = [], runResult = true, statuses = [[]], isTTY = true, answer = "" } = {}) {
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
    platform: "darwin",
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
    },
    status: async (port) => {
      calls.status.push(port);
      const s = statuses[Math.min(i++, statuses.length - 1)];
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
  const { code, lines, calls } = await setup(sb, { statuses: [[], [{ label: "Chrome" }]] });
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
  const chrome = { label: "Chrome" };
  const { code, lines, calls } = await setup(sb, {
    statuses: [[chrome], [chrome], [chrome], [chrome, { label: "Ulaa" }]],
  });
  assert.equal(code, 0);
  assert.ok(lines.includes("  ✓ Linked: Ulaa. You're done."), lines.join("\n"));
  assert.ok(!lines.some((l) => l.includes("Linked: Chrome")));
  assert.equal(calls.status.length, 4);
  assert.equal(calls.sleep, 3);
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
  const { code, lines, clock } = await setup(sb, { argv: ["--port", "19921"], statuses: [null, []] });
  assert.equal(code, 2);
  assertInOrder(lines, [
    "  Waiting for the extension…",
    "  The extension has not linked yet. Check:",
    '   - Developer mode is on, and the "extension" folder from ~/AutoDOM is the one you added',
    '   - the AutoDOM popup: "Set up AutoDOM" means the browser needs a restart to see the helper',
    '  Run "autodom setup" again at any time.',
  ]);
  assert.ok(!lines.some((l) => l.includes("Linked:")));
  assert.equal(clock, 110000);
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
  const { calls } = await setup(sb, { argv: ["--browser", "chrome"], statuses: [[], [{ label: "Chrome" }]] });
  assert.ok(calls.run.length >= 3, JSON.stringify(calls.run));
  for (const { cmd, args } of calls.run) {
    assert.ok(Array.isArray(args), `${cmd}: args is not an array`);
    assert.ok(!/\s/.test(cmd), `${cmd}: the command name has a space`);
    const whole = [cmd, ...args].join(" ");
    for (const a of args) assert.notEqual(a, whole, `${cmd}: an argument holds the whole command line`);
  }
});
