// The client and skill areas of setup (server/setup/areas.js): what each finds, plans, writes, checks
// and takes out again, for all three systems. Every home is a temporary folder.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { skillFile } from "../server/guide.js";
import { AREAS, keyOf } from "../server/setup/areas.js";
import { npmLaunch } from "../server/setup/ide-configs.js";
import { openRecord } from "../server/setup/record.js";

const posix = { skip: process.platform === "win32" };
const area = (kind, id) => AREAS.find((a) => a.kind === kind && a.id === id);
const clients = AREAS.filter((a) => a.kind === "client");
const OLD = "/src/autodom-extension/server/index.js";

function context(o = {}) {
  const top = mkdtempSync(join(tmpdir(), "areas-"));
  const home = o.home ?? join(top, "home");
  mkdirSync(home, { recursive: true });
  const root = o.root ?? join(home, "AutoDOM");
  const env = { ...process.env, XDG_CONFIG_HOME: "", APPDATA: "", LOCALAPPDATA: "" };
  const platform = o.platform ?? "darwin";
  return {
    platform, home, env, root, port: 9876, portGiven: false, name: "autodom", owned: true, scope: "user", project: null,
    launch: npmLaunch(platform), record: openRecord(join(top, "data")), replace: new Set(), picked: new Set(), has: () => true, exists: existsSync, local: (p) => p.replaceAll("\\", "/"), ...o,
  };
}
function put(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
}
const read = (file) => readFileSync(file, "utf8");
const data = (file) => JSON.parse(read(file));
const state = (a, ctx) => a.detect(ctx).state;
// An IDE has been run, which is where its settings go.
const prepare = (ctx) => {
  const root = { darwin: "Library/Application Support", linux: ".config", win32: "AppData/Roaming" }[ctx.platform];
  mkdirSync(join(ctx.home, root, "JetBrains", "IntelliJIdea2025.2", "options"), { recursive: true });
};

test("there are nine clients and four places for the skill, each with everything the flow asks for", () => {
  assert.deepEqual(clients.map((a) => a.id), ["claude-code", "claude-desktop", "codex", "cursor", "vscode", "jetbrains", "copilot-jetbrains", "gemini", "windsurf"]);
  assert.deepEqual(AREAS.filter((a) => a.kind === "skill").map((a) => a.id), ["claude-code", "agents", "cursor", "copilot"]);
  assert.equal(new Set(AREAS.map(keyOf)).size, AREAS.length);
  for (const a of AREAS) for (const fn of ["detect", "plan", "apply", "verify", "remove"]) assert.equal(typeof a[fn], "function", `${keyOf(a)}.${fn}`);
});

for (const platform of ["darwin", "linux", "win32"]) {
  test(`every client: added, again, checked and taken out (${platform})`, posix, async () => {
    for (const a of clients) {
      const ctx = context({ platform });
      prepare(ctx);
      const first = readdirSync(ctx.home, { recursive: true }).length;
      assert.equal(state(a, ctx), "none", a.id);
      assert.ok(a.plan(ctx).every((p) => p.do === "create" && p.target.startsWith(ctx.home)), a.id);
      assert.equal(readdirSync(ctx.home, { recursive: true }).length, first, "nothing is written yet");
      const { changed } = a.apply(ctx);
      assert.ok(changed.length && changed.every((c) => c.created), a.id);
      assert.equal(state(a, ctx), "current", a.id);
      assert.deepEqual(a.plan(ctx).map((p) => p.do).filter((d) => d !== "none"), []);
      assert.deepEqual(a.apply(ctx), { changed: [] }, `${a.id}: twice`);
      assert.equal((await a.verify(ctx)).state, "ready", a.id);
      const text = read(changed[0].target);
      assert.ok(platform === "win32" ? /\/c(&quot;|").*autodom/s.test(text) : !/\/c(&quot;|")/.test(text), text);
      const gone = a.remove(ctx);
      assert.deepEqual([gone.removed.length, gone.left], [changed.length, []], a.id);
      assert.ok(changed.every((c) => !existsSync(c.target)), `${a.id}: a file that setup made goes with its last entry`);
    }
  });
}

