// Everything `autodom setup` can set up: each browser, each MCP client, each place for the skill file.
// One entry per area, and the flow (flow.js) knows nothing of any single one: a new browser, client or
// place is one more line in a list here.
//
//   { kind: "browser" | "client" | "skill", id, name,
//     detect(ctx)  -> { present, state: "none" | "current" | "old" | "odd" | "foreign" | "unreadable", detail?, hint?,
//                       ports?: those of the old entries, where an old server may run,
//                       others?: old entries of another name, [{ id, name, scope, port, file }] }
//     ask?(ctx, { prompt, old }) -> false when the user stopped: what has to be known before plan. No prompt: no questions
//     plan(ctx)    -> [{ do: "create" | "change" | "register" | "none", target, what }]
//     apply(ctx)   -> { changed: [{ target, created, backup? }] }; throws, with everything as it was
//     isDone?(ctx) -> its extension is linked already: no guide is needed
//     guide?(ctx)  -> what the user has to do in the browser, and how to tell that it is done
//     verify(ctx)  -> { state: "ready" | "action" | "failed", text, fix?: string[] }
//     remove(ctx)  -> { removed: [target], left: [{ target, why }], backups: [file] } }   ctx.dry: only says it
//
// old: of an AutoDOM, but of another folder, port or version. odd: starts an AutoDOM in a form that setup
// does not change, such as through a shell. foreign: somebody else's under our name.
//
// ctx holds every path and outside effect, so that tests never reach the real machine:
//   platform, home, env, root (this AutoDOM), extensionDir, owned (npm install) or a clone,
//   launch { command, args } (how a client starts AutoDOM), port, portGiven, name (of the entry),
//   scope ("user" | "project") and project (its folder) for skills, record (record.js),
//   picked and replace (sets of keyOf(area): what was ticked, and which foreign entry may go),
//   repoint (set of the ids in `others` that may start this AutoDOM),
//   local(path): the path itself; tests of Windows on another system turn its slashes,
//   has(bin), exists(path), and for browsers what browser-areas.js says.
import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { skillFile } from "../guide.js";
import { BROWSER_AREAS } from "./browser-areas.js";
import { changeFiles, readText, removeEmpty } from "./client-files.js";
import { jetbrains, Unreadable } from "./config-text.js";
import { aiFile, aiRemoval, canonical, canSetPort, configLocations, describeChange, entryChange, entryRemoval, launchOn, movedTo, parsePort, readServers, rewritten, runs } from "./ide-configs.js";

/** An area's name in the record and in ctx.picked. */
export const keyOf = (area) => `${area.kind}:${area.id}`;

const again = (ctx, area) => `autodom setup --${area.kind}s ${area.id}${ctx.name === "autodom" ? "" : ` --name ${ctx.name}`}`;

// ---- MCP clients --------------------------------------------------------------------------------

// Why a file cannot be used, in words that quote nothing of it.
const problem = (file, err) => new Error(err instanceof Unreadable ? `${file}: line ${err.line} cannot be read` : `${file}: ${err.code ?? err.message}`);

// For an area that is set up where its client does not look now.
const otherPlace = (client, written, now, variable, isSet) => ({
  state: "action",
  text: isSet ? `setup wrote to ${written}, but ${variable} is set here, so ${now} is looked at` : `setup wrote to ${written}, but here ${now} is looked at, because ${variable} is not set`,
  fix: [isSet ? `If you start ${client} without ${variable}, take it away in this terminal and look again` : `If you start ${client} with ${variable}, set it in this terminal too and look again`],
});

const isOff = (s) => s?.value?.enabled === false || s?.value?.disabled === true;

