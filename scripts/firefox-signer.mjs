// Has Mozilla sign the Firefox add-on, for distribution by ourselves ("unlisted"), with Mozilla's own web-ext:
//
//   webExtSigner.sign({ sourceDir, version, artifactsDir, keys: { issuer, secret }, timeoutMs, notes?, log? })
//     -> { state: "signed", xpi }   xpi: the file that web-ext downloaded, in artifactsDir
//      | { state: "rejected" | "held" | "timeout" | "exists" | "failed", message, used? }   message: what Mozilla
//        or web-ext said. used: Mozilla signed it all the same, so this version number is used up
//
// Only scripts/sign-firefox.mjs uses it, after its checks. web-ext is pinned in tools/web-ext. It is other
// people's code and gets the keys, so it gets nothing else: an environment made here, without a setting of
// the user's that could send the keys to another address, a home folder of its own, no config files and no
// look for updates. The keys go by that environment, never as arguments, which other programs can read.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const TOOL = join(dirname(fileURLToPath(import.meta.url)), "..", "tools", "web-ext");
export const WEB_EXT = join(TOOL, "node_modules", "web-ext", "bin", "web-ext.js");
const MOZILLA = "https://addons.mozilla.org/api/v5/";
const HIDDEN = "[hidden]";

/** Takes the keys, and the tokens web-ext makes of them, out of a text that is shown. */
export function cleaner({ issuer = "", secret = "" } = {}) {
  const forms = [issuer, secret].filter(Boolean).flatMap((v) => {
    const bytes = Buffer.from(v);
    return [v, encodeURIComponent(v), JSON.stringify(v).slice(1, -1), bytes.toString("base64"), bytes.toString("base64url"), bytes.toString("hex")];
  });
  const values = [...new Set(forms)].sort((a, b) => b.length - a.length);
  return (text) => values.reduce((t, v) => t.replaceAll(v, HIDDEN), String(text)).replace(/\beyJ[\w-]+\.[\w-]+(\.[\w-]*)?/g, HIDDEN);
}

/** The environment of web-ext: what Node needs, and the keys when it is to sign. */
export function webExtEnv(home, keys = null, env = process.env) {
  const kept = Object.fromEntries(["PATH", "Path", "SystemRoot", "ComSpec", "LANG"].filter((k) => env[k]).map((k) => [k, env[k]]));
  return {
    ...kept,
    HOME: home, USERPROFILE: home, APPDATA: home, XDG_CONFIG_HOME: join(home, "config"), TMPDIR: home, TEMP: home, TMP: home,
    NO_UPDATE_NOTIFIER: "1",
    NO_COLOR: "1",
    ...(keys && { WEB_EXT_API_KEY: keys.issuer, WEB_EXT_API_SECRET: keys.secret }),
  };
}

/**
 * What the end of a run means. The texts are web-ext 10.10.0's (lib/util/submit-addon.js) and, in them, the
 * answer of Mozilla's server.
 */