test("the entries are the ones that the popup shows to copy", posix, () => {
  const { snippetFor } = createRequire(import.meta.url)("../extension/popup/mcp-snippets.js");
  for (const [platform, name] of [["darwin", "mac"], ["win32", "win"], ["linux", "linux"]]) {
    for (const [id, file] of [["cursor", ".cursor/mcp.json"], ["gemini", ".gemini/settings.json"], ["codex", ".codex/config.toml"]]) {
      const ctx = context({ platform, port: 9877, portGiven: true });
      area("client", id).apply(ctx);
      assert.equal(read(join(ctx.home, file)).trim(), snippetFor(id, { platform: name, port: 9877 }).text, `${id} ${platform}`);
    }
  }
});

test("other servers and settings stay as they are", posix, () => {
  const ctx = context();
  const file = join(ctx.home, ".cursor", "mcp.json");
  const before = '{\n    "x": 12345678901234567890,\n    "mcpServers": { "git": { "command": "git-mcp", "env": { "TOKEN": "t" } } }\n}';
  put(file, before);
  const cursor = area("client", "cursor");
  const { changed } = cursor.apply(ctx);
  assert.equal(read(changed[0].backup), before);
  assert.ok(read(file).startsWith(before.slice(0, before.indexOf(" }\n}"))), read(file));
  assert.deepEqual(Object.keys(data(file).mcpServers), ["git", "autodom"]);
  assert.deepEqual(cursor.remove(ctx).removed, [file]);
  assert.equal(read(file), before);
  assert.ok(!JSON.stringify(readdirSync(join(ctx.home, "..", "data"))).includes("TOKEN"));
  assert.ok(!read(ctx.record.file).includes("TOKEN"));
});

test("an old entry is pointed to this install, and no second one is added", posix, () => {
  const ctx = context();
  const file = join(ctx.home, ".claude.json");
  put(file, { mcpServers: { autodom: { command: "node", args: [OLD, "--port", "9877"], env: { A: "b" } } }, projects: { "/p": { mcpServers: { autodom: { command: "node", args: [OLD] } } } } });
  const claude = area("client", "claude-code");
  assert.equal(state(claude, ctx), "old");
  assert.deepEqual(claude.plan(ctx).map((p) => p.do), ["change"]);
  claude.apply(ctx);
  const after = data(file);
  assert.deepEqual(after.mcpServers, { autodom: { command: "autodom", args: ["--port", "9877"], env: { A: "b" } } });
  assert.deepEqual(after.projects["/p"].mcpServers, { autodom: { command: "autodom" } });
  assert.equal(state(claude, ctx), "current");
  const { removed, left } = claude.remove(ctx);
  assert.deepEqual(removed, [], "it was there before setup: only its target was changed");
  assert.deepEqual(left.map((l) => l.target), [file, file]);
  assert.match(left[0].why, /"autodom" was there before[\s\S]*\.autodom-backup-/);
  assert.match(left[1].why, /"autodom".*\/p/, "an entry of a project is left and named");
  assert.deepEqual(claude.remove(ctx).left, left, "and once more: it is not forgotten");
});

test("VS Code reads the file of its user profile: an entry of setup.sh in ~/.vscode does not count", posix, () => {
  const ctx = context({ platform: "linux" });
  const old = join(ctx.home, ".vscode", "mcp.json");
  put(old, { mcpServers: { autodom: { command: "node", args: [OLD] } } });
  const vscode = area("client", "vscode");
  assert.equal(state(vscode, ctx), "old");
  vscode.apply(ctx);
  assert.deepEqual(data(join(ctx.home, ".config", "Code", "User", "mcp.json")), { servers: { autodom: { type: "stdio", command: "autodom" } } });
  assert.deepEqual(data(old).mcpServers.autodom, { command: "autodom" });
});

