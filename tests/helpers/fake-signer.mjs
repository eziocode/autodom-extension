// A signer for tests: it asks nobody and signs nothing. Only tests import it (tests/sign-firefox.test.mjs
// proves that), and its file is refused wherever a signed one is needed, since it has no signature.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { zip } from "./zip.mjs";

export const FAKE_FILE = "TEST-NOT-SIGNED.xpi";

/**
 * @param {{ state: string, message?: string, add?: Record<string, string>, leave?: boolean }} answer
 *   what sign() resolves to. For "signed" it makes FAKE_FILE of the source; add: more files for it.
 *   leave: makes the file for another state too, as an interrupted download would.
 */
export function fakeSigner({ add = {}, leave = false, ...answer }) {
  const calls = [];
  return {
    calls,
    async sign(input) {
      calls.push(input);
      if (answer.state !== "signed" && !leave) return answer;
      const files = readdirSync(input.sourceDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
      const xpi = join(input.artifactsDir, FAKE_FILE);
      writeFileSync(xpi, zip({ ...Object.fromEntries(files.map((f) => [relative(input.sourceDir, f).split(sep).join("/"), readFileSync(f)])), ...add }));
      return answer.state === "signed" ? { ...answer, xpi } : answer;
    },
  };
}
