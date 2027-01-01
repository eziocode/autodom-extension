// Changes files that belong to other programs: the settings of MCP clients, and skill files. One way
// for all of them, so that each is as careful: everything is read and worked out first; then a backup,
// a temporary file beside the real one (a link stays a link), a look whether the program saved the file
// meanwhile, and a rename. When one of several files fails, the ones before it are put back; one that
// cannot be, because its program saved it again, keeps its backup, and the error names it (`kept`).
import { randomBytes } from "node:crypto";
import {
  accessSync, chmodSync, constants, copyFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { renameWithRetrySync } from "../app-home.js";
import { guardTest } from "../native-host-install.js";
import { Unreadable } from "./config-text.js";

const BACKUP_TAG = ".autodom-backup-";

export function stamp(now = Date.now) {
  const value = typeof now === "function" ? now() : now;
  const d = value instanceof Date ? value : new Date(value);
  const two = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
}

// Copies `source` to "<file>.autodom-backup-<stamp>" ("-2", "-3"… when taken); returns its path.
function writeBackup(file, source, copyFile, when) {
  const base = `${file}${BACKUP_TAG}${when}`;
  for (let n = 1; n <= 100; n++) {
    const candidate = n === 1 ? base : `${base}-${n}`;
    try {
      copyFile(source, candidate, constants.COPYFILE_EXCL);
      return candidate;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
    }
  }
  throw new Error(`no free backup name for ${file}`);
}

const ifThere = (fn) => {
  try {
    return fn();
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
    throw err;
  }
};

/** The text of `file`, or null when it is not there. Text that is no UTF-8 is Unreadable. */
export function readText(file, readFile = readFileSync) {
  const text = ifThere(() => String(readFile(file, "utf8")));
  const odd = text === null ? -1 : text.indexOf("\uFFFD");
  if (odd >= 0) throw new Unreadable(text.slice(0, odd).split("\n").length); // written back, it would be damaged
  return text;
}

/**
 * @param {{ file: string, edit: (text: string | null) => string | null, mode?: number, backup?: boolean }[]} changes
 *   edit: the new text for the one there is (null: no file); null removes the file. mode: of a new file.
 *   backup false: what is there is setup's own text
 * @param {(done: object[]) => void} [options.commit]   called with the result when all is written; when it
 *   throws, everything is put back
 * @returns {{ file, changed, created, removed?, backup?, folder? }[]}   folder: the topmost one made for it
 */
export function changeFiles(
  changes,
  {
    env = process.env,
    readFile = readFileSync,
    writeFile = writeFileSync,
    copyFile = copyFileSync,
    realpath = realpathSync,
    rename = renameSync,
    remove = (p) => rmSync(p, { force: true }),
    stat = statSync,
    now = Date.now,
    commit = () => {},
  } = {},
) {
  const jobs = changes.map(({ file, edit, mode = 0o600, backup = true }) => {
    let real = ifThere(() => realpath(file));
    if (real === null) {
      if (lstatSync(file, { throwIfNoEntry: false })) throw new Error(`${file} is a link to a file that is not there`);
      real = file;
    }
    const before = readText(real, readFile);
    return { file, real, before, after: edit(before), mode: before === null ? mode : stat(real).mode & 0o777, backup };
  });
  const todo = jobs.filter((j) => j.after !== j.before);
  guardTest(todo.flatMap((j) => [j.file, j.real]), env, false, "change settings on this machine");

  const undo = [];
  const kept = [];
  const quietly = (fn) => {
    try {
      fn();
    } catch {
      // it goes on with the rest
    }
  };
  // Replaces `real` by `text`, unless it is no longer what it was when it was read.
  const put = ({ file, real, before, mode }, text) => {
    const tmp = `${real}.autodom-tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    try {
      if (text !== null) {
        writeFile(tmp, text, { encoding: "utf8", mode });
        quietly(() => chmodSync(tmp, mode)); // the umask may have taken something away
      }
      // Claude Code writes ~/.claude.json around session events: renaming now would drop that save.
      if (ifThere(() => String(readFile(real, "utf8"))) !== before) throw new Error(`${file} changed while it was being rewritten; try again`);
      if (text === null) remove(real);
      else renameWithRetrySync(tmp, real, { rename });
    } finally {
      quietly(() => remove(tmp));
    }
  };
  try {
    for (const job of todo) {
      if (job.before !== null) {
        try {
          accessSync(job.real, constants.W_OK);
        } catch {
          throw new Error(`${job.file} is read-only`);
        }
      }
      const made = job.before === null ? mkdirSync(dirname(job.real), { recursive: true }) : undefined;
      if (made) {
        job.folder = made;
        undo.unshift(() => removeEmpty(dirname(job.real), dirname(made)));
      }
      if (job.before !== null && job.after !== null && job.backup) {
        job.copy = writeBackup(job.file, job.real, copyFile, stamp(now));
        undo.unshift(() => job.lost || remove(job.copy));
      }
      put(job, job.after);
      undo.unshift(() => {
        try {
          put({ ...job, before: job.after }, job.before);
        } catch {
          job.lost = true;
          kept.push({ file: job.file, ...(job.copy && { backup: job.copy }) });
        }
      });
    }
    const done = jobs.map(({ file, before, after, copy, folder }) => ({
      file,
      changed: after !== before,
      created: before === null && after !== null,
      ...(after === null && before !== null && { removed: true }),
      ...(copy && { backup: copy }),
      ...(folder && { folder }),
    }));
    commit(done);
    return done;
  } catch (err) {
    undo.forEach(quietly);
    if (!kept.length) throw err;
    const named = kept.map(({ file, backup }) => `${file} could not be put back${backup ? `: how it was before is in ${backup}` : ""}`);
    throw Object.assign(new Error(`${err.message}. ${named.join(". ")}`), { kept });
  }
}

/** Removes `dir` and the folders above it while they are empty, up to but not including `end`. */
export function removeEmpty(dir, end) {
  for (let d = dir; d !== end && d !== dirname(d); d = dirname(d)) {
    try {
      rmdirSync(d);
    } catch {
      return;
    }
  }
}

/** Writes one of AutoDOM's own files: a temporary file, then a rename, readable for the user only. */
export function writeOwn(file, text, env = process.env) {
  guardTest([file], env, false, "write AutoDOM's own files on this machine");
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = join(dirname(file), `.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    renameWithRetrySync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}