// What one settings file says about AutoDOM: { file, format, …, servers, mine, state, rewrite: the entries
// that will start this AutoDOM or get another port, others: old ones of another name, add: whether ours
// is missing, used: the one that starts AutoDOM }.
function look(ctx, location) {
  const spot = { ...location, servers: [], mine: null, rewrite: [], others: [], add: false };
  const text = readText(location.file);
  if (text !== null) spot.servers = readServers(location.format, text);
  const kinds = new Map(spot.servers.map((s) => [s, runs(s, { root: ctx.root, platform: ctx.platform, canKeepOptions: ctx.launch.command === "node" })]));
  // A clone does not take over an entry that runs the AutoDOM of npm: it is not old, and not ours.
  const works = (s) => kinds.get(s) === "here" || (kinds.get(s) === "npm" && ctx.owned);
  const portOf = (s) => parsePort(s.args ?? []) ?? 9876;
  const samePort = (s) => !ctx.portGiven || portOf(s) === ctx.port;
  const own = spot.servers.filter((s) => s.scope === null);
  spot.mine = own.find((s) => s.name === ctx.name) ?? null;
  for (const s of spot.servers) {
    const old = kinds.get(s) === "old";
    if (kinds.get(s) === "odd") {
      if (s !== spot.mine) spot.others.push({ ...location, id: JSON.stringify([location.file, s.scope, s.name]), name: s.name, scope: s.scope, port: 9876, odd: true });
      continue;
    }
    if (!old && !(s === spot.mine && works(s) && !samePort(s))) continue;
    const entry = { ...location, id: JSON.stringify([location.file, s.scope, s.name]), name: s.name, scope: s.scope, oldCommand: s.command, oldArgs: s.args ?? [], port: portOf(s), works: !old, askedPort: s === spot.mine && ctx.portGiven ? ctx.port : null };
    // Of another name, such as autodom-dev: the user's own choice, so it is asked about by itself.
    if (s.name !== ctx.name) spot.others.push(entry);
    if (s.name === ctx.name || ctx.repoint?.has(entry.id)) spot.rewrite.push(entry);
  }
  const top = spot.rewrite.filter((e) => e.scope === null);
  const good = own.find((s) => works(s) && samePort(s));
  if (location.legacy) spot.state = spot.rewrite.length ? "old" : "current";
  else if (spot.mine && (kinds.get(spot.mine) === "odd" || (works(spot.mine) && !samePort(spot.mine) && !canSetPort(spot.mine)))) spot.state = "odd";
  else if (spot.mine && !works(spot.mine) && kinds.get(spot.mine) !== "old") {
    spot.state = "foreign";
    spot.npm = kinds.get(spot.mine) === "npm";
  } else if (spot.rewrite.length) spot.state = "old";
  else spot.state = good ? "current" : "none";
  spot.used = (spot.mine && works(spot.mine) ? spot.mine : good) ?? null;
  spot.add = !location.legacy && !spot.mine && !good && !top.length;
  return spot;
}

// The first that is true of one of the files is true of the client.
const ORDER = ["foreign", "odd", "old", "none", "current"];

