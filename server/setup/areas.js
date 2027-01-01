// Everything `autodom setup` can set up: each browser, each MCP client, each place for the skill file.
// One entry per area, and the flow (flow.js) knows nothing of any single one: a new browser, client or
// place is one more line in a list here.
//
//   { kind: "browser" | "client" | "skill", id, name,
//     detect(ctx)  -> { present, state: "none" | "current" | "old" | "foreign" | "unreadable", detail?,
//                       ports?: those of the old entries, where an old server may run }
//     plan(ctx)    -> [{ do: "create" | "change" | "register" | "none", target, what }]
//     apply(ctx)   -> { changed: [{ target, created, backup? }] }; throws, with everything as it was
//     guide?(ctx)  -> what the user has to do in the browser, and how to tell that it is done
//     verify(ctx)  -> { state: "ready" | "action" | "failed", text, fix?: string[] }
//     remove(ctx)  -> { removed: [target], left: [{ target, why }] } }        ctx.dry: only says it
//
// old: of an AutoDOM, but of another folder, port or version. foreign: somebody else's under our name.
//
// ctx holds every path and outside effect, so that tests never reach the real machine:
//   platform, home, env, root (this AutoDOM), extensionDir, owned (npm install) or a clone,
//   launch { command, args } (how a client starts AutoDOM), port, portGiven, name (of the entry),
//   scope ("user" | "project") and project (its folder) for skills, record (record.js),
//   picked and replace (sets of keyOf(area): what was ticked, and which foreign entry may go),
//   local(path): the path itself; tests of Windows on another system turn its slashes,
//   has(bin), exists(path), and for browsers what browser-areas.js says.
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { skillFile } from "../guide.js";
import { BROWSER_AREAS } from "./browser-areas.js";
import { changeFiles, readText, removeEmpty } from "./client-files.js";
import { jetbrains, Unreadable } from "./config-text.js";
import { aiFile, aiRemoval, canonical, configLocations, entryChange, entryRemoval, launchOn, movedTo, parsePort, readServers, rewritten, runs } from "./ide-configs.js";

/** An area's name in the record and in ctx.picked. */
export const keyOf = (area) => `${area.kind}:${area.id}`;

const again = (ctx, area) => `autodom setup --${area.kind}s ${area.id}${ctx.name === "autodom" ? "" : ` --name ${ctx.name}`}`;

// ---- MCP clients --------------------------------------------------------------------------------

// Why a file cannot be used, in words that quote nothing of it.
const problem = (file, err) => new Error(err instanceof Unreadable ? `${file}: line ${err.line} cannot be read` : `${file}: ${err.code ?? err.message}`);

// What one settings file says about AutoDOM: { file, format, …, servers, mine, state, rewrite: the old
// entries in it, add: whether ours is missing }.
function look(ctx, location) {
  const spot = { ...location, servers: [], mine: null, rewrite: [], add: false };
  const text = readText(location.file);
  if (text !== null) spot.servers = readServers(location.format, text);
  const kinds = new Map(spot.servers.map((s) => [s, runs(s, { root: ctx.root, platform: ctx.platform })]));
  // A clone does not take over an entry that runs the AutoDOM of npm: it is not old, and not ours.
  const works = (s) => kinds.get(s) === "here" || (kinds.get(s) === "npm" && ctx.owned);
  const samePort = (s) => !ctx.portGiven || (parsePort(s.args ?? []) ?? 9876) === ctx.port;
  const own = spot.servers.filter((s) => s.scope === null);
  spot.mine = own.find((s) => s.name === ctx.name) ?? null;
  const entry = (s, port) => ({ ...location, name: s.name, scope: s.scope, oldCommand: s.command, oldArgs: s.args ?? [], port });
  const portOf = (s) => (s === spot.mine && ctx.portGiven ? ctx.port : parsePort(s.args ?? []));
  spot.rewrite = spot.servers.filter((s) => kinds.get(s) === "old" || (s === spot.mine && works(s) && !samePort(s))).map((s) => entry(s, portOf(s)));
  if (location.legacy) spot.state = spot.rewrite.length ? "old" : "current";
  else if (spot.mine && !works(spot.mine) && kinds.get(spot.mine) !== "old") {
    spot.state = "foreign";
    spot.npm = kinds.get(spot.mine) === "npm";
  } else if (spot.rewrite.length) spot.state = "old";
  else spot.state = own.some((s) => works(s) && samePort(s)) ? "current" : "none";
  spot.add = !location.legacy && !spot.mine && !own.some((s) => (works(s) && samePort(s)) || kinds.get(s) === "old");
  return spot;
}

