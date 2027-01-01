// The Firefox programs on this computer, and the ways AutoDOM's add-on can get into each (setup's modes):
//
//   signed          the file that Mozilla signed: every Firefox, stays
//   dev-persistent  unsigned, in a profile of its own (firefox-dev.js): ESR, Developer Edition, Nightly
//   dev             unsigned, as a temporary add-on: every Firefox, gone when it restarts
//
// Everything is read from files: no Firefox is started to find out what it is.
//
// Of ctx: platform, home, env, has, exists, and files { list(dir) -> names, read(file) -> text, real(path) },
// each of which throws when there is nothing.
import { posix, win32 } from "node:path";
import { compareExtensionVersions } from "../update-utils.js";

// The first Firefox the add-on works in (strict_min_version, scripts/firefox-manifest.mjs).
export const FIREFOX_MIN = "153.0";

export const MODES = ["signed", "dev-persistent", "dev"];

export const EDITIONS = {
  release: "Firefox Release",
  beta: "Firefox Beta",
  esr: "Firefox ESR",
  devedition: "Firefox Developer Edition",
  nightly: "Firefox Nightly",
  unknown: "Firefox, edition not known",
};

// RemotingName is MOZ_APP_REMOTINGNAME: the program's name for the release channel, with "-<channel>" for the
// others (toolkit/moz.configure, moz_app_remotingname), and "firefox-dev" for the Developer Edition
// (browser/branding/aurora/configure.sh), which is built from the beta repository. Both values must fit:
// a Firefox of somebody else's making may have one of them and refuse unsigned add-ons all the same.
const HG = "https://hg.mozilla.org/";
const KINDS = [
  ["release", "firefox", /^releases\/mozilla-release$/],
  ["beta", "firefox-beta", /^releases\/mozilla-beta$/],
  ["beta", "firefox", /^releases\/mozilla-beta$/],
  ["esr", "firefox-esr", /^releases\/mozilla-esr\d+$/],
  ["devedition", "firefox-dev", /^releases\/mozilla-beta$/],
  ["nightly", "firefox-nightly", /^mozilla-central$/],
];

