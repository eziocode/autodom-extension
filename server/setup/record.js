// <data folder>/setup.json: what `autodom setup` wrote into files of other programs, so that
// `autodom uninstall` takes out that and nothing else. Per area (areas.js) a list of
// { target, entry, hash, created }: the file, the name of the entry in it, a hash of what was written,
// and whether setup made the file. No contents and no secrets.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { guardTest } from "../native-host-install.js";
import { stamp, writeOwn } from "./client-files.js";

const hashOf = (text) => createHash("sha256").update(String(text)).digest("hex");
const isItem = (x) => typeof x?.target === "string" && typeof x.entry === "string" && typeof x.hash === "string" && typeof x.created === "boolean";

/** The record in the data folder `dir`. Reading writes nothing; put and drop save at once. */
export function openRecord(dir, env = process.env) {
  const file = join(dir, "setup.json");
  let areas = {};
  let damaged = false;
  if (existsSync(file)) {
    try {
      const data = JSON.parse(readFileSync(file, "utf8"));
      for (const [key, list] of Object.entries(data.areas)) areas[key] = list.filter(isItem);
    } catch {
      areas = {};
      damaged = true;
    }
  }
  const of = (area) => (Object.hasOwn(areas, area) ? areas[area] : []);
  const find = (area, target, entry) => of(area).find((x) => x.target === target && (entry === undefined || x.entry === entry)) ?? null;
  const save = (area, list) => {
    areas = { ...areas, [area]: list };
    if (!list.length) delete areas[area];
    guardTest([file], env, false, "write AutoDOM's own files on this machine");
    if (damaged) renameSync(file, `${file}.damaged-${stamp()}`);
    damaged = false;
    writeOwn(file, `${JSON.stringify({ version: 1, areas }, null, 2)}\n`, env);
  };
  return {
    file,
    of,
    find,
    /** Is `text` what setup wrote there last? */
    wrote: (area, target, entry, text) => find(area, target, entry)?.hash === hashOf(text),
    put(area, { target, entry, written, created }) {
      const before = find(area, target, entry);
      const made = created || find(area, target)?.created === true;
      save(area, [...of(area).filter((x) => x !== before), { target, entry, hash: hashOf(written), created: made }]);
    },
    drop(area, target, entry) {
      const gone = find(area, target, entry);
      if (gone) save(area, of(area).filter((x) => x !== gone));
    },
  };
}
