// Old AutoDOM entries in IDE config files (server/setup/ide-configs.js): where each tool keeps its
// config, which entries still start a clone's `node <clone>/server/index.js`, and the rewrite to
// the `autodom` command (backup first, temp file then rename, symlinks written through). Every
// file lives under a temporary folder; nothing here reads or writes the real home folder.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { configLocations, findOldEntries, rewriteEntry } from "../server/setup/ide-configs.js";

const findIo = { readFile: readFileSync, exists: existsSync, realpath: realpathSync };
const writeIo = { readFile: readFileSync, writeFile: writeFileSync, copyFile: copyFileSync, realpath: realpathSync };

// A temporary folder holding `home`, removed when the test ends.
function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), "autodom-ide-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  return { root, home, env: {}, appDir: join(home, "AutoDOM") };
}

function put(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const json = (obj) => `${JSON.stringify(obj, null, 2)}\n`;

function scan(s, platform = "darwin") {
  const locations = configLocations({ platform, home: s.home, env: s.env });
  return findOldEntries({ locations, appDir: s.appDir, ...findIo });
}

const CLAUDE_DESKTOP = ["Library", "Application Support", "Claude", "claude_desktop_config.json"];

test("finds an old entry in Claude Desktop", (t) => {
  const s = sandbox(t);
  put(
    join(s.home, ...CLAUDE_DESKTOP),
    JSON.stringify({
      mcpServers: {
        autodom: { command: "node", args: ["/src/autodom-extension/server/index.js"] },
        other: { command: "x" },
      },
    }),
  );
  const { entries, unreadable } = scan(s);
  assert.deepEqual(unreadable, []);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].tool, "Claude Desktop");
  assert.equal(entries[0].name, "autodom");
  assert.equal(entries[0].port, null);
  assert.equal(entries[0].scope, null);
  assert.equal(entries[0].format, "json-mcpServers");
  assert.equal(entries[0].oldCommand, "node");
  assert.deepEqual(entries[0].oldArgs, ["/src/autodom-extension/server/index.js"]);

  // The same tool on the other platforms.
  const win = configLocations({
    platform: "win32",
    home: "C:\\Users\\Ana",
    env: { appdata: "C:\\Users\\Ana\\AppData\\Roaming" },
    readdir: () => [],
  });
  assert.equal(
    win.find((l) => l.tool === "Claude Desktop").file,
    "C:\\Users\\Ana\\AppData\\Roaming\\Claude\\claude_desktop_config.json",
  );
  assert.equal(win.find((l) => l.tool === "Cursor").file, "C:\\Users\\Ana\\.cursor\\mcp.json");
  assert.equal(
    win.find((l) => l.tool === "Copilot (JetBrains)").file,
    "C:\\Users\\Ana\\.config\\github-copilot\\intellij\\mcp.json",
  );
  const linux = configLocations({ platform: "linux", home: "/home/ana", env: {}, readdir: () => [] });
  assert.equal(linux.find((l) => l.tool === "Claude Desktop").file, "/home/ana/.config/Claude/claude_desktop_config.json");
  assert.equal(linux.find((l) => l.tool === "VS Code (user)").file, "/home/ana/.config/Code/User/mcp.json");
});

test("an entry already on autodom is not old", (t) => {
  const s = sandbox(t);
  put(
    join(s.home, ...CLAUDE_DESKTOP),
    json({
      mcpServers: {
        autodom: { command: "autodom" },
        "autodom-win": { command: "cmd", args: ["/c", "autodom"] },
        "autodom-edge": { command: "node", args: ["/src/a/server/index.js", "--port", "9877"] },
      },
    }),
  );
  const { entries } = scan(s);
  assert.deepEqual(
    entries.map((e) => [e.name, e.port]),
    [["autodom-edge", 9877]],
  );
});