// The first that is true of one of the files is true of the client.
const ORDER = ["foreign", "old", "none", "current"];

function clientArea({ id, name, present }) {
  const area = { kind: "client", id, name };
  const key = keyOf(area);
  const places = (ctx) => configLocations({ platform: ctx.platform, home: ctx.home, env: ctx.env, readdir: (d) => readdirSync(ctx.local(d)) }).filter((l) => l.client === id).map((l) => ({ ...l, file: ctx.local(l.file) }));

  // Every file of the client, read. Throws for one that cannot be read; a legacy one is skipped then.
  const spots = (ctx, list = places(ctx)) =>
    list.flatMap((l) => {
      try {
        return [look(ctx, l)];
      } catch (err) {
        if (l.legacy) return [];
        throw Object.assign(problem(l.file, err), { location: l });
      }
    });

  // What has to be done to each file, as changes for client-files.js.
  const changes = (ctx, list) =>
    list.flatMap((spot) => {
      const launch = launchOn(ctx.launch, ctx.port);
      const mine = spot.state === "foreign" || spot.add ? entryChange(spot, { name: ctx.name, launch, replace: spot.state === "foreign" }) : [];
      const edits = [...spot.rewrite.map((e) => (text) => rewritten(e, text, ctx.launch)), ...mine.slice(0, 1).map((c) => c.edit)];
      const ai = aiFile(spot);
      const used = spot.mine?.name ?? spot.rewrite[0]?.name ?? (spot.add ? ctx.name : null);
      return [
        ...(edits.length ? [{ file: spot.file, names: [...new Set([...spot.rewrite.filter((e) => e.scope === null).map((e) => e.name), ...(mine.length ? [ctx.name] : [])])], edit: (text) => edits.reduce((t, edit) => edit(t), text) }] : []),
        ...(ai && !spot.legacy && used ? [{ file: ai, ai: used, edit: (text) => jetbrains.enable(text, used) }] : []),
      ];
    });

  const preview = (ctx, list) =>
    changes(ctx, list).map((c) => {
      try {
        const before = readText(c.file);
        const after = c.edit(before);
        return { ...c, do: after === before ? "none" : before === null ? "create" : "change" };
      } catch (err) {
        throw Object.assign(problem(c.file, err), { location: list[0] });
      }
    });

  const stateOf = (list) => ORDER.find((s) => list.some((x) => x.state === s)) ?? "none";

  // The entry to add by hand, as the client's file would hold it.
  const byHand = (ctx, location) => {
    const launch = launchOn(ctx.launch, ctx.port);
    if (location.format === "jetbrains-store") {
      return [
        `Settings → Tools → MCP Servers → + → stdio. Name: ${ctx.name}. Command: ${launch.command}${launch.args.length ? `. Arguments: ${launch.args.join(" ")}` : ""}`,
        `AI Assistant: Settings → Tools → AI Assistant → MCP Servers → enable ${ctx.name}`,
      ];
    }
    return entryChange(location, { name: ctx.name, launch })[0].edit(null).trimEnd().split("\n");
  };

  return Object.assign(area, {
    detect(ctx) {
      const here = present(ctx, places(ctx));
      try {
        const list = spots(ctx);
        const todo = preview(ctx, list).filter((c) => c.do !== "none");
        const state = stateOf(list);
        if (state === "foreign") {
          const spot = list.find((s) => s.state === "foreign");
          return { present: here, state, detail: spot.npm ? `"${ctx.name}" in ${spot.file} runs the AutoDOM that npm installed` : `"${ctx.name}" in ${spot.file} runs something else` };
        }
        const ports = list.flatMap((s) => s.rewrite.map((e) => e.port ?? 9876));
        return { present: here, state: state === "current" && todo.length ? "none" : state, ...(state === "old" && { ports }) };
      } catch (err) {
        return { present: here, state: "unreadable", detail: err.message };
      }
    },

    plan(ctx) {
      return preview(ctx, spots(ctx)).map((c) => ({
        do: c.do,
        target: c.file,
        what: c.ai ? `let AI Assistant use "${c.ai}"` : c.do === "create" || !c.names.length ? `add "${ctx.name}"` : `set "${c.names.join('", "')}"`,
      }));
    },

    apply(ctx) {
      const list = spots(ctx);
      const foreign = list.find((s) => s.state === "foreign");
      if (foreign && !ctx.replace.has(key)) throw new Error(`"${ctx.name}" in ${foreign.file} ${foreign.npm ? "runs the AutoDOM that npm installed" : "runs something else"}. It was left as it is`);
      const todo = changes(ctx, list);
      const done = changeFiles(todo, { env: ctx.env });
      done.forEach((d, i) => {
        if (!d.changed) return;
        const { ai, names } = todo[i];
        const text = readText(d.file);
        if (ai) ctx.record.put(key, { target: d.file, entry: ai, written: `enabled:${jetbrains.enabled(text, ai)}`, created: d.created });
        else {
          const format = list.find((s) => s.file === d.file).format;
          for (const s of readServers(format, text)) {
            if (s.scope === null && names.includes(s.name)) ctx.record.put(key, { target: d.file, entry: s.name, written: canonical(s.value), created: d.created });
          }
        }
      });
      return { changed: done.filter((d) => d.changed).map(({ file, created, backup }) => ({ target: file, created, ...(backup && { backup }) })) };
    },

    async verify(ctx) {
      let list;
      let todo;
      try {
        list = spots(ctx);
        todo = preview(ctx, list).filter((c) => c.do !== "none");
      } catch (err) {
        return { state: "failed", text: err.message, fix: [`Correct that line and run ${again(ctx, area)}, or add this yourself:`, ...byHand(ctx, err.location)] };
      }
      const state = stateOf(list);
      if (state === "foreign") {
        return { state: "action", text: area.detect(ctx).detail, fix: [`To replace it, run ${again(ctx, area)} in a terminal. To keep it, choose another name: --name <name>`] };
      }
      if (state === "old") return { state: "action", text: "starts another AutoDOM than this one", fix: [again(ctx, area)] };
      if (state === "none" || todo.length) return { state: "action", text: "AutoDOM is not in its settings", fix: [again(ctx, area)] };
      const off = list.map((s) => aiFile(s)).find((f) => f && existsSync(f) && jetbrains.enabled(readText(f), ctx.name) === false);
      if (off) return { state: "action", text: "AutoDOM is switched off for AI Assistant", fix: [`Settings → Tools → AI Assistant → MCP Servers → enable ${ctx.name}`] };
      const { command } = ctx.launch;
      const needed = ctx.owned ? "autodom" : command;
      if (!ctx.has(needed)) {
        return { state: "action", text: `is set up, but the command ${needed} is not on PATH`, fix: [ctx.owned ? "npm install -g @aswincodes/autodom" : "Install Node.js, or put it on PATH"] };
      }
      const moved = list.find((s) => s.movedBy);
      return { state: "ready", text: `starts AutoDOM${moved ? ` (${moved.movedBy} is set, so its settings are in ${moved.file})` : ""}` };
    },

    remove(ctx) {
      const notes = ctx.record.of(key);
      // Also files that setup wrote while a variable moved the settings.
      const now = places(ctx);
      const known = new Set(now.flatMap((l) => [l.file, aiFile(l)]));
      const format = now.find((l) => !l.legacy && l.format !== "jetbrains-store")?.format;
      const elsewhere = format ? [...new Set(notes.map((n) => n.target))].filter((f) => !known.has(f)).map((file) => ({ file, format })) : [];
      const list = spots(ctx, [...now, ...elsewhere]);
      const removals = [];
      const left = [];
      for (const spot of list) {
        for (const note of notes.filter((n) => n.target === spot.file)) {
          const s = spot.servers.find((x) => x.scope === null && x.name === note.entry);
          if (s && ctx.record.wrote(key, spot.file, s.name, canonical(s.value))) removals.push({ ...entryRemoval(spot, { name: s.name, created: note.created }), name: s.name });
          else if (s) left.push({ target: spot.file, why: `"${s.name}" was changed after setup added it. Take it out yourself if you no longer want it` });
        }
        for (const s of spot.servers) {
          const kind = runs(s, { root: ctx.root, platform: ctx.platform });
          if (!kind || (s.scope === null && notes.some((n) => n.target === spot.file && n.entry === s.name))) continue;
          left.push({ target: spot.file, why: `setup did not add "${s.name}"${s.scope === null ? "" : ` for the project ${s.scope}`}. Take it out yourself if you no longer want it` });
        }
        const ai = aiFile(spot);
        for (const note of notes.filter((n) => ai && n.target === ai)) {
          const now = jetbrains.enabled(readText(ai), note.entry);
          if (now !== null && ctx.record.wrote(key, ai, note.entry, `enabled:${now}`)) removals.push({ ...aiRemoval(ai, { name: note.entry, created: note.created }), name: note.entry });
          else if (now !== null) left.push({ target: ai, why: `"${note.entry}" was changed after setup added it` });
        }
      }
      // Two entries in one file are one change of it.
      const files = [...new Set(removals.map((r) => r.file))].map((file) => {
        const mine = removals.filter((r) => r.file === file);
        return { file, edit: (text) => mine.reduce((t, r) => r.edit(t), text) };
      });
      if (!ctx.dry) {
        changeFiles(files, { env: ctx.env });
        for (const note of notes) if (!left.some((l) => l.target === note.target && l.why.startsWith(`"${note.entry}"`))) ctx.record.drop(key, note.target, note.entry);
      }
      return { removed: files.map((f) => f.file), left };
    },
  });
}

