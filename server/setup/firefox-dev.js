// The mode dev-persistent: the unsigned add-on in a Firefox profile of its own, <data folder>/firefox-dev,
// in an edition that takes one (firefox.js). And what Firefox's own files say about the add-on, for status.
//
//   firefox-dev/autodom.json   { id, program, edition, version }: which Firefox it was made with. It is written
//                              first, so it also marks a folder whose setup was broken off as AutoDOM's
//   firefox-dev/profile/       given to Firefox with --profile, so Firefox's list of profiles stays as it is
//
// Only this profile gets the setting that allows unsigned add-ons. No other profile is ever written to.
import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { renameWithRetrySync } from "../app-home.js";
import { FIREFOX_EXTENSION_ID, guardTest } from "../native-host-install.js";
import { writeOwn } from "./client-files.js";
import { EDITIONS, firefoxAt, nameOf, takesUnsigned } from "./firefox.js";

const AREA = "browser:firefox"; // its name in the record
const ENTRY = "profile";
const PREFS = {
  "xpinstall.signatures.required": false,
  // Firefox turns off what it finds in a profile's folder until the user agrees (1 is that place). Without 1
  // here, the add-on works at once; the other places (2, 4, 8) keep their question.
  "extensions.autoDisableScopes": 14,
  // Look into that folder at each start, or a newer add-on would not be seen.
  "extensions.startupScanScopes": 1,
};

const dirOf = (ctx) => join(dirname(ctx.record.file), "firefox-dev");
const profileOf = (ctx) => join(dirOf(ctx), "profile");

// Setup writes here, and Firefox would too: through a link that could be any other profile.
function linkIn(ctx) {
  const profile = profileOf(ctx);
  return [dirOf(ctx), profile, join(profile, "extensions"), join(profile, "user.js")].find((path) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) ?? null;
}

/**
 * The dev profile: { state: "none" | "ours" | "begun" | "foreign", dir, note? }. ours: setup made it, by its
 * record. begun: it has AutoDOM's mark, but is not in the record: setup was broken off, or the record is
 * damaged. Setup may go on with it; only the user deletes it.
 */
export function devProfile(ctx) {
  const dir = dirOf(ctx);
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info) return { state: "none", dir };
  let note = null;
  try {
    note = JSON.parse(readFileSync(join(dir, "autodom.json"), "utf8"));
  } catch {
    // none, or not ours
  }
  if (!info.isDirectory()) return { state: "foreign", dir };
  if (typeof note?.id === "string" && typeof note.program === "string") return { state: ctx.record.wrote(AREA, dir, ENTRY, note.id) ? "ours" : "begun", dir, note };
  // Broken off before the mark was written.
  const names = readdirSync(dir);
  const empty = names.every((n) => n === "autodom.json" && lstatSync(join(dir, n)).size === 0);
  return { state: empty ? "none" : "foreign", dir };
}

/** Makes the profile, or renews the add-on in it. Throws, and leaves nothing new behind. */
export function makeDevProfile(ctx, firefox) {
  if (!takesUnsigned(firefox.edition)) throw new Error(`${nameOf(firefox)} keeps no unsigned add-on`);
  const before = devProfile(ctx);
  const { dir } = before;
  if (before.state === "foreign") throw new Error(`${dir} is there, and setup did not make it. Move it away first`);
  const link = linkIn(ctx);
  if (link) throw new Error(`${link} is a link to another place. Setup does not write through it`);
  guardTest([dir], ctx.env, false, "make a Firefox profile on this machine");
  const built = ctx.buildFirefox(ctx.root);
  const id = before.note?.id ?? randomUUID();
  const extensions = join(profileOf(ctx), "extensions");
  const mark = `${JSON.stringify({ id, program: firefox.app ?? firefox.path, edition: firefox.edition, version: firefox.version }, null, 2)}\n`;
  try {
    if (before.state === "none") {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, "autodom.json"), mark, { mode: 0o600 });
    }
    for (const d of [dir, profileOf(ctx), extensions]) {
      mkdirSync(d, { recursive: true, mode: 0o700 });
      if (ctx.platform !== "win32") chmodSync(d, 0o700);
    }
    writeOwn(join(profileOf(ctx), "user.js"), Object.entries(PREFS).map(([name, value]) => `user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});\n`).join(""), ctx.env);
    const file = join(extensions, `${FIREFOX_EXTENSION_ID}.xpi`);
    copyFileSync(built, `${file}.tmp`);
    renameWithRetrySync(`${file}.tmp`, file);
    writeOwn(join(dir, "autodom.json"), mark, ctx.env);
    ctx.record.put(AREA, { target: dir, entry: ENTRY, written: id, created: true });
  } catch (err) {
    if (before.state === "none") rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  return { target: dir, created: before.state === "none" };
}