test("an entry pointing at ~/AutoDOM is not old", (t) => {
  const s = sandbox(t);
  put(join(s.home, ".cursor", "mcp.json"), json({ mcpServers: { autodom: { command: "node", args: [join(s.appDir, "server", "index.js")] } } }));
  assert.deepEqual(scan(s).entries, []);
});

test("Claude Code project scopes are searched", (t) => {
  const s = sandbox(t);
  put(
    join(s.home, ".claude.json"),
    json({
      numStartups: 4,
      mcpServers: {},
      projects: { "/p": { mcpServers: { autodom: { command: "node", args: ["/src/autodom-extension/server/index.js"] } } } },
    }),
  );
  const { entries } = scan(s);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].tool, "Claude Code");
  assert.equal(entries[0].format, "json-claude-code");
  assert.equal(entries[0].scope, "/p");
});

test("a broken file with an old entry is reported, not touched", (t) => {
  const s = sandbox(t);
  const file = join(s.home, ".cursor", "mcp.json");
  put(file, '{ // comment\n  "mcpServers": { "autodom": { "command": "node", "args": ["/src/autodom-extension/server/index.js"] } }\n}');
  const before = readFileSync(file);
  const { entries, unreadable } = scan(s);
  assert.deepEqual(entries, []);
  assert.equal(unreadable.length, 1);
  assert.equal(unreadable[0].tool, "Cursor");
  assert.equal(unreadable[0].file, file);
  assert.equal(typeof unreadable[0].error, "string");
  assert.equal(unreadable[0].serversKey, "mcpServers", "the key its text uses, for the snippet");
  assert.deepEqual(readFileSync(file), before);
  assert.deepEqual(readdirSync(dirname(file)), ["mcp.json"]);
});

test("a broken file without an old entry is not reported", (t) => {
  const s = sandbox(t);
  const file = join(s.home, ".vscode", "mcp.json");
  // JSONC with no AutoDOM in it.
  put(file, '{ // my servers\n  "servers": { "git": { "command": "git-mcp" } }\n}');
  assert.deepEqual(scan(s), { entries: [], unreadable: [] });
  // JSONC whose AutoDOM entry already runs autodom.
  put(file, '{ // my servers\n  "servers": { "autodom": { "command": "autodom" } }\n}');
  assert.deepEqual(scan(s), { entries: [], unreadable: [] });
  // A file that cannot be read at all gives no text to go on.
  put(file, json({ servers: {} }));
  const locations = configLocations({ platform: "darwin", home: s.home, env: s.env });
  const denied = () => {
    throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
  };
  assert.deepEqual(findOldEntries({ locations, appDir: s.appDir, ...findIo, readFile: denied }), { entries: [], unreadable: [] });
});

test("rewrite keeps the port, other fields and other entries", (t) => {
  const s = sandbox(t);
  const file = join(s.home, ...CLAUDE_DESKTOP);
  put(
    file,
    json({
      globalShortcut: "Ctrl+Space",
      mcpServers: {
        "autodom-edge": { command: "node", args: ["/src/a/server/index.js", "--port", "9877"], env: { DEBUG: "1" } },
        other: { command: "x", args: ["y"] },
      },
    }),
  );
  const original = readFileSync(file);
  const [entry] = scan(s).entries;
  const { backup } = rewriteEntry(entry, { platform: "darwin", ...writeIo });
  const after = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(after.mcpServers["autodom-edge"], { command: "autodom", args: ["--port", "9877"], env: { DEBUG: "1" } });
  assert.deepEqual(after.mcpServers.other, { command: "x", args: ["y"] });
  assert.equal(after.globalShortcut, "Ctrl+Space");
  assert.match(readFileSync(file, "utf8"), /^\{\n {2}"globalShortcut"/);
  assert.match(backup, /claude_desktop_config\.json\.autodom-backup-\d{8}-\d{6}$/);
  assert.deepEqual(readFileSync(backup), original);
});

test("rewrite on Windows uses cmd /c", (t) => {
  const s = sandbox(t);
  const file = join(s.home, ".cursor", "mcp.json");
  put(file, json({ mcpServers: { autodom: { command: "node", args: ["/src/autodom-extension/server/index.js"] } } }));
  const [entry] = scan(s).entries;
  rewriteEntry(entry, { platform: "win32", ...writeIo });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).mcpServers.autodom, { command: "cmd", args: ["/c", "autodom"] });
});