const folderOf = (_ctx, locations) => locations.some((l) => !l.legacy && existsSync(dirname(l.file)));
const inHome = (...parts) => (ctx) => ctx.exists(join(ctx.home, ...parts));
const any = (...tests) => (ctx, locations) => tests.some((t) => t(ctx, locations));
const command = (bin) => (ctx) => ctx.has(bin);

const CLIENTS = [
  { id: "claude-code", name: "Claude Code", present: any((ctx) => movedTo(ctx.env, "CLAUDE_CONFIG_DIR", ctx) !== null, inHome(".claude.json"), inHome(".claude"), command("claude")) },
  { id: "claude-desktop", name: "Claude Desktop", present: folderOf },
  { id: "codex", name: "Codex", present: any(folderOf, command("codex")) },
  { id: "cursor", name: "Cursor", present: any(folderOf, command("cursor")) },
  { id: "vscode", name: "VS Code", present: any(folderOf, command("code")) },
  { id: "jetbrains", name: "JetBrains AI Assistant", present: folderOf },
  { id: "copilot-jetbrains", name: "Copilot in JetBrains", present: folderOf },
  { id: "gemini", name: "Gemini CLI", present: any(folderOf, command("gemini")) },
  { id: "windsurf", name: "Windsurf", present: folderOf },
].map(clientArea);