test("an entry of another name or port that works counts, until a port is asked for", posix, () => {
  const ctx = context();
  const file = join(ctx.home, ".cursor", "mcp.json");
  const cursor = area("client", "cursor");
  for (const entry of [{ command: "/opt/homebrew/bin/autodom" }, { command: "npx", args: ["-y", "@aswincodes/autodom"] }, { command: "node", args: [join(ctx.root, "server", "index.js")] }, { command: "autodom", args: ["--port", "9877"] }]) {
    put(file, { mcpServers: { browser: entry } });
    assert.equal(state(cursor, ctx), "current", JSON.stringify(entry));
  }
  put(file, { mcpServers: { autodom: { command: "autodom", args: ["--port", "9877"] } } });
  assert.equal(state(cursor, ctx), "current");
  const asked = { ...ctx, port: 9878, portGiven: true };
  assert.equal(state(cursor, asked), "old");
  cursor.apply(asked);
  assert.deepEqual(data(file).mcpServers.autodom, { command: "autodom", args: ["--port", "9878"] });
});

test("somebody else's entry of our name is never overwritten without a yes", posix, async () => {
  const ctx = context();
  const file = join(ctx.home, ".cursor", "mcp.json");
  put(file, { mcpServers: { autodom: { command: "other", env: { TOKEN: "ghp_secret" } } } });
  const before = read(file);
  const cursor = area("client", "cursor");
  assert.equal(state(cursor, ctx), "foreign");
  assert.throws(() => cursor.apply(ctx), (err) => !/ghp_/.test(err.message));
  assert.equal(read(file), before);
  const seen = await cursor.verify(ctx);
  assert.equal(seen.state, "action");
  assert.ok(!JSON.stringify(seen).includes("ghp_"));
  assert.deepEqual(cursor.remove(ctx).removed, []);
  ctx.replace.add(keyOf(cursor));
  cursor.apply(ctx);
  assert.deepEqual(data(file).mcpServers.autodom, { command: "autodom" }, "its settings do not stay");
  assert.match(cursor.remove(ctx).left[0].why, /was there before/);
});

test("a clone is started by its path, and does not take over npm's entry by itself", posix, () => {
  const clone = join(mkdtempSync(join(tmpdir(), "clone-")), "src");
  const ctx = context({ owned: false, root: clone, launch: { command: "node", args: [join(clone, "server", "index.js")] } });
  const codex = area("client", "codex");
  codex.apply(ctx);
  assert.match(read(join(ctx.home, ".codex", "config.toml")), /command = "node"\nargs = \[".*src\/server\/index\.js"\]/);
  assert.equal(state(codex, ctx), "current");
  put(join(ctx.home, ".cursor", "mcp.json"), { mcpServers: { autodom: { command: "autodom" } } });
  assert.equal(state(area("client", "cursor"), ctx), "foreign");
});

test("a file that cannot be read stops its area, with the line, the entry to add, and no word of its text", posix, async () => {
  const ctx = context();
  prepare(ctx);
  const broken = {
    cursor: [".cursor/mcp.json", '{\n  "k": "ghp_secret" oops\n}'],
    codex: [".codex/config.toml", 'a = 1\nk = "ghp_secret\n'],
    jetbrains: ["Library/Application Support/JetBrains/IntelliJIdea2025.2/options/McpToolsStoreService.xml", '<application>\n  <component name="McpToolsStoreService">\n    <option name="servers" value="ghp_secret" />\n  </component>\n</application>'],
  };
  for (const [id, [file, text]] of Object.entries(broken)) {
    const a = area("client", id);
    put(join(ctx.home, file), text);
    assert.equal(state(a, ctx), "unreadable", id);
    const seen = await a.verify(ctx);
    assert.equal(seen.state, "failed");
    assert.match(seen.text, /line [23]/);
    assert.match(seen.fix.join("\n"), /autodom/);
    assert.ok(!JSON.stringify([seen, a.detect(ctx)]).includes("ghp_"));
    for (const fn of ["plan", "apply", "remove"]) assert.throws(() => a[fn](ctx), (err) => /line [23]/.test(err.message) && !err.message.includes("ghp_"), `${id}.${fn}`);
    assert.equal(read(join(ctx.home, file)), text);
  }
});

