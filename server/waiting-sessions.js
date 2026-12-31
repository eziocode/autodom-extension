// Sessions that a server process has started and no browser knows of yet.
//
// Runs and the audit log are files all server processes read, and whether a
// session is live is asked of the browsers. Until a session's first call reaches
// one, only its own process knows of it; so that process writes it here, in
//   <AutoDOM home>/waiting-sessions/<pid>.json   { "<sessionTag>": <until, ms> | null }
// and takes it out once a browser has answered or the session is over. Entries
// count while the process runs and until they expire, as an unused session does.
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sessionTag } from "./sessions.js";

// Not written again for a use that extends the time by less; so an entry says that
// much more than what is known when it is written.
const REFRESH_MS = 60 * 1000;

function removeQuietly(file) {
  try {
    rmSync(file, { force: true });
  } catch {
    // not ours to remove, or a folder that cannot be written
  }
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

export function createWaitingSessions({ home, pid = process.pid, now = Date.now, isAlive = processIsAlive }) {
  const dir = join(home, "waiting-sessions");
  const fileOf = (id) => join(dir, `${id}.json`);
  const own = fileOf(pid);
  let written = {};
  forget(pid); // left by a process that had this number before

  /** What process `id` said does not count any more. */
  function forget(id) {
    removeQuietly(fileOf(id));
    removeQuietly(`${fileOf(id)}.tmp`);
  }

  function isWritten(entries) {
    const ids = Object.keys(entries);
    if (ids.length !== Object.keys(written).length) return false;
    return ids.every((id) => id in written && (entries[id] === written[id] || (written[id] !== null && entries[id] - written[id] < REFRESH_MS)));
  }

  /** What is waiting in this process: [{ id, until }]. Before anything of the session is on disk. */
  function share(list) {
    const tagged = list.map(({ id, until }) => [sessionTag(id), until]);
    const entries = Object.fromEntries(tagged);
    if (isWritten(entries)) return;
    if (list.length) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      // In one step: half a file would hide nothing.
      const padded = Object.fromEntries(tagged.map(([tag, until]) => [tag, until === null ? null : until + REFRESH_MS]));
      writeFileSync(`${own}.tmp`, JSON.stringify(padded), { mode: 0o600 });
      renameSync(`${own}.tmp`, own);
    } else {
      rmSync(own, { force: true });
    }
    written = entries;
  }

  /** Is the session waiting in any process on this machine? Takes its id or its tag. */
  function has(session) {
    const tag = sessionTag(session);
    let names;
    try {
      names = readdirSync(dir);
    } catch {
      return false;
    }
    for (const name of names) {
      const [, writer, half] = /^(\d+)\.json(\.tmp)?$/.exec(name) || [];
      if (!writer) continue;
      if (!isAlive(Number(writer))) {
        removeQuietly(join(dir, name));
        continue;
      }
      if (half) continue;
      try {
        const entries = JSON.parse(readFileSync(join(dir, name), "utf8"));
        if (Object.hasOwn(entries, tag) && (entries[tag] === null || entries[tag] > now())) return true;
      } catch {
        // taken away meanwhile
      }
    }
    return false;
  }

  return { share, has, forget };
}