/**
 * What starts the Firefox of the dev profile: { command } or { problem }. The edition is read again each
 * time: the program may be another one by now.
 */
export function devStart(ctx) {
  const dev = devProfile(ctx);
  if (dev.state === "begun") return { problem: `${dev.dir} was not finished, or setup's record of it is damaged`, none: true };
  if (dev.state !== "ours") return { problem: "There is no Firefox profile with AutoDOM here that setup made", none: true };
  const link = linkIn(ctx);
  if (link) return { problem: `${link} is a link to another place, so Firefox is not started with it` };
  const firefox = firefoxAt(ctx, dev.note.program);
  if (!firefox) return { problem: `The Firefox it was made with is not there any more: ${dev.note.program}` };
  if (!takesUnsigned(firefox.edition)) return { problem: `${dev.note.program} is ${EDITIONS[firefox.edition]} now, which keeps no unsigned add-on. It was ${EDITIONS[dev.note.edition] ?? "another edition"}` };
  return { firefox, command: { cmd: firefox.path, args: ["--profile", profileOf(ctx)], options: { detached: true } } };
}

/** `autodom firefox`. True when it was started. */
export async function openDevFirefox(ctx, run) {
  const { command, firefox, problem, none } = devStart(ctx);
  const make = `autodom setup --browsers firefox --firefox-mode dev-persistent${ctx.owned ? "   (in a clone of the repository: ./setup.sh with the same options)" : ""}`;
  if (problem) {
    ctx.say(`  ✗ ${problem}`);
    ctx.say(`      ${none ? "It is made (or finished), for Firefox ESR, Developer Edition or Nightly, with" : "To make it again with another Firefox"}: ${make}`);
    return false;
  }
  guardTest([profileOf(ctx)], ctx.env, false, "start Firefox");
  const ok = await run(command.cmd, command.args, command.options).catch(() => false);
  ctx.say(ok ? `  ✓ ${nameOf(firefox)} was started with the profile in ${dirOf(ctx)}. Your other profiles are not touched` : `  ✗ ${command.cmd} could not be started`);
  return ok;
}

/** What an uninstall takes away: [] when setup made none. left: one that it did not make. */
export function removeDevProfile(ctx, dry) {
  const { state, dir } = devProfile(ctx);
  const noted = ctx.record.find(AREA, dir, ENTRY);
  if (state !== "ours") {
    if (!dry && noted && state === "none") ctx.record.drop(AREA, dir, ENTRY);
    const why =
      state === "begun" ? "it has AutoDOM's mark, but it is not in setup's record. If you do not need it, delete it yourself"
      : state === "foreign" && (noted || ctx.record.isDamaged()) ? "it is not as setup made it"
      : null;
    return { removed: [], left: why ? [{ target: dir, why }] : [] };
  }
  if (!dry) {
    guardTest([dir], ctx.env, false, "remove a Firefox profile");
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    ctx.record.drop(AREA, dir, ENTRY);
  }
  return { removed: [`${dir} (deletes the whole folder: the Firefox profile that setup made, with all that was done in it. Close that Firefox first)`], left: [] };
}

// ─── What Firefox notes about the add-on ─────────────────────