test("JetBrains: every IDE from 2025.1 on, and nothing for a folder that is no IDE's", posix, async () => {
  const ctx = context();
  const root = join(ctx.home, "Library", "Application Support", "JetBrains");
  for (const ide of ["IdeaIC2023.3", "IntelliJIdea2025.1", "WebStorm2026.2", "consentOptions"]) mkdirSync(join(root, ide, "options"), { recursive: true });
  const jb = area("client", "jetbrains");
  const { changed } = jb.apply(ctx);
  assert.deepEqual(changed.map((c) => c.target.slice(root.length + 1)), ["IntelliJIdea2025.1", "WebStorm2026.2"].flatMap((d) => [`${d}/options/McpToolsStoreService.xml`, `${d}/options/llm.mcpServers.xml`]));
  const ai = changed[1].target;
  put(ai, read(ai).replace('"enabled" value="true"', '"enabled" value="false"'));
  assert.equal((await jb.verify(ctx)).state, "action");
  assert.match(jb.remove(ctx).left.map((l) => l.target).join(), /llm\.mcpServers\.xml/, "changed since: left");
});

test("an entry that was changed after setup, or that setup did not write, is left and named", posix, () => {
  const ctx = context();
  const file = join(ctx.home, ".cursor", "mcp.json");
  const cursor = area("client", "cursor");
  put(file, { mcpServers: { autodom: { command: "autodom" } } });
  assert.deepEqual(cursor.apply(ctx), { changed: [] });
  assert.match(cursor.remove(ctx).left[0].why, /did not add/);
  put(file, {});
  cursor.apply(ctx);
  put(file, { mcpServers: { autodom: { command: "autodom", env: { A: "b" } } } });
  assert.match(cursor.remove(ctx).left[0].why, /changed/);
  put(file, { mcpServers: { autodom: { command: "autodom" } } });
  assert.deepEqual(cursor.remove({ ...ctx, dry: true }).removed, [file]);
  assert.ok(data(file).mcpServers.autodom, "a dry run takes nothing out");
});

test("a command that is not on PATH is said", posix, async () => {
  const ctx = context({ has: () => false });
  const cursor = area("client", "cursor");
  cursor.apply(ctx);
  const seen = await cursor.verify(ctx);
  assert.equal(seen.state, "action");
  assert.match(String(seen.fix), /npm install -g @aswincodes\/autodom/);
});

test("the skill file: written, kept current, taken out; one of somebody else is left", posix, async () => {
  for (const scope of ["user", "project"]) {
    const ctx = context({ scope });
    if (scope === "project") ctx.project = mkdtempSync(join(tmpdir(), "project-"));
    const base = ctx.project ?? ctx.home;
    for (const [id, folder] of [["claude-code", ".claude/skills"], ["agents", ".agents/skills"], ["copilot", scope === "user" ? ".copilot/skills" : ".github/skills"]]) {
      const a = area("skill", id);
      const file = join(base, folder, "autodom", "SKILL.md");
      assert.deepEqual(a.plan(ctx).map((p) => [p.do, p.target]), [["create", file]]);
      a.apply(ctx);
      assert.equal(read(file), skillFile());
      assert.equal((await a.verify(ctx)).state, "ready");
      put(file, `${skillFile()}\nolder`);
      assert.equal(state(a, ctx), "old");
      a.apply(ctx);
      assert.equal(read(file), skillFile());
      put(file, "mine, ghp_secret");
      assert.equal(state(a, ctx), "foreign");
      assert.throws(() => a.apply(ctx), /left/);
      assert.deepEqual(a.remove(ctx).removed, []);
      put(file, skillFile());
      assert.deepEqual(a.remove(ctx).removed, [file]);
      assert.equal(existsSync(file), false);
    }
  }
  const ctx = context();
  const a = area("skill", "agents");
  a.apply(ctx);
  a.remove(ctx);
  assert.deepEqual(readdirSync(ctx.home), [], "its folders go when they are empty");
});

