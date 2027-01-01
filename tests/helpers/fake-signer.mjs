// A signer for tests: it asks nobody and signs nothing. Only tests import it (tests/sign-firefox.test.mjs
// proves that), and its file is refused wherever a signed one is needed, since it has no signature.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { zip } from "./zip.mjs";

export const FAKE_FILE = "TEST-NOT-SIGNED.xpi";

/**
 * @param {{ state: string, message?: string, seal?: (files: object) => object, add?: Record<string, string>, leave?: boolean }} answer
 *   what sign() resolves to. For "signed" it makes FAKE_FILE of the source; seal: makes a signature of a
 *   test's own for it (test-ca.mjs); add: more files. leave: makes the file for another state too, as an
 *   interrupted download would.
 */
export function fakeSigner({ seal = () => ({}), add = {}, leave = false, ...answer }) {
  const calls = [];
  return {
    calls,
    async sign(input) {
      calls.push(input);
      if (answer.state !== "signed" && !leave) return answer;
      const names = readdirSync(input.sourceDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
      const files = Object.fromEntries(names.map((f) => [relative(input.sourceDir, f).split(sep).join("/"), readFileSync(f)]));
      const xpi = join(input.artifactsDir, FAKE_FILE);
      writeFileSync(xpi, zip({ ...files, ...seal(files), ...add }));
      return answer.state === "signed" ? { ...answer, xpi } : answer;
    },
  };
}