// Firefox's own folders: each has a profiles.ini, and most profiles are below it.
function firefoxFolders({ platform, home, env }) {
  if (platform === "darwin") return [join(home, "Library", "Application Support", "Firefox")];
  if (platform === "win32") return [join(env.APPDATA || join(home, "AppData", "Roaming"), "Mozilla", "Firefox")];
  return [
    join(home, ".mozilla", "firefox"),
    join(env.XDG_CONFIG_HOME || join(home, ".config"), "mozilla", "firefox"),
    join(home, "snap", "firefox", "common", ".mozilla", "firefox"),
    join(home, ".var", "app", "org.mozilla.firefox", ".mozilla", "firefox"),
  ];
}

const missing = (err) => err?.code === "ENOENT" || err?.code === "ENOTDIR";

// The profiles of the user: those in the usual place, and those that profiles.ini names, which may be
// anywhere. Of that file only Path and IsRelative are used. Throws when one of them cannot be read.
function userProfiles(ctx) {
  const found = new Set();
  for (const folder of firefoxFolders(ctx)) {
    for (const top of [folder, join(folder, "Profiles")]) {
      try {
        for (const e of readdirSync(top, { withFileTypes: true })) if (e.isDirectory() || e.isSymbolicLink()) found.add(join(top, e.name));
      } catch (err) {
        if (!missing(err)) throw err;
      }
    }
    let ini;
    try {
      ini = readFileSync(join(folder, "profiles.ini"), "utf8");
    } catch (err) {
      if (missing(err)) continue;
      throw err;
    }
    for (const section of ini.split(/^\s*\[/m)) {
      const path = /^Path=(.+?)\s*$/m.exec(section)?.[1];
      if (!path) continue;
      const profile = /^IsRelative=0\s*$/m.test(section) || isAbsolute(path) ? path : resolve(folder, path);
      guardTest([profile], ctx.env, false, "read the Firefox profiles of this machine");
      // One elsewhere may be on a disk that is not there now: then it is not known what is in it.
      if (!resolve(profile).startsWith(folder + sep)) readdirSync(profile);
      found.add(resolve(profile));
    }
  }
  return [...found];
}

// Our add-on where it is installed and turned on: { signed, version }, else null. Nothing else of the file,
// which lists every add-on of the user's, leaves this function. Throws when the file is there and cannot be read.
function addonIn(profile) {
  let text;
  try {
    text = readFileSync(join(profile, "extensions.json"), "utf8");
  } catch (err) {
    if (missing(err)) return null; // a new profile, or none
    throw err;
  }
  const ours = JSON.parse(text).addons.find((a) => a?.id === FIREFOX_EXTENSION_ID && a.location === "app-profile" && a.active === true);
  return ours ? { signed: typeof ours.signedState === "number" ? ours.signedState >= 1 : null, version: ours.version } : null; // AddonManager.SIGNEDSTATE_*: 0 unsigned, below 0 not valid, null not checked
}

/**
 * How the add-on that is in use got into Firefox: "temporary", "signed", "unsigned-dev", "unsigned", or null
 * when that is not known. about: what the linked add-on says of itself, { install, version }, which does not
 * include a signature. "signed" only when exactly one profile that Firefox lists (or the dev profile) has the
 * add-on, in the version that is linked, and every one is readable. A profile that Firefox does not list
 * cannot be seen.
 */
export function modeInUse(ctx, { install, version } = {}) {
  if (install === "temporary") return "temporary";
  if (install !== "installed" || !version) return null;
  guardTest([dirOf(ctx), ...firefoxFolders(ctx)], ctx.env, false, "read the Firefox profiles of this machine");
  try {
    const own = profileOf(ctx);
    const dev = devProfile(ctx).state;
    // Firefox writes its list a moment after the first start: until then the dev profile may be the one in use.
    if (dev !== "none" && !existsSync(join(own, "extensions.json"))) return null;
    const found = [...new Set([...userProfiles(ctx), own])].map((profile) => ({ profile, addon: addonIn(profile) })).filter((x) => x.addon);
    if (found.length !== 1 || found[0].addon.version !== version || found[0].addon.signed === null) return null;
    if (found[0].addon.signed) return "signed";
    return found[0].profile === own && dev === "ours" ? "unsigned-dev" : "unsigned";
  } catch (err) {
    if (err?.code === "AUTODOM_TEST_GUARD") throw err;
    return null; // without a word of the error, which could quote the file
  }
}