test("Cursor reads Claude Code's copy, so it gets none beside it; without one only a project's", posix, async () => {
  const cursor = area("skill", "cursor");
  const project = context({ scope: "project", project: mkdtempSync(join(tmpdir(), "project-")) });
  assert.deepEqual(cursor.plan(project).map((p) => p.do), ["create"]);
  const claude = area("skill", "claude-code");
  project.picked.add(keyOf(claude));
  assert.deepEqual(cursor.plan(project).map((p) => p.do), ["none"]);
  assert.match(cursor.plan(project)[0].what, /Claude Code/);
  project.picked.clear();
  claude.apply(project);
  assert.deepEqual(cursor.apply(project), { changed: [] });
  assert.equal((await cursor.verify(project)).state, "ready");
  const user = context();
  assert.deepEqual(cursor.plan(user).map((p) => p.do), ["none"]);
  const seen = await cursor.verify(user);
  assert.equal(seen.state, "action");
  assert.match(String(seen.fix), /--scope project/);
});

test("a variable that moves a client's settings is followed, and said", posix, async () => {
  for (const [variable, kind, id, file] of [
    ["CODEX_HOME", "client", "codex", "config.toml"],
    ["CLAUDE_CONFIG_DIR", "client", "claude-code", ".claude.json"],
    ["GEMINI_CLI_HOME", "client", "gemini", ".gemini/settings.json"],
    ["CLAUDE_CONFIG_DIR", "skill", "claude-code", "skills/autodom/SKILL.md"],
  ]) {
    const a = area(kind, id);
    const ctx = context();
    a.apply(ctx); // the usual place, which the client does not read while the variable is set
    const moved = { ...ctx, env: { ...ctx.env, [variable]: join(ctx.home, "moved") } };
    assert.notEqual((await a.verify(moved)).state, "ready", `${id}: no false success`);
    const target = join(ctx.home, "moved", file);
    assert.deepEqual(a.apply(moved).changed.map((c) => c.target), [target]);
    const seen = await a.verify(moved);
    assert.equal(seen.state, "ready");
    assert.ok(seen.text.includes(variable) && seen.text.includes(target), seen.text);
    assert.equal(a.detect({ ...moved, env: { ...moved.env, [variable]: "" } }).state, "current", "empty: as if it were not set");
  }
});

test("a variable does not move a project's skill file", posix, () => {
  const ctx = context({ scope: "project", project: mkdtempSync(join(tmpdir(), "project-")) });
  ctx.env.CLAUDE_CONFIG_DIR = join(ctx.home, "moved");
  assert.equal(area("skill", "claude-code").plan(ctx)[0].target, join(ctx.project, ".claude/skills/autodom/SKILL.md"));
});

test("an uninstall finds what was written while the variable was set", posix, () => {
  const ctx = context();
  const codex = area("client", "codex");
  const moved = { ...ctx, env: { ...ctx.env, CODEX_HOME: join(ctx.home, "moved") } };
  const [{ target }] = codex.apply(moved).changed;
  assert.deepEqual(codex.remove(ctx).removed, [target]);
  assert.equal(existsSync(target), false);
  const skill = area("skill", "claude-code");
  const [{ target: file }] = skill.apply({ ...ctx, env: { ...ctx.env, CLAUDE_CONFIG_DIR: join(ctx.home, "moved") } }).changed;
  assert.deepEqual(skill.remove(ctx).left.map((l) => l.target), [file], "it may be a project's: named, and left");
  assert.ok(existsSync(file));
});