function clientArea({ id, name, present }) {
  const area = { kind: "client", id, name };
  const key = keyOf(area);
  const places = (ctx) => configLocations({ platform: ctx.platform, home: ctx.home, env: ctx.env, readdir: (d) => readdirSync(ctx.local(d)) }).filter((l) => l.client === id).map((l) => ({ ...l, file: ctx.local(l.file) }));

  // Every file of the client, read. Throws for one that cannot be read; a legacy one is skipped then.
  const spots = (ctx) =>
    places(ctx).flatMap((l) => {
      try {
        return [look(ctx, l)];
      } catch (err) {
        if (l.legacy) return [];
        throw Object.assign(problem(l.file, err), { location: l });
      }
    });

  // What has to be done to each file, as changes for client-files.js. names: the entries of the user's
  // own scope that are written; what: the same in words.
  const changes = (ctx, list) =>
    list.flatMap((spot) => {
      const launch = launchOn(ctx.launch, ctx.port);
      const ours = spot.state === "foreign" || spot.add ? entryChange(spot, { name: ctx.name, launch, replace: spot.state === "foreign" })[0] : null;
      const edits = [...spot.rewrite.map((e) => (text) => rewritten(e, text, ctx.launch)), ...(ours ? [ours.edit] : [])];
      const ai = aiFile(spot);
      const used = ours ? ctx.name : (spot.mine?.name ?? spot.rewrite.find((e) => e.scope === null)?.name);
      return [
        ...(edits.length
          ? [{
              file: spot.file,
              names: [...spot.rewrite.filter((e) => e.scope === null).map((e) => e.name), ...(ours ? [ctx.name] : [])],
              what: [...spot.rewrite.map((e) => describeChange(e, ctx.launch)), ...(ours ? [spot.add ? `add "${ctx.name}"` : `replace "${ctx.name}"`] : [])].join("; "),
              edit: (text) => edits.reduce((t, edit) => edit(t), text),
            }]
          : []),
        ...(ai && !spot.legacy && used ? [{ file: ai, ai: used, what: `let AI Assistant use "${used}"`, edit: (text) => jetbrains.enable(text, used) }] : []),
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

  // Never with the command: it can hold secrets, and what it starts is not known for sure.
  const oddText = (ctx, list) => `"${ctx.name}" in ${list.find((s) => s.state === "odd").file} starts an old AutoDOM, or this one, in a way setup does not change`;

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

  // Setup wrote the entry into another file than the one that is read now.
  const elsewhereOf = (ctx, list) => {
    const spot = list.find((s) => s.variable);
    const note = spot && ctx.record.of(key).find((n) => n.target !== spot.file && existsSync(n.target));
    return note ? otherPlace(name, note.target, spot.file, spot.variable, spot.movedBy) : null;
  };

  return Object.assign(area, {
    detect(ctx) {
      const here = present(ctx, places(ctx));
      try {
        const list = spots(ctx);
        const todo = preview(ctx, list).filter((c) => c.do !== "none");
        const others = list.flatMap((s) => s.others).map(({ id: entry, name: called, scope, port, file, odd }) => ({ id: entry, name: called, scope, port, file, ...(odd && { odd }) }));
        const state = stateOf(list);
        const more = others.length ? { others } : {};
        if (state === "odd") return { present: here, state, detail: oddText(ctx, list), ...more };
        if (state === "foreign") {
          const spot = list.find((s) => s.state === "foreign");
          return { present: here, state, detail: spot.npm ? `"${ctx.name}" in ${spot.file} runs the AutoDOM that npm installed` : `"${ctx.name}" in ${spot.file} runs something else`, ...more };
        }
        const ports = list.flatMap((s) => s.rewrite.filter((e) => !e.works).map((e) => e.port));
        return { present: here, state: state === "current" && todo.length ? "none" : state, ...(state === "old" && { ports }), ...more };
      } catch (err) {
        return { present: here, state: "unreadable", detail: err.message };
      }
    },

    plan(ctx) {
      const list = spots(ctx);
      if (stateOf(list) === "odd") throw new Error(oddText(ctx, list));
      return preview(ctx, list).map((c) => ({ do: c.do, target: c.file, what: c.what }));
    },

    apply(ctx) {
      const list = spots(ctx);
      const foreign = list.find((s) => s.state === "foreign");
      if (foreign && !ctx.replace.has(key)) throw new Error(`"${ctx.name}" in ${foreign.file} ${foreign.npm ? "runs the AutoDOM that npm installed" : "runs something else"}. It was left as it is`);
      if (list.some((s) => s.state === "odd")) throw new Error(oddText(ctx, list));
      const todo = changes(ctx, list);
      // What was written is noted in the same step: without the note the files are put back.
      const commit = (done) => {
        const put = done.flatMap((d, i) => {
          if (!d.changed) return [];
          const { ai, names } = todo[i];
          const text = readText(d.file);
          const more = { target: d.file, created: d.created, backup: d.backup, folder: d.folder };
          if (ai) return [{ ...more, entry: ai, written: `enabled:${jetbrains.enabled(text, ai)}` }];
          const spot = list.find((s) => s.file === d.file);
          return readServers(spot.format, text).filter((s) => s.scope === null && names.includes(s.name)).map((s) => {
            const was = spot.servers.find((x) => x.scope === null && x.name === s.name);
            const note = ctx.record.find(key, d.file, s.name);
            const ours = !was || (note?.kind !== "changed" && ctx.record.wrote(key, d.file, s.name, canonical(was.value)));
            return { ...more, entry: s.name, written: canonical(s.value), kind: ours ? "added" : "changed" };
          });
        });
        ctx.record.update(key, { put });
      };
      const done = changeFiles(todo, { env: ctx.env, commit });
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
      if (state === "odd") return { state: "action", text: oddText(ctx, list), fix: ["To start this one, put this in its place yourself:", ...byHand(ctx, list.find((s) => s.state === "odd"))] };
      const aside = state === "none" && elsewhereOf(ctx, list);
      if (aside) return aside;
      if (state === "old") return { state: "action", text: "starts another AutoDOM than this one", fix: [again(ctx, area)] };
      if (state === "none" || todo.length) return { state: "action", text: "AutoDOM is not in its settings", fix: [again(ctx, area)] };
      const off = list.find((s) => isOff(s.used));
      if (off) return { state: "action", text: "AutoDOM is switched off in its settings", fix: [`Switch "${off.used.name}" on in ${off.file}`] };
      const noAi = list.find((s) => aiFile(s) && s.used && jetbrains.enabled(readText(aiFile(s)), s.used.name) === false);
      if (noAi) return { state: "action", text: "AutoDOM is switched off for AI Assistant", fix: [`Settings → Tools → AI Assistant → MCP Servers → enable ${noAi.used.name}`] };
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
      const now = places(ctx);
      const known = new Set(now.flatMap((l) => [l.file, aiFile(l)]));
      const left = [];
      const list = spots(ctx);
      // Files that setup wrote while a variable moved the settings, or of an IDE that is no longer there.
      const format = now.find((l) => !l.legacy)?.format ?? (id === "jetbrains" ? "jetbrains-store" : null);
      for (const file of new Set(notes.map((n) => n.target))) {
        if (known.has(file) || basename(file) === "llm.mcpServers.xml") continue;
        try {
          list.push(look(ctx, { client: id, format, file }));
        } catch (err) {
          left.push({ target: file, why: problem(file, err).message });
        }
      }
      const removals = [];
      const gone = []; // notes that are done with
      for (const spot of list) {
        const mine = notes.filter((n) => n.target === spot.file);
        for (const note of mine) {
          const s = spot.servers.find((x) => x.scope === null && x.name === note.entry);
          const how = note.backup ? ` How it was: ${note.backup}` : "";
          if (!s) gone.push(note);
          else if (note.kind === "changed") left.push({ target: spot.file, why: `"${s.name}" was there before setup, which only changed what it starts. Take it out yourself if you no longer want it.${how}` });
          else if (!ctx.record.wrote(key, spot.file, s.name, canonical(s.value))) left.push({ target: spot.file, why: `"${s.name}" was changed after setup added it. Take it out yourself if you no longer want it` });
          else {
            removals.push({ ...entryRemoval(spot, { name: s.name, created: note.created }), note });
            gone.push(note);
          }
        }
        for (const s of spot.servers) {
          const kind = runs(s, { root: ctx.root, platform: ctx.platform });
          if (!kind || (s.scope === null && mine.some((n) => n.entry === s.name))) continue;
          left.push({ target: spot.file, why: `setup did not add "${s.name}"${s.scope === null ? "" : ` for the project ${s.scope}`}. Take it out yourself if you no longer want it` });
        }
        const ai = aiFile(spot);
        for (const note of notes.filter((n) => ai && n.target === ai)) {
          const on = jetbrains.enabled(readText(ai), note.entry);
          const stays = spot.servers.some((s) => s.name === note.entry) && !removals.some((r) => r.file === spot.file && r.note.entry === note.entry);
          if (on === null) gone.push(note);
          else if (stays) continue; // its server stays, so what it may be used for does too
          else if (ctx.record.wrote(key, ai, note.entry, `enabled:${on}`)) {
            removals.push({ ...aiRemoval(ai, { name: note.entry, created: note.created }), note });
            gone.push(note);
          } else left.push({ target: ai, why: `"${note.entry}" was changed after setup added it` });
        }
      }
      // Two entries in one file are one change of it.
      const files = [...new Set(removals.map((r) => r.file))].map((file) => {
        const mine = removals.filter((r) => r.file === file);
        return { file, edit: (text) => mine.reduce((t, r) => r.edit(t), text) };
      });
      let backups = [];
      if (!ctx.dry) {
        const done = changeFiles(files, { env: ctx.env, commit: () => ctx.record.update(key, { drop: gone }) });
        backups = done.map((d) => d.backup).filter(Boolean);
        for (const { file } of done.filter((d) => d.removed)) removeMade(file, removals.find((r) => r.file === file).note);
      }
      return { removed: files.map((f) => f.file), left, backups };
    },
  });
}

// The folders that setup made for a file that is gone now, as far as they are empty.
function removeMade(file, note) {
  if (note.folder) removeEmpty(dirname(file), dirname(note.folder));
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
      const none = file === null && !covered(ctx);
      const present = !none && clients.some((c) => CLIENTS.find((a) => a.id === c).detect(ctx).present);
      return { present, state: state === "none" && covered(ctx) ? "current" : state, ...(state === "foreign" && { detail: `${file} is not from AutoDOM` }), ...(none && { hint: "only for one project: no folder for all projects is confirmed" }) };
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
      // One that was there and is not setup's, such as a copy made by hand, stays the user's.
      const kind = ctx.record.find(key, file)?.kind ?? (state === "old" ? "changed" : "added");
      const commit = ([d]) => ctx.record.put(key, { target: file, entry: "SKILL.md", written: text, created: d.created, kind, backup: d.backup, folder: d.folder, scope: ctx.scope });
      const [done] = changeFiles([{ file, edit: () => text, mode: 0o644, backup: !own }], { env: ctx.env, commit });
      return { changed: [{ target: file, created: done.created, ...(done.backup && { backup: done.backup }) }] };
    },

    async verify(ctx) {
      const { file, state } = look(ctx);
      const fix = [`${again(ctx, area)}${ctx.scope === "project" ? " --scope project" : ""}`];
      if (covered(ctx)) return { state: "ready", text: `reads the copy for ${other().name}` };
      if (!file) return { state: "action", text: `no folder for all projects is known for ${name}`, fix: [`In a project folder: ${again(ctx, area)} --scope project`] };
      if (state === "foreign") return { state: "action", text: `${file} is not from AutoDOM`, fix: ["Rename its folder, then run setup again"] };
      const aside = state === "none" && moved && ctx.scope !== "project" && ctx.record.of(key).find((n) => n.scope === "user" && n.target !== file && existsSync(n.target));
      if (aside) return otherPlace(name, aside.target, file, moved[0], movedDir(ctx) !== null);
      if (state === "none") return { state: "action", text: "no skill file", fix };
      if (state === "old") return { state: "action", text: "the skill file is of another version", fix };
      return { state: "ready", text: `has the skill file${movedDir(ctx) ? ` (${moved[0]} is set, so it is ${file})` : ""}` };
    },

    remove(ctx) {
      const { file, state, own } = look(ctx);
      // Those of other projects, or from while a variable was set, are only named.
      const here = [target({ ...ctx, scope: "user" }), ctx.project && target({ ...ctx, scope: "project" })];
      const others = ctx.scope === "project" ? [] : ctx.record.of(key).filter((n) => !here.includes(n.target) && existsSync(n.target)).map((n) => ({ target: n.target, why: "it is in another folder. Delete it yourself, or run this there" }));
      const note = file && ctx.record.find(key, file);
      const stays = (why) => ({ removed: [], left: [...others, { target: file, why }], backups: [] });
      if (!file || state === "none") {
        if (note && !ctx.dry) ctx.record.drop(key, file, "SKILL.md");
        return { removed: [], left: others, backups: [] };
      }
      if (!note) return stays("setup did not write it. Delete it yourself if you no longer want it");
      if (note.kind === "changed") return stays(`it was there before setup, which only renewed it. Delete it yourself if you no longer want it.${note.backup ? ` How it was: ${note.backup}` : ""}`);
      if (!own) return stays("it was changed after setup wrote it. Delete it yourself if you no longer want it");
      if (!ctx.dry) {
        changeFiles([{ file, edit: () => null }], { env: ctx.env, commit: () => ctx.record.drop(key, file, "SKILL.md") });
        removeMade(file, note);
      }
      return { removed: [file], left: others, backups: [] };
    },
  });
}

const SKILLS = [
  { id: "claude-code", name: "Claude Code", user: ".claude/skills", moved: ["CLAUDE_CONFIG_DIR", "skills"], projectDir: ".claude/skills", clients: ["claude-code"] },
  { id: "agents", name: "Codex, Gemini CLI, Windsurf", user: ".agents/skills", projectDir: ".agents/skills", clients: ["codex", "gemini", "windsurf"], aliases: ["codex", "gemini", "windsurf"] },
  // cursor.com's page on skills now leads to another product's documentation (1 January 2027), so a
  // folder of Cursor's for all projects is not confirmed.
  { id: "cursor", name: "Cursor", user: null, projectDir: ".cursor/skills", clients: ["cursor"], readsCopyOf: "claude-code" },
  { id: "copilot", name: "Copilot in VS Code", user: ".copilot/skills", projectDir: ".github/skills", clients: ["vscode"] },
].map(skillArea);

export const AREAS = [...BROWSER_AREAS, ...CLIENTS, ...SKILLS];