/** What an application.ini says: { edition, version }, or null when it is not Firefox's. */
export function readEdition(text) {
  const app = /^\s*\[App\]\s*$([\s\S]*?)(?=^\s*\[|(?![\s\S]))/m.exec(String(text))?.[1] ?? "";
  const value = (key) => new RegExp(`^${key}=(.*)$`, "m").exec(app)?.[1].trim() ?? "";
  if (value("Name") !== "Firefox") return null;
  const source = value("SourceRepository").replace(/\/+$/, "");
  const from = source.startsWith(HG) ? source.slice(HG.length) : "";
  const version = /^\d+(\.\d+)*/.exec(value("Version"))?.[0] ?? null;
  return { edition: KINDS.find(([, name, repository]) => value("RemotingName") === name && repository.test(from))?.[0] ?? "unknown", version };
}

const attempt = (fn, otherwise) => {
  try {
    return fn();
  } catch {
    return otherwise;
  }
};

// One program: path is what starts it, app what macOS opens.
function program(ctx, path, ini, more = {}) {
  const text = attempt(() => ctx.files.read(ini), null);
  const found = text === null ? { edition: "unknown", version: null } : readEdition(text);
  if (!found) return null;
  return { path, ...found, old: found.version !== null && compareExtensionVersions(found.version, FIREFOX_MIN) < 0, ...more };
}

function onMac(ctx) {
  const { join } = posix;
  const names = (dir) => attempt(() => ctx.files.list(dir), []);
  const isFirefox = (name) => /(firefox|nightly).*\.app$/i.test(name);
  const at = (app) => program(ctx, join(app, "Contents/MacOS/firefox"), join(app, "Contents/Resources/application.ini"), { app });
  const usual = "/Applications/Firefox.app";
  const apps = ctx.exists(usual) ? [usual] : [];
  for (const top of ["/Applications", join(ctx.home, "Applications")]) {
    for (const name of names(top).sort()) {
      if (isFirefox(name)) apps.push(join(top, name));
      // A folder of one's own, such as /Applications/Browsers.
      else if (!/\.\w+$/.test(name)) apps.push(...names(join(top, name)).filter(isFirefox).sort().map((n) => join(top, name, n)));
    }
  }
  // Something else of that name has no application.ini of Firefox's.
  return [...new Set(apps)].map(at).filter((p) => p && (p.version !== null || p.app === usual));
}

function onLinux(ctx) {
  const { join, dirname } = posix;
  const found = [];
  const add = (path) => {
    const real = attempt(() => ctx.files.real(path), path);
    // The snap's command is a link to snap itself, or a script that starts it.
    if (/\/snap$/.test(real) || path.startsWith("/snap/")) return;
    found.push({ path, dir: dirname(real) });
  };
  const dirs = (ctx.env.PATH || "").split(":").filter((d) => d.startsWith("/"));
  for (const bin of ["firefox", "firefox-esr", "firefox-beta", "firefox-devedition", "firefox-developer-edition", "firefox-nightly"]) {
    for (const dir of dirs) if (ctx.exists(join(dir, bin))) add(join(dir, bin));
  }
  for (const dir of ["/opt/firefox", "/usr/lib/firefox", "/usr/lib64/firefox", "/usr/lib/firefox-esr"]) {
    if (ctx.exists(join(dir, "firefox"))) add(join(dir, "firefox"));
  }
  const seen = new Set();
  const programs = found.map(({ path, dir }) => program(ctx, path, join(dir, "application.ini"), { dir })).filter((p) => p && p.version !== null && !seen.has(p.dir) && seen.add(p.dir));
  // These run closed off from the rest of the computer, so setup does not start them or hand them a file.
  const closed = [
    ["snap", "/snap/firefox/current/usr/lib/firefox/application.ini", ["/snap/bin/firefox"]],
    ["flatpak", null, ["/var/lib/flatpak/exports/bin/org.mozilla.firefox", join(ctx.home, ".local/share/flatpak/exports/bin/org.mozilla.firefox")]],
  ];
  for (const [kind, ini, paths] of closed) {
    const path = paths.find((p) => ctx.exists(p));
    const p = path && program(ctx, path, ini ?? "", { closed: kind });
    if (p) programs.push(p);
  }
  // A command that is there but tells nothing, such as a script of a distribution.
  if (!programs.length && ctx.has("firefox")) programs.push({ path: "firefox", edition: "unknown", version: null, old: false });
  return programs.map(({ dir: _dir, ...p }) => p);
}

function onWindows(ctx) {
  const { join } = win32;
  const value = (name) => ctx.env[Object.keys(ctx.env).find((k) => k.toLowerCase() === name.toLowerCase())];
  const roots = [...new Set(["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"].map(value).filter(Boolean))];
  const folders = ["Mozilla Firefox", "Mozilla Firefox ESR", "Mozilla Firefox Beta", "Firefox Developer Edition", "Firefox Nightly"];
  const all = roots.flatMap((root) => folders.map((f) => join(root, f))).filter((dir) => ctx.exists(join(dir, "firefox.exe")));
  const programs = all.map((dir) => program(ctx, join(dir, "firefox.exe"), join(dir, "application.ini"))).filter(Boolean);
  if (!programs.length && ctx.has("firefox.exe")) programs.push({ path: "firefox.exe", edition: "unknown", version: null, old: false });
  return programs;
}

/** The program at a path that the user or a note gives: a file, or on macOS the .app; null when it is not there. */
export function firefoxAt(ctx, given) {
  const { dirname, join } = ctx.platform === "win32" ? win32 : posix;
  const app = ctx.platform === "darwin" ? /^(.*\.app)(\/Contents\/MacOS\/[^/]+)?\/?$/.exec(given)?.[1] : null;
  const path = app ? join(app, "Contents/MacOS/firefox") : given;
  if (!ctx.exists(path)) return null;
  const dir = app ? join(app, "Contents/Resources") : dirname(attempt(() => ctx.files.real(path), path));
  return program(ctx, path, join(dir, "application.ini"), app ? { app } : {});
}

/**
 * Every Firefox on this computer: [{ path, edition, version, old, app?, closed? }]. FIREFOX_BIN names one more,
 * which comes first. closed: "snap" or "flatpak".
 */
export function findFirefoxes(ctx) {
  const usual = { darwin: onMac, linux: onLinux, win32: onWindows }[ctx.platform]?.(ctx) ?? [];
  const own = ctx.env.FIREFOX_BIN ? firefoxAt(ctx, ctx.env.FIREFOX_BIN) : null;
  return own ? [own, ...usual.filter((p) => p.path !== own.path)] : usual;
}

/** The editions that take an unsigned add-on for good once xpinstall.signatures.required is off. */
export const takesUnsigned = (edition) => ["esr", "devedition", "nightly"].includes(edition);

/**
 * The modes that work in a Firefox, the recommended one first. Unsigned ones are built from a clone.
 * @param {{ edition: string, old?: boolean, signed: boolean, clone: boolean, closed?: string }} o
 */
export function modesFor({ edition, old = false, signed, clone, closed }) {
  if (old) return [];
  return [...(signed ? ["signed"] : []), ...(clone && takesUnsigned(edition) && !closed ? ["dev-persistent"] : []), ...(clone ? ["dev"] : [])];
}

/** Why a mode does not work there, in a sentence; null when it does. */
export function whyNot(mode, { edition, version, old, signed, clone, closed }) {
  if (old) return `Firefox ${version} is too old: AutoDOM needs ${FIREFOX_MIN} or newer`;
  if (modesFor({ edition, signed, clone, closed }).includes(mode)) return null;
  if (mode === "signed") return "there is no signed add-on at the moment";
  if (mode === "dev-persistent" && !takesUnsigned(edition)) {
    return edition === "unknown"
      ? "it is not known which edition this Firefox is, and only Firefox ESR, Developer Edition and Nightly keep an unsigned add-on"
      : `${EDITIONS[edition]} keeps no unsigned add-on, whatever its settings say. Firefox ESR, Developer Edition and Nightly do`;
  }
  if (!clone) return "the unsigned add-on is built from a clone of the repository: https://github.com/eziocode/autodom-extension";
  return `a Firefox from ${closed} cannot be started with a profile of AutoDOM's`;
}

export const nameOf = ({ edition, version }) => `${EDITIONS[edition]}${version ? ` ${version}` : ""}`;