test("an old entry keeps its own arguments and only what starts AutoDOM changes, also the port alone", posix, () => {
  const ctx = context();
  const file = join(ctx.home, ".cursor", "mcp.json");
  const cursor = area("client", "cursor");
  const run = (entry, o = {}) => {
    put(file, { mcpServers: { autodom: entry } });
    const c = { ...ctx, ...o };
    const what = cursor.plan(c).map((p) => p.what).join();
    cursor.apply(c);
    return { entry: data(file).mcpServers.autodom, what };
  };
  const old = run({ command: "node", args: [OLD, "--http", "--token=ghp_secret", "--port", "9877", "more"] });
  assert.deepEqual(old.entry, { command: "autodom", args: ["--http", "--token=ghp_secret", "--port", "9877", "more"] });
  assert.match(old.what, /"autodom": from .* to .*--http, --token.*port 9877/);
  assert.ok(!old.what.includes("ghp_") && !old.what.includes("more\"") , old.what);
  const asked = { port: 9878, portGiven: true };
  for (const [entry, want] of [
    [{ command: "/opt/own/autodom", args: ["--http"] }, { command: "/opt/own/autodom", args: ["--http", "--port", "9878"] }],
    [{ command: "/opt/own/autodom", args: ["--port=9877", "--http"] }, { command: "/opt/own/autodom", args: ["--port=9878", "--http"] }],
    [{ command: "cmd", args: ["/c", "autodom"] }, { command: "cmd", args: ["/c", "autodom", "--port", "9878"] }],
  ]) {
    const r = run(entry, asked);
    assert.deepEqual(r.entry, want);
    assert.match(r.what, /port from \d+ to 9878/);
  }
  // In a clone the user's own node and its options stay.
  const clone = { owned: false, launch: { command: "node", args: [join(ctx.root, "server", "index.js")] } };
  assert.deepEqual(run({ command: "/opt/node/bin/node", args: ["--inspect", OLD, "--http"] }, clone).entry, { command: "/opt/node/bin/node", args: ["--inspect", clone.launch.args[0], "--http"] });
});

test("an old entry of another name is asked about by itself and left without a yes", posix, () => {
  const ctx = context();
  const file = join(ctx.home, ".cursor", "mcp.json");
  const cursor = area("client", "cursor");
  const before = { mcpServers: { "autodom-dev": { command: "node", args: [OLD, "--port", "9877"] } } };
  put(file, before);
  const seen = cursor.detect(ctx);
  assert.equal(seen.state, "none");
  assert.deepEqual(seen.others.map((o) => [o.name, o.port]), [["autodom-dev", 9877]]);
  cursor.apply(ctx);
  assert.deepEqual(data(file).mcpServers, { ...before.mcpServers, autodom: { command: "autodom" } });
  put(file, before);
  ctx.repoint = new Set([seen.others[0].id]);
  cursor.apply(ctx);
  assert.deepEqual(data(file).mcpServers, { "autodom-dev": { command: "autodom", args: ["--port", "9877"] } }, "with a yes it is the one that starts this AutoDOM");
});

test("when the record cannot be written, every file is as it was", posix, () => {
  for (const [kind, id, file] of [["client", "cursor", ".cursor/mcp.json"], ["skill", "agents", ".agents/skills/autodom/SKILL.md"]]) {
    const top = mkdtempSync(join(tmpdir(), "norecord-"));
    const blocked = join(top, "data");
    writeFileSync(blocked, "a file where the folder should be");
    const ctx = context({ record: openRecord(blocked) });
    if (kind === "client") put(join(ctx.home, file), { mcpServers: {} });
    const before = readdirSync(ctx.home, { recursive: true });
    assert.throws(() => area(kind, id).apply(ctx));
    assert.deepEqual(readdirSync(ctx.home, { recursive: true }), before, `${id}: nothing new, no backup`);
    if (kind === "client") assert.deepEqual(data(join(ctx.home, file)), { mcpServers: {} });
  }
});

