// The folder AutoDOM owns (~/AutoDOM): where it is, what kind of install a server folder is,
// the install.json record, and the marker file the extension reads back. Pure helpers, Node
// built-ins only, so the launcher, the bridge and the updater can all import it.
import { readFileSync, writeFileSync, mkdirSync, existsSync, realpathSync, renameSync, rmSync } from "node:fs";
import { rename as renameAsync } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";

export const MARKER_FILE = "install-marker.json";
const RECORD_FILE = "install.json";
const RECORD_FIELDS = ["launcherVersion", "source", "marker"];

// On Windows a rename fails for a while when an antivirus scanner, the search indexer or an
// editor holds a file in the folder open. These codes are retried there; anything else, and
// every failure on other systems, is final.
const RENAME_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
/** Waits between the ten tries on Windows: 50 ms growing to 1 s, about 5 s in all. */
export const RENAME_RETRY_DELAYS_MS = Object.freeze([50, 90, 162, 292, 525, 945, 1000, 1000, 1000]);

const sleepAsync = (ms) => new Promise((r) => setTimeout(r, ms));
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const retryable = (err, platform, attempt) =>
  platform === "win32" && attempt < RENAME_RETRY_DELAYS_MS.length && RENAME_RETRY_CODES.has(err && err.code);

/**
 * rename(from, to), retried on win32 for EPERM, EACCES and EBUSY (RENAME_RETRY_DELAYS_MS);
 * once elsewhere. `rename`, `platform` and `sleep` are injectable for tests.
 */
export async function renameWithRetry(from, to, { rename = renameAsync, platform = process.platform, sleep = sleepAsync } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rename(from, to);
    } catch (err) {
      if (!retryable(err, platform, attempt)) throw err;
      await sleep(RENAME_RETRY_DELAYS_MS[attempt]);
    }
  }
}

/** renameWithRetry for synchronous callers (the wait blocks the thread). */
export function renameWithRetrySync(from, to, { rename = renameSync, platform = process.platform, sleep = sleepSync } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return rename(from, to);
    } catch (err) {
      if (!retryable(err, platform, attempt)) throw err;
      sleep(RENAME_RETRY_DELAYS_MS[attempt]);
    }
  }
}

/** The product's folder: AUTODOM_APP_DIR (resolved) when set, else <home>/AutoDOM. */
export function appDir(env = process.env, home = homedir()) {
  const override = env && env.AUTODOM_APP_DIR;
  return override ? resolve(override) : join(home, "AutoDOM");
}

/** "owned" (<appDir>/server), "clone" (a git checkout) or "bundle" (anything else). */
export function installKind(serverDir, { appDir: dir, isGit }) {
  if (resolve(serverDir) === join(resolve(dir), "server")) return "owned";
  return isGit ? "clone" : "bundle";
}

const realOrResolved = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/**
 * What kind of install `serverDir` is, and its root: the one rule the bridge (index.js), the
 * helper (native-host.js) and `autodom setup` share. The server folder and the app folder are
 * compared by their real paths (a symlinked home, macOS's /var → /private/var), so either may be
 * given through a link. root is the app folder as configured (~/AutoDOM, as the user knows it)
 * for an owned install, else the server folder's parent. A clone is a parent with a .git entry
 * (what classifyInstallRoot in update-utils.js checks first). Never throws: "bundle" when the app
 * folder cannot be found (no home folder).
 */
export function ownedInstall(serverDir, { env = process.env, home } = {}) {
  const parent = resolve(serverDir, "..");
  try {
    const dir = appDir(env, home === undefined ? homedir() : home);
    const kind = installKind(realOrResolved(serverDir), {
      appDir: realOrResolved(dir),
      isGit: existsSync(join(parent, ".git")),
    });
    return { kind, root: kind === "owned" ? dir : parent };
  } catch {
    return { kind: "bundle", root: parent };
  }
}

function emptyRecord() {
  return { launcherVersion: null, source: null, marker: null };
}

/** The record in <dir>/install.json; every field null when the file is missing or unreadable. */
export function readInstallRecord(dir) {
  const record = emptyRecord();
  try {
    const parsed = JSON.parse(readFileSync(join(dir, RECORD_FILE), "utf8"));
    if (parsed && typeof parsed === "object") {
      for (const key of RECORD_FIELDS) {
        if (typeof parsed[key] === "string") record[key] = parsed[key];
      }
    }
  } catch {
    // missing or unreadable: all null
  }
  return record;
}

/**
 * Merge patch into <dir>/install.json, creating dir. Never throws. The new record is written to
 * a temporary file in the same folder and renamed over the old one, so a concurrent reader (two
 * launchers starting at once) sees the old record or the new one, never a truncated file.
 */
export function writeInstallRecord(dir, patch) {
  let tmp = null;
  try {
    const next = readInstallRecord(dir);
    for (const key of RECORD_FIELDS) {
      if (patch && typeof patch[key] === "string") next[key] = patch[key];
    }
    mkdirSync(dir, { recursive: true });
    tmp = join(dir, `${RECORD_FILE}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
    writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n");
    renameWithRetrySync(tmp, join(dir, RECORD_FILE));
    tmp = null;
  } catch {
    // best effort
  } finally {
    if (tmp) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // nothing more to do
      }
    }
  }
}

/**
 * The record's marker (a 32-hex-char one is created and saved when absent), also written to
 * <dir>/extension/install-marker.json when that file is missing or differs. Null, writing
 * nothing, when <dir>/extension/manifest.json does not exist.
 */
export function ensureInstallMarker(dir) {
  try {
    const extDir = join(dir, "extension");
    if (!existsSync(join(extDir, "manifest.json"))) return null;
    let marker = readInstallRecord(dir).marker;
    if (!marker) {
      marker = randomBytes(16).toString("hex");
      writeInstallRecord(dir, { marker });
    }
    const file = join(extDir, MARKER_FILE);
    let current = null;
    try {
      current = JSON.parse(readFileSync(file, "utf8"))?.marker ?? null;
    } catch {
      // missing or unreadable: rewrite
    }
    if (current !== marker) writeFileSync(file, JSON.stringify({ marker }));
    return marker;
  } catch {
    return null;
  }
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

/** True only when both are X.Y.Z strings and launcherVersion < minLauncher (numeric per part). */
export function launcherTooOld(launcherVersion, minLauncher) {
  if (typeof launcherVersion !== "string" || typeof minLauncher !== "string") return false;
  const a = SEMVER.exec(launcherVersion);
  const b = SEMVER.exec(minLauncher);
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i++) {
    const d = Number(a[i]) - Number(b[i]);
    if (d !== 0) return d < 0;
  }
  return false;
}
