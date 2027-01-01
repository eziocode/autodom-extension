// <data folder>/setup.json: what `autodom setup` wrote into files of other programs, so that
// `autodom uninstall` takes out that and nothing else. Per area (areas.js) a list of
//   { target, entry, hash, created, kind, backup?, folder?, scope? }
// target: the file. entry: the name of the entry in it. hash: of what was written. created: setup made the
// file. kind: "added", or "changed" for an entry that was there before and only starts another AutoDOM now.
// backup: the file as it was then. folder: the topmost folder that setup made for it.
// scope: of a skill file, for all projects ("user") or one. No contents and no secrets. Two setups may run at once: each change reads the file again, under a lock.
import { createHash, randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { guardTest } from "../native-host-install.js";
import { stamp, writeOwn } from "./client-files.js";

const STALE_MS = 10000; // a save takes milliseconds: an older lock was left by a setup that was stopped
const hashOf = (text) => createHash("sha256").update(String(text)).digest("hex");
const isItem = (x) => typeof x?.target === "string" && typeof x.entry === "string" && typeof x.hash === "string" && typeof x.created === "boolean";
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The record in the data folder `dir`. Reading writes nothing; put, drop and update save at once. */
export function openRecord(dir, env = process.env, { waitMs = 3000, locked: onLocked = () => {} } = {}) {
  const file = join(dir, "setup.json");
  const lock = `${file}.lock`;
  let areas = {};
  let damaged = false;
  const read = () => {
    areas = {};
    damaged = false;
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch (err) {
      damaged = err?.code !== "ENOENT" && err?.code !== "ENOTDIR";
      return;
    }
    try {
      for (const [key, list] of Object.entries(JSON.parse(text).areas)) areas[key] = list.filter(isItem);
    } catch {
      areas = {};
      damaged = true;
    }
  };
  read();

  const of = (area) => (Object.hasOwn(areas, area) ? areas[area] : []);
  const find = (area, target, entry) => of(area).find((x) => x.target === target && (entry === undefined || x.entry === entry)) ?? null;

  const textOf = (path) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return null;
    }
  };
  // Takes a stale lock out of the way under a name of our own: two that see it at once cannot both remove
  // it, and one that was made new in between is put back.
  const takeAway = (seen, mine) => {
    const aside = `${lock}.${mine}`;
    try {
      renameSync(lock, aside);
      const got = statSync(aside);
      if (got.ino !== seen.ino || got.mtimeMs !== seen.mtimeMs) linkSync(aside, lock);
    } catch {
      // somebody else was faster
    }
    rmSync(aside, { force: true });
  };

  const locked = (work) => {
    guardTest([file], env, false, "write AutoDOM's own files on this machine");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const mine = `${process.pid}-${randomBytes(8).toString("hex")}`;
    for (const end = Date.now() + waitMs; ; sleep(20)) {
      try {
        writeFileSync(lock, mine, { flag: "wx", mode: 0o600 });
        break;
      } catch (err) {
        if (err?.code !== "EEXIST") throw err;
      }
      const seen = statSync(lock, { throwIfNoEntry: false });
      const age = seen ? Date.now() - seen.mtimeMs : 0;
      if (age > STALE_MS || age < -STALE_MS) takeAway(seen, mine); // a clock that was set back leaves the future
      else if (Date.now() > end) throw new Error(`another setup seems to be running (${lock}): wait for it, then run this again`);
    }
    try {
      onLocked();
      return work();
    } finally {
      // Only one's own: after a long pause somebody else may have taken it over.
      if (textOf(lock) === mine) rmSync(lock, { force: true });
    }
  };

  const update = (area, { put = [], drop = [] }) => {
    if (!put.length && !drop.length) return;
    locked(() => {
      read();
      let list = of(area).filter((x) => !drop.some((d) => d.target === x.target && d.entry === x.entry));
      for (const { target, entry, written, created, kind = "added", backup, folder, scope } of put) {
        const before = list.find((x) => x.target === target && x.entry === entry);
        const beside = list.find((x) => x.target === target);
        const first = { backup: before?.backup ?? backup, folder: beside?.folder ?? folder };
        list = [
          ...list.filter((x) => x !== before),
          { target, entry, hash: hashOf(written), created: created || beside?.created === true, kind, ...(kind === "changed" && first.backup && { backup: first.backup }), ...(first.folder && { folder: first.folder }), ...(scope && { scope }) },
        ];
      }
      const next = { ...areas, [area]: list };
      if (!list.length) delete next[area];
      if (damaged) renameSync(file, `${file}.damaged-${stamp()}`);
      writeOwn(file, `${JSON.stringify({ version: 1, areas: next }, null, 2)}\n`, env);
      areas = next;
      damaged = false;
    });
  };

  return {
    file,
    of,
    find,
    /** The file is there but cannot be read: what setup wrote before is not known. */
    isDamaged: () => damaged,
    /** Is `text` what setup wrote there last? */
    wrote: (area, target, entry, text) => find(area, target, entry)?.hash === hashOf(text),
    update,
    put: (area, item) => update(area, { put: [item] }),
    drop: (area, target, entry) => update(area, { drop: [{ target, entry }] }),
  };
}