test("Codex TOML is edited in place", (t) => {
  const s = sandbox(t);
  const file = join(s.home, ".codex", "config.toml");
  const model = '[model]\nname = "o4"\nargs = ["keep"]\n';
  put(file, `# my config\n${model}\n[mcp_servers.autodom]\ncommand = "node"\nargs = ["/src/a/server/index.js"]\nstartup_timeout_sec = 30\n`);
  const [entry] = scan(s).entries;
  assert.equal(entry.tool, "Codex");
  assert.equal(entry.format, "toml-codex");
  rewriteEntry(entry, { platform: "darwin", ...writeIo });
  const text = readFileSync(file, "utf8");
  assert.equal(text, `# my config\n${model}\n[mcp_servers.autodom]\ncommand = "autodom"\nstartup_timeout_sec = 30\n`);
});

test("JetBrains store is rewritten", (t) => {
  const s = sandbox(t);
  const optionsDir = join(s.home, "Library", "Application Support", "JetBrains", "IntelliJIdea2025.1", "options");
  const servers = [
    { name: "autodom", transport: { type: "stdio", command: "node", args: ["/src/autodom-extension/server/index.js"] } },
    { name: "other", transport: { type: "stdio", command: "x", args: [] } },
  ];
  const attr = JSON.stringify(servers).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  put(
    join(optionsDir, "McpToolsStoreService.xml"),
    `<application>\n  <component name="McpToolsStoreService">\n    <option name="servers" value="${attr}" />\n  </component>\n</application>\n`,
  );
  const aiFile = join(optionsDir, "llm.mcpServers.xml");
  put(aiFile, '<application><component name="McpApplicationServerCommands" /></application>\n');
  const aiBefore = readFileSync(aiFile);
  const [entry] = scan(s).entries;
  assert.equal(entry.format, "jetbrains-store");
  rewriteEntry(entry, { platform: "darwin", ...writeIo });
  const text = readFileSync(join(optionsDir, "McpToolsStoreService.xml"), "utf8");
  const value = text.match(/<option name="servers" value="([^"]*)" \/>/)[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&");
  const after = JSON.parse(value);
  assert.equal(after[0].transport.command, "autodom");
  assert.equal(after[0].transport.type, "stdio");
  assert.deepEqual(after[1], servers[1]);
  assert.deepEqual(readFileSync(aiFile), aiBefore);
});

test("a symlinked config is written through", (t) => {
  const s = sandbox(t);
  const target = join(s.root, "dotfiles", "mcp.json");
  put(target, json({ mcpServers: { autodom: { command: "node", args: ["/src/autodom-extension/server/index.js"] } } }));
  const link = join(s.home, ".cursor", "mcp.json");
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(target, link);
  const [entry] = scan(s).entries;
  assert.equal(entry.file, link);
  rewriteEntry(entry, { platform: "darwin", ...writeIo });
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(realpathSync(link), realpathSync(target));
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")).mcpServers.autodom, { command: "autodom" });
  assert.deepEqual(readdirSync(dirname(target)), ["mcp.json"]);
});

