// Writes skills/autodom/SKILL.md from server/guide.js, the one source of the
// agent guide. Run after changing the guide; tests/guide.test.mjs fails when
// the file is stale.  --check exits 1 instead of writing.
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { skillFile } from "../server/guide.js";

const file = fileURLToPath(new URL("../skills/autodom/SKILL.md", import.meta.url));
const want = skillFile();
if (process.argv.includes("--check")) {
  const have = await readFile(file, "utf8").catch(() => "");
  if (have !== want) {
    console.error("skills/autodom/SKILL.md is stale: run node scripts/build-skill.mjs");
    process.exit(1);
  }
} else {
  await writeFile(file, want);
  console.log("wrote", file, want.length, "characters");
}
