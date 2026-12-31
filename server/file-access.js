// Which files AutoDOM touches for an agent: what it may upload to a site or import,
// and where it may write exports, HARs and traces.
//
// A path is judged by where it really leads (links resolved), against a list of
// folders. Hidden files and folders, and files that hold keys or logins, are never
// used, wherever they are.
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

const USER_FOLDERS = ["Desktop", "Documents", "Downloads", "Pictures", "Movies", "Videos", "Music"];

/**
 * The user's own folders, the system's temporary folder, AutoDOM's exports and
 * workflows, the folder the MCP server was started in (the project, in an IDE), and
 * the ones in AUTODOM_FILE_DIRS (absolute or ~, separated like PATH).
 */
export function allowedFolders({
  env = process.env,
  home = homedir(),
  cwd = process.cwd(),
  tmp = tmpdir(),
  appHome = env.AUTODOM_HOME ? resolve(env.AUTODOM_HOME) : join(home, ".autodom"),
} = {}) {
  const above = (a, b) => resolve(b) === resolve(a) || resolve(b).startsWith(resolve(a) === parse(resolve(a)).root ? resolve(a) : resolve(a) + sep);
  const extra = String(env.AUTODOM_FILE_DIRS || "")
    .split(delimiter)
    .map((d) => d.trim().replace(/^~(?=$|[\\/])/, () => home))
    .filter((d) => isAbsolute(d));
  return [
    ...new Set([
      ...USER_FOLDERS.map((d) => join(home, d)),
      tmp,
      join(appHome, "exports"),
      join(appHome, "workflows"),
      ...(above(cwd, home) ? [] : [cwd]),
      ...extra,
    ]),
  ];
}

// Kept in step with PRIVATE_NAME in extension/background/action-gate.js
// (tests/file-access.test.mjs runs one list against both).
const PRIVATE_NAME =
  /^\.|\.(pem|key|p12|pfx|p8|ppk|jks|keystore|kdbx?|ovpn)$|^id_(rsa|dsa|ecdsa|ed25519)|^(credentials?|secrets?|passwords?|tokens?)(\.[a-z0-9]+)?$|service[-_]?account.*\.json$|^autodom-bridge-|^(login data|cookies|web data|logins\.json|key[34]\.db|cookies\.sqlite|wallet\.dat|known_hosts|authorized_keys)$/i;

/** True for a hidden file, a key, a password store or a file named after credentials. */
export function isPrivateName(name) {
  return PRIVATE_NAME.test(name);
}

const HELP = "Folders it may use: Desktop, Documents, Downloads, Pictures, Movies, Music, the project folder and those in AUTODOM_FILE_DIRS (an environment variable of the MCP server).";

// Throws unless `real` is in one of the folders, not hidden below it, and not private.
async function judge(path, real, folders) {
  let hidden = false;
  for (const folder of folders) {
    const root = await fs.realpath(folder).catch(() => null);
    if (!root) continue;
    const rel = relative(root, real);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
    if (!rel.split(sep).some((part) => part.startsWith("."))) {
      if (isPrivateName(basename(real))) throw new Error(`${path} looks like a private file (a key or a login), so AutoDOM does not use it.`);
      return;
    }
    hidden = true;
  }
  if (hidden) throw new Error(`${path} is hidden or in a hidden folder, so AutoDOM does not use it.`);
  throw new Error(`${path} is outside the folders AutoDOM may use. ${HELP}`);
}

function absolute(path) {
  if (typeof path !== "string" || !isAbsolute(path)) throw new Error(`path must be absolute: ${path}`);
  return resolve(path);
}

/** The real path of a file an agent may read. Rejects with the reason otherwise. */
export async function readableFile(path, folders = allowedFolders()) {
  const real = await fs.realpath(absolute(path)).catch(() => {
    throw new Error(`${path} does not exist or cannot be read.`);
  });
  await judge(path, real, folders);
  // A link's own name counts too: "photo.png" may point at a key, and a key at "photo.png".
  if (isPrivateName(basename(path))) throw new Error(`${path} looks like a private file (a key or a login), so AutoDOM does not use it.`);
  if (!(await fs.stat(real)).isFile()) throw new Error(`${path} is not a file.`);
  return real;
}

/** The real path of a file an agent may create or, with overwrite, replace. */
export async function writableFile(path, folders = allowedFolders(), { overwrite = false } = {}) {
  const wanted = absolute(path);
  // The folder may not exist yet: resolve the part that does.
  let known = dirname(wanted);
  let real = null;
  while (!(real = await fs.realpath(known).catch(() => null))) known = dirname(known);
  const target = join(real, relative(known, wanted));
  await judge(path, target, folders);
  const there = await fs.lstat(target).catch(() => null);
  if (there?.isDirectory()) throw new Error(`${path} is a folder.`);
  if (there && !overwrite) throw new Error(`${path} exists; pass overwrite:true to replace it`);
  return target;
}

/**
 * Write a file for the user, readable only by them. A link at the path is replaced,
 * never followed. Returns the path.
 */
export async function writeUserFile(path, text, folders = allowedFolders(), { overwrite = false, mode = 0o600 } = {}) {
  const target = await writableFile(path, folders, { overwrite });
  await fs.mkdir(dirname(target), { recursive: true });
  if (!overwrite) {
    await fs.writeFile(target, text, { encoding: "utf8", mode, flag: "wx" });
    return resolve(path);
  }
  const tmp = join(dirname(target), `.${basename(target)}.${randomBytes(6).toString("hex")}`);
  try {
    await fs.writeFile(tmp, text, { encoding: "utf8", mode, flag: "wx" });
    await fs.rename(tmp, target);
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
  return resolve(path);
}

/** The value of a promise, or null when it takes longer than `ms` or `signal` aborts: a network folder may never answer. */
export function within(promise, ms, signal) {
  promise.catch(() => {}); // it may still fail when nobody waits any more
  if (signal?.aborted) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const end = () => (clearTimeout(timer), signal?.removeEventListener("abort", stop));
    const stop = () => (end(), resolve(null));
    const timer = setTimeout(stop, ms);
    signal?.addEventListener("abort", stop, { once: true });
    promise.then((value) => (end(), resolve(value)), (err) => (end(), reject(err)));
  });
}