export function resultOf({ code, output, killed = false }) {
  const message = output.trim();
  if (killed) return { state: "timeout", message: `${message}\nweb-ext was stopped: it took too long.`.trim() };
  if (code === 0) return { state: "signed" };
  // The download comes after the approval.
  if (/\bDownload of signed xpi failed|\bDownloading \S+ failed/.test(message)) return { state: "failed", message, used: true };
  if (/\bApproval: timeout exceeded/.test(message)) return { state: "held", message }; // names where the file will be
  if (/\bValidation: timeout exceeded/.test(message)) return { state: "timeout", message };
  if (/\bversion\b[^\n]*\b(already exists|was uploaded before)/i.test(message)) return { state: "exists", message };
  if (/\bValidation failed:/.test(message)) return { state: "rejected", message };
  // With a body Mozilla refused it; without one (HTTP 500 and up) its server had a problem.
  if (/\b(Upload failed|Submission failed \(\d\)|Getting details failed): [^\n]*\n\s*[[{"]/.test(message) && !/Too Many Requests|: 429\b/.test(message)) return { state: "rejected", message };
  return { state: "failed", message: message || `web-ext ended with code ${code}` };
}

/**
 * Runs web-ext: { code, output, killed }. Every whole line goes to `log`, cleaned. signal: an AbortSignal that
 * stops it. script: for tests only, as in the functions below; no command has an option for it.
 */
export function runWebExt(args, { env, cwd, clean = (t) => t, log = () => {}, limitMs, signal, script = WEB_EXT }) {
  return new Promise((resolve, reject) => {
    if (!existsSync(script)) return reject(new Error(`web-ext is not installed. Run: npm ci --ignore-scripts --prefix ${TOOL}`));
    const child = spawn(process.execPath, [script, ...args], { env, cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const lines = [];
    let killed = false;
    const kill = () => {
      killed = true;
      child.kill("SIGKILL");
    };
    const timer = setTimeout(kill, limitMs);
    if (signal?.aborted) kill();
    signal?.addEventListener("abort", kill, { once: true });
    // By whole lines: a key cut in two would not be recognised.
    for (const stream of [child.stdout, child.stderr]) {
      let rest = "";
      const take = (line) => {
        const text = clean(line.replace(/\r$/, ""));
        lines.push(text);
        log(text);
      };
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        const all = (rest + chunk).split("\n");
        rest = all.pop();
        all.forEach(take);
      });
      stream.on("end", () => rest && take(rest));
    }
    const over = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", kill);
    };
    child.once("error", (err) => {
      over();
      reject(err);
    });
    child.once("close", (code) => {
      over();
      resolve({ code, output: lines.join("\n"), killed });
    });
  });
}

/** `web-ext lint` of a folder, without the keys: { ok, output }. Nothing is sent. */
export async function lintAddon(sourceDir, { script, signal } = {}) {
  const home = mkdtempSync(join(tmpdir(), "autodom-lint-"));
  try {
    // --self-hosted: the manifest may name our own address for updates.
    const r = await runWebExt(["lint", "--source-dir", sourceDir, "--self-hosted", "--boring", "--no-config-discovery", "--no-input"], { env: webExtEnv(home), cwd: home, limitMs: 120000, script, signal });
    return { ok: r.code === 0, output: r.output };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

export const signArgs = ({ sourceDir, artifactsDir, timeoutMs, metadata }) => [
  "sign", "--channel", "unlisted", "--source-dir", sourceDir, "--artifacts-dir", artifactsDir, "--amo-base-url", MOZILLA,
  "--timeout", String(timeoutMs), "--no-config-discovery", "--no-input", ...(metadata ? ["--amo-metadata", metadata] : []),
];

export const webExtSigner = {
  async sign({ sourceDir, version, artifactsDir, keys, timeoutMs = 15 * 60_000, notes, log = console.log, signal }, { script } = {}) {
    const home = mkdtempSync(join(tmpdir(), "autodom-sign-"));
    const clean = cleaner(keys);
    try {
      mkdirSync(artifactsDir, { recursive: true });
      const metadata = notes ? join(home, "metadata.json") : null;
      if (metadata) writeFileSync(metadata, JSON.stringify({ version: { approval_notes: notes } }));
      const run = await runWebExt(signArgs({ sourceDir, artifactsDir, timeoutMs, metadata }), {
        // It waits for the validation and for the approval, each up to timeoutMs, and then downloads.
        env: webExtEnv(home, keys), cwd: home, clean, log, limitMs: 2 * timeoutMs + 5 * 60_000, signal, script,
      });
      const result = resultOf(run);
      if (result.state !== "signed") return result;
      const files = readdirSync(artifactsDir).filter((f) => f.endsWith(".xpi"));
      if (files.length !== 1) return { state: "failed", message: `web-ext said that version ${version} is signed, but left ${files.length} files`, used: true };
      return { state: "signed", xpi: join(artifactsDir, files[0]) };
    } catch (err) {
      return { state: "failed", message: clean(err.message) };
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
};