// ---- skill files --------------------------------------------------------------------------------

const MARK = "Generated from `server/guide.js`";

// user, projectDir: the folder for skills below the home or the project folder; null when there is none
// that the client's own documentation confirms. clients: whose presence ticks it. readsCopyOf: that
// place is read too, so a second copy beside it would only be listed twice.
// moved: [variable, folder below it] when the client has a variable for its folder.
function skillArea({ id, name, user, moved = null, projectDir, clients, aliases = [], readsCopyOf = null }) {
  const area = { kind: "skill", id, name, aliases };
  const key = keyOf(area);
  const base = (ctx) => (ctx.scope === "project" ? ctx.project : ctx.home);
  const movedDir = (ctx) => (moved && ctx.scope !== "project" ? movedTo(ctx.env, moved[0], ctx) : null);
  const target = (ctx) => {
    const other = movedDir(ctx);
    if (other) return join(other, moved[1], "autodom", "SKILL.md");
    const folder = ctx.scope === "project" ? projectDir : user;
    return folder && base(ctx) ? join(base(ctx), folder, "autodom", "SKILL.md") : null;
  };
  const other = () => SKILLS.find((a) => a.id === readsCopyOf);
  const covered = (ctx) => readsCopyOf !== null && (ctx.picked.has(`skill:${readsCopyOf}`) || ["current", "old"].includes(other().detect(ctx).state));

  const look = (ctx) => {
    const file = target(ctx);
    if (!file) return { file, state: "none" };
    let text;
    try {
      text = readText(file);
    } catch (err) {
      return { file, state: "foreign", why: problem(file, err).message };
    }
    if (text === null) return { file, state: "none" };
    const own = ctx.record.wrote(key, file, "SKILL.md", text);
    if (text === skillFile()) return { file, state: "current", own };
    return { file, state: own || text.includes(MARK) ? "old" : "foreign", own };
  };

  return Object.assign(area, {
    detect(ctx) {
      const { file, state } = look(ctx);
      const present = (file !== null || covered(ctx)) && clients.some((c) => CLIENTS.find((a) => a.id === c).detect(ctx).present);
      return { present, state: state === "none" && covered(ctx) ? "current" : state, ...(state === "foreign" && { detail: `${file} is not from AutoDOM` }) };
    },

    plan(ctx) {
      const { file, state } = look(ctx);
      if (covered(ctx)) return [{ do: "none", target: file ?? "", what: `none needed: ${name} reads the copy for ${other().name}` }];
      if (!file) return [{ do: "none", target: "", what: `no folder for all projects is known for ${name}` }];
      if (state === "foreign") throw new Error(`${file} is not from AutoDOM`);
      return [{ do: { none: "create", old: "change", current: "none" }[state], target: file, what: "how to use AutoDOM" }];
    },

    apply(ctx) {
      const { file, state, own } = look(ctx);
      if (covered(ctx) || !file || state === "current") return { changed: [] };
      if (state === "foreign") throw new Error(`${file} is not from AutoDOM. It was left as it is`);
      const text = skillFile();
      const [done] = changeFiles([{ file, edit: () => text, mode: 0o644, backup: !own }], { env: ctx.env });
      ctx.record.put(key, { target: file, entry: "SKILL.md", written: text, created: done.created });
      return { changed: [{ target: file, created: done.created, ...(done.backup && { backup: done.backup }) }] };
    },

    async verify(ctx) {
      const { file, state } = look(ctx);
      const fix = [`${again(ctx, area)}${ctx.scope === "project" ? " --scope project" : ""}`];
      if (covered(ctx)) return { state: "ready", text: `reads the copy for ${other().name}` };
      if (!file) return { state: "action", text: `no folder for all projects is known for ${name}`, fix: [`In a project folder: ${again(ctx, area)} --scope project`] };
      if (state === "foreign") return { state: "action", text: `${file} is not from AutoDOM`, fix: ["Rename its folder, then run setup again"] };
      if (state === "none") return { state: "action", text: "no skill file", fix };
      if (state === "old") return { state: "action", text: "the skill file is of another version", fix };
      return { state: "ready", text: `has the skill file${movedDir(ctx) ? ` (${moved[0]} is set, so it is ${file})` : ""}` };
    },

    remove(ctx) {
      const { file, state, own } = look(ctx);
      // Those of other projects, or from while a variable was set, are only named.
      const here = [target({ ...ctx, scope: "user" }), ctx.project && target({ ...ctx, scope: "project" })];
      const others = ctx.scope === "project" ? [] : ctx.record.of(key).filter((n) => !here.includes(n.target) && existsSync(n.target)).map((n) => ({ target: n.target, why: "it is in another folder. Delete it yourself, or run this there" }));
      if (!file || state === "none") {
        if (file && !ctx.dry) ctx.record.drop(key, file, "SKILL.md");
        return { removed: [], left: others };
      }
      if (!own) return { removed: [], left: [...others, { target: file, why: ctx.record.find(key, file) ? "it was changed after setup wrote it. Delete it yourself if you no longer want it" : "setup did not write it. Delete it yourself if you no longer want it" }] };
      if (!ctx.dry) {
        changeFiles([{ file, edit: () => null }], { env: ctx.env });
        removeEmpty(dirname(file), movedDir(ctx) ?? base(ctx));
        ctx.record.drop(key, file, "SKILL.md");
      }
      return { removed: [file], left: others };
    },
  });
}

const SKILLS = [
  { id: "claude-code", name: "Claude Code", user: ".claude/skills", moved: ["CLAUDE_CONFIG_DIR", "skills"], projectDir: ".claude/skills", clients: ["claude-code"] },
  { id: "agents", name: "Codex, Gemini CLI, Windsurf", user: ".agents/skills", projectDir: ".agents/skills", clients: ["codex", "gemini", "windsurf"], aliases: ["codex", "gemini", "windsurf"] },
  // cursor.com's page on skills now leads to another product's documentation (1 January 2027), so a
  // folder of Cursor's for all projects is not confirmed.
  { id: "cursor", name: "Cursor", user: null, projectDir: ".cursor/skills", clients: ["cursor"], readsCopyOf: "claude-code" },
  { id: "copilot", name: "Copilot in VS Code", user: ".copilot/skills", moved: ["COPILOT_HOME", "skills"], projectDir: ".github/skills", clients: ["vscode"] },
].map(skillArea);

export const AREAS = [...BROWSER_AREAS, ...CLIENTS, ...SKILLS];