test("a note whose file is not read now is kept and its file is named", posix, () => {
  const ctx = context();
  const codex = area("client", "codex");
  const moved = { ...ctx, env: { ...ctx.env, CODEX_HOME: join(ctx.home, "moved") } };
  const [{ target }] = codex.apply(moved).changed;
  codex.apply(ctx);
  put(target, "a = \n");
  const { removed, left } = codex.remove(ctx);
  assert.deepEqual(removed, [join(ctx.home, ".codex/config.toml")], "the others go on");
  assert.deepEqual(left.map((l) => l.target), [target]);
  assert.match(left[0].why, /line 1/);
  assert.equal(ctx.record.of(keyOf(codex)).length, 1);
});

test("only folders that setup made go with the last file, never ones that were there", posix, () => {
  const ctx = context();
  const a = area("skill", "agents");
  mkdirSync(join(ctx.home, ".agents", "skills"), { recursive: true });
  a.apply(ctx);
  a.remove(ctx);
  assert.deepEqual(readdirSync(ctx.home, { recursive: true }).sort(), [".agents", ".agents/skills"]);
  const codex = area("client", "codex");
  codex.apply(ctx);
  codex.remove(ctx);
  assert.equal(existsSync(join(ctx.home, ".codex")), false, "setup made this one");
});

test("an uninstall names the backup that it makes", posix, () => {
  const ctx = context();
  const file = join(ctx.home, ".cursor", "mcp.json");
  put(file, { mcpServers: { git: { command: "g" } } });
  const cursor = area("client", "cursor");
  cursor.apply(ctx);
  const { backups } = cursor.remove(ctx);
  assert.equal(backups.length, 1);
  assert.ok(data(backups[0]).mcpServers.autodom);
});

test("an entry that is switched off is not ready", posix, async () => {
  const ctx = context();
  put(join(ctx.home, ".codex/config.toml"), '[mcp_servers.autodom]\ncommand = "autodom"\nenabled = false\n');
  put(join(ctx.home, ".codeium/windsurf/mcp_config.json"), { mcpServers: { autodom: { command: "autodom", disabled: true } } });
  for (const id of ["codex", "windsurf"]) {
    const seen = await area("client", id).verify(ctx);
    assert.equal(seen.state, "action", id);
    assert.match(seen.text, /switched off/);
  }
});

test("an old entry in any other form is never printed or written, and is not called ready", posix, async () => {
  const S = "ghp_secret";
  const here = (ctx) => join(ctx.root, "server", "index.js");
  const forms = (ctx) => [
    { command: "bash", args: ["-lc", `TOKEN=${S} node ${OLD}`] },
    { command: "env", args: [`TOKEN=${S}`, "node", OLD] },
    { command: "/usr/bin/env", args: ["node", OLD, S] },
    { command: `TOKEN=${S} node ${OLD}` },
    { command: `/usr/bin/env TOKEN=${S} /usr/local/bin/autodom` },
    { command: "node", args: ["-e", `${S};require("${OLD}")`, OLD] },
    { command: "node", args: ["--title", S, OLD] },
    { command: "node", args: ["--inspect", OLD] }, // an npm install has no place for node's options
    { command: "node", args: [`/bin/x --token ${S} ${OLD}`] },
    { command: OLD, args: [S] },
    { command: here(ctx) },
    { command: "bash", args: ["-c", `X=${S} autodom`] },
    { command: "npx", args: ["-y", "autodom-server", S] },
  ];
  for (let i = 0; i < forms(context()).length; i++) {
    const ctx = context();
    const entry = forms(ctx)[i];
    const file = join(ctx.home, ".cursor", "mcp.json");
    const cursor = area("client", "cursor");
    put(file, { mcpServers: { autodom: entry } });
    const before = read(file);
    const what = JSON.stringify(entry);
    const said = [];
    const seen = cursor.detect(ctx);
    assert.equal(seen.state, "odd", what);
    for (const fn of ["plan", "apply"]) assert.throws(() => cursor[fn](ctx), (err) => said.push(err.message) > 0, what);
    const r = await cursor.verify(ctx);
    assert.equal(r.state, "action", what);
    assert.match(r.text, /in a way setup does not change/);
    assert.match(r.fix.join("\n"), /"command": "autodom"/);
    said.push(seen, r, cursor.remove(ctx));
    assert.ok(!JSON.stringify(said).includes(S) && !JSON.stringify(said).includes("/src/autodom"), `${what}\n${JSON.stringify(said)}`);
    ctx.replace.add(keyOf(cursor));
    assert.throws(() => cursor.apply(ctx));
    assert.equal(read(file), before);
  }
});

