// The mode dev-persistent: the unsigned add-on in a Firefox profile of its own, <data folder>/firefox-dev,
// in an edition that takes one (firefox.js). And what Firefox's own files say about the add-on, for status.
//
//   firefox-dev/autodom.json   { id, program, edition, version }: which Firefox it was made with
//   firefox-dev/profile/       given to Firefox with --profile, so Firefox's list of profiles stays as it is
//
// Only this profile gets the setting that allows unsigned add-ons. No other profile is ever written to.
import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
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

/** The dev profile: { state: "none" | "ours" | "foreign", dir, note? }. ours: setup made it, by its record. */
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
  const ours = info.isDirectory() && typeof note?.id === "string" && typeof note.program === "string" && ctx.record.wrote(AREA, dir, ENTRY, note.id);
  return ours ? { state: "ours", dir, note } : { state: "foreign", dir };
}

/** Makes the profile, or renews the add-on in it. Throws, and leaves nothing new behind. */
export function makeDevProfile(ctx, firefox) {
  if (!takesUnsigned(firefox.edition)) throw new Error(`${nameOf(firefox)} keeps no unsigned add-on`);
  const before = devProfile(ctx);
  const { dir } = before;
  if (before.state === "foreign") throw new Error(`${dir} is there, and setup did not make it. Move it away first`);
  guardTest([dir], ctx.env, false, "make a Firefox profile on this machine");
  const built = ctx.buildFirefox(ctx.root);
  const id = before.note?.id ?? randomUUID();
  const extensions = join(profileOf(ctx), "extensions");
  try {
    for (const d of [dir, profileOf(ctx), extensions]) {
      mkdirSync(d, { recursive: true, mode: 0o700 });
      if (ctx.platform !== "win32") chmodSync(d, 0o700);
    }
    writeOwn(join(profileOf(ctx), "user.js"), Object.entries(PREFS).map(([name, value]) => `user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});\n`).join(""), ctx.env);
    const file = join(extensions, `${FIREFOX_EXTENSION_ID}.xpi`);
    copyFileSync(built, `${file}.tmp`);
    renameWithRetrySync(`${file}.tmp`, file);
    writeOwn(join(dir, "autodom.json"), `${JSON.stringify({ id, program: firefox.app ?? firefox.path, edition: firefox.edition, version: firefox.version }, null, 2)}\n`, ctx.env);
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
  if (dev.state !== "ours") return { problem: "There is no Firefox profile with AutoDOM here that setup made", none: true };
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
    ctx.say(`      ${none ? "It is made, for Firefox ESR, Developer Edition or Nightly, with" : "To make it again with another Firefox"}: ${make}`);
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
    return { removed: [], left: noted && state === "foreign" ? [{ target: dir, why: "it is not as setup made it" }] : [] };
  }
  if (!dry) {
    guardTest([dir], ctx.env, false, "remove a Firefox profile");
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    ctx.record.drop(AREA, dir, ENTRY);
  }
  return { removed: [`${dir} (deletes the whole folder: the Firefox profile that setup made, with all that was done in it. Close that Firefox first)`], left: [] };
}

// ─── What Firefox notes about the add-on ─────────────────────

// Where Firefox keeps the user's profiles, one folder each.
function profileFolders({ platform, home, env }) {
  if (platform === "darwin") return [join(home, "Library", "Application Support", "Firefox", "Profiles")];
  if (platform === "win32") return [join(env.APPDATA || join(home, "AppData", "Roaming"), "Mozilla", "Firefox", "Profiles")];
  return [
    join(home, ".mozilla", "firefox"),
    join(env.XDG_CONFIG_HOME || join(home, ".config"), "mozilla", "firefox"),
    join(home, "snap", "firefox", "common", ".mozilla", "firefox"),
    join(home, ".var", "app", "org.mozilla.firefox", ".mozilla", "firefox"),
  ];
}

// signedState of our add-on where it is installed and turned on, else undefined. Nothing else of the file,
// which lists every add-on of the user's, leaves this function; nor does an error, which could quote it.
function signedStateIn(profile) {
  try {
    const ours = JSON.parse(readFileSync(join(profile, "extensions.json"), "utf8")).addons.find((a) => a?.id === FIREFOX_EXTENSION_ID && a.location === "app-profile" && a.active === true);
    return ours && { signed: ours.signedState >= 1 }; // AddonManager.SIGNEDSTATE_*: 0 unsigned, below 0 not valid, null not checked
  } catch {
    return undefined;
  }
}

/**
 * How the add-on that is in use got into Firefox: "temporary", "signed", "unsigned-dev", "unsigned", or null
 * when that is not known. install: what the linked add-on says of itself, which does not include a signature.
 */
export function modeInUse(ctx, install) {
  if (install === "temporary") return "temporary";
  if (install !== "installed") return null;
  const found = [];
  const look = (profile, dev) => {
    const state = signedStateIn(profile);
    if (state) found.push(state.signed ? "signed" : dev ? "unsigned-dev" : "unsigned");
  };
  guardTest([dirOf(ctx), ...profileFolders(ctx)], ctx.env, false, "read the Firefox profiles of this machine");
  if (devProfile(ctx).state === "ours") look(profileOf(ctx), true);
  for (const folder of profileFolders(ctx)) {
    try {
      for (const name of readdirSync(folder)) look(join(folder, name), false);
    } catch {
      // not there
    }
  }
  return found.length === 1 ? found[0] : null; // with two it is not known which one is linked
}