test("a second run finds nothing", (t) => {
  const s = sandbox(t);
  put(
    join(s.home, ".claude.json"),
    json({
      mcpServers: { autodom: { command: "node", args: ["/src/autodom-extension/server/index.js"] } },
      projects: { "/p": { mcpServers: { "autodom-edge": { command: "node", args: ["/old/autodom/server/cli.js", "--port", "9877"] } } } },
    }),
  );
  put(join(s.home, ".codex", "config.toml"), '[mcp_servers.autodom]\ncommand = "node"\nargs = [\n  "/src/a/server/index.js",\n  "--port", "9878",\n]\n');
  put(join(s.home, ".gemini", "settings.json"), json({ mcpServers: { autodom: { command: "node", args: ["/x/autodom/server/wrapper.js"] } } }));
  const first = scan(s);
  assert.equal(first.entries.length, 4);
  for (const entry of first.entries) rewriteEntry(entry, { platform: "darwin", ...writeIo });
  assert.deepEqual(scan(s).entries, []);
  const claude = JSON.parse(readFileSync(join(s.home, ".claude.json"), "utf8"));
  assert.deepEqual(claude.projects["/p"].mcpServers["autodom-edge"], { command: "autodom", args: ["--port", "9877"] });
  assert.equal(readFileSync(join(s.home, ".codex", "config.toml"), "utf8"), '[mcp_servers.autodom]\ncommand = "autodom"\nargs = ["--port", "9878"]\n');
});

test("nothing is renamed when the file changed while rewriting", (t) => {
  const s = sandbox(t);
  const file = join(s.home, ".claude.json");
  put(file, json({ mcpServers: { autodom: { command: "node", args: ["/src/autodom-extension/server/index.js"] } } }));
  const before = readFileSync(file);
  const [entry] = scan(s).entries;
  // The second read (the check right before the rename) sees a save the tool made meanwhile.
  let reads = 0;
  const readFile = (path, enc) => {
    reads++;
    const text = readFileSync(path, enc);
    return reads === 2 ? text.replace("{", '{\n  "numStartups": 5,') : text;
  };
  assert.throws(() => rewriteEntry(entry, { platform: "darwin", ...writeIo, readFile }), /changed while it was being rewritten/);
  assert.equal(reads, 2);
  assert.deepEqual(readFileSync(file), before);
  assert.deepEqual(readdirSync(s.home).sort(), [".claude.json"]);
});

test("JETBRAINS_CONFIG_DIR is searched too", (t) => {
  const s = sandbox(t);
  const root = join(s.root, "jb-config");
  const servers = [{ name: "autodom", transport: { type: "stdio", command: "node", args: ["/src/autodom-extension/server/index.js"] } }];
  const attr = JSON.stringify(servers).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  const store = join(root, "WebStorm2025.1", "options", "McpToolsStoreService.xml");
  put(store, `<application>\n  <component name="McpToolsStoreService">\n    <option name="servers" value="${attr}" />\n  </component>\n</application>\n`);
  s.env = { JETBRAINS_CONFIG_DIR: root };
  const { entries } = scan(s);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].file, store);
  assert.equal(entries[0].format, "jetbrains-store");

  // An override naming the default root lists each store once.
  const defaultRoot = join(s.home, "Library", "Application Support", "JetBrains");
  mkdirSync(join(defaultRoot, "IntelliJIdea2025.1"), { recursive: true });
  const twice = configLocations({ platform: "darwin", home: s.home, env: { JETBRAINS_CONFIG_DIR: `${defaultRoot}/` } });
  assert.equal(twice.filter((l) => l.format === "jetbrains-store").length, 1);
});

test("nothing is written when the write fails", (t) => {
  const s = sandbox(t);
  const file = join(s.home, ".cursor", "mcp.json");
  put(file, json({ mcpServers: { autodom: { command: "node", args: ["/src/autodom-extension/server/index.js"] } } }));
  const before = readFileSync(file);
  const [entry] = scan(s).entries;
  const writeFile = () => {
    throw new Error("disk full");
  };
  assert.throws(() => rewriteEntry(entry, { platform: "darwin", ...writeIo, writeFile }), /disk full/);
  assert.deepEqual(readFileSync(file), before);
  assert.deepEqual(readdirSync(dirname(file)), ["mcp.json"]);
});