test("a clone keeps node's own options, and its file without node in front is not ready", posix, async () => {
  const ctx = context();
  const clone = { ...ctx, owned: false, launch: { command: "node", args: [join(ctx.root, "server", "index.js")] } };
  const file = join(ctx.home, ".cursor", "mcp.json");
  const cursor = area("client", "cursor");
  put(file, { mcpServers: { autodom: { command: "/opt/my node/node", args: ["-r", "/x/hook.js", "--inspect=1", OLD] } } });
  cursor.apply(clone);
  assert.deepEqual(data(file).mcpServers.autodom, { command: "/opt/my node/node", args: ["-r", "/x/hook.js", "--inspect=1", clone.launch.args[0]] });
  assert.equal((await cursor.verify(clone)).state, "ready");
  put(file, { mcpServers: { autodom: { command: clone.launch.args[0] } } });
  assert.equal((await cursor.verify(clone)).state, "action");
});

test("another name in another form is only named", posix, () => {
  const ctx = context();
  const file = join(ctx.home, ".cursor", "mcp.json");
  put(file, { mcpServers: { "autodom-dev": { command: "bash", args: ["-lc", `T=ghp_secret node ${OLD}`] } } });
  const seen = area("client", "cursor").detect(ctx);
  assert.deepEqual(seen.others.map((o) => [o.name, o.odd]), [["autodom-dev", true]]);
  assert.ok(!JSON.stringify(seen).includes("ghp_"));
  ctx.repoint = new Set([seen.others[0].id]);
  area("client", "cursor").apply(ctx);
  assert.match(data(file).mcpServers["autodom-dev"].args[1], /ghp_secret/, "also with a yes");
});

test("what was set up in another place than today's is said, with the variable", posix, async () => {
  for (const [kind, id, variable] of [["client", "codex", "CODEX_HOME"], ["skill", "claude-code", "CLAUDE_CONFIG_DIR"]]) {
    const a = area(kind, id);
    const ctx = context();
    const moved = { ...ctx, env: { ...ctx.env, [variable]: join(ctx.home, "moved") } };
    const [{ target }] = a.apply(moved).changed;
    const unset = await a.verify(ctx);
    assert.equal(unset.state, "action");
    assert.ok(unset.text.includes(target), unset.text);
    assert.match(unset.fix.join(), new RegExp(`with ${variable}`));
    assert.doesNotMatch(unset.fix.join(), /autodom setup/);
    const other = context();
    const [{ target: usual }] = a.apply(other).changed;
    const set = await a.verify({ ...other, env: { ...other.env, [variable]: join(other.home, "moved") } });
    assert.ok(set.text.includes(usual) && set.text.includes(variable), set.text);
  }
});

test("COPILOT_HOME does not move the file for Copilot in VS Code; Cursor has none for all projects", posix, () => {
  const ctx = context();
  ctx.env.COPILOT_HOME = join(ctx.home, "moved");
  assert.equal(area("skill", "copilot").plan(ctx)[0].target, join(ctx.home, ".copilot/skills/autodom/SKILL.md"));
  mkdirSync(join(ctx.home, ".cursor"));
  assert.match(area("skill", "cursor").detect(ctx).hint, /only for one project/);
});
