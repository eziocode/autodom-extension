// Which files AutoDOM may read for an agent (uploads, workflow imports) and where it
// may write for one (exports, HARs, traces).
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import vm from "node:vm";
import { allowedFolders, isPrivateName, readableFile, within, writableFile, writeUserFile } from "../server/file-access.js";
import { readRoutineFile, writeExport } from "../server/automation-store.js";
import { writeArtifact, writeHarFiles } from "../server/har-export.js";

const mode = async (p) => (await stat(p)).mode & 0o777;

async function box(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "adf-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  for (const d of ["home/Documents/.hidden", "home/Downloads", "home/.ssh", "home/.autodom/exports", "outside", "project/src"]) await mkdir(join(root, d), { recursive: true });
  for (const f of ["home/Documents/cv.pdf", "home/Documents/.env", "home/Documents/.hidden/a.txt", "home/Documents/server.pem", "home/.ssh/id_ed25519", "home/notes.txt", "outside/a.txt", "project/src/a.txt"]) {
    await writeFile(join(root, f), f);
  }
  await symlink(join(home, ".ssh/id_ed25519"), join(home, "Documents/photo.png"));
  await symlink(join(root, "outside"), join(home, "Documents/shared"));
  await symlink(join(home, "Documents/cv.pdf"), join(home, "Downloads/link.pdf"));
  const folders = allowedFolders({ env: {}, home, cwd: join(root, "project"), tmp: join(root, "tmp"), appHome: join(home, ".autodom") });
  return { root, home, folders, p: (f) => join(root, f) };
}

test("the allowed folders: the user's own, the project, and what AUTODOM_FILE_DIRS adds", () => {
  const at = (o) => allowedFolders({ env: {}, home: "/u/me", cwd: "/u/me/dev/app", tmp: "/tmp/x", appHome: "/u/me/.autodom", ...o });
  const usual = at({});
  for (const f of ["/u/me/Documents", "/u/me/Downloads", "/u/me/Desktop", "/tmp/x", "/u/me/dev/app", "/u/me/.autodom/exports"]) assert.ok(usual.includes(f), f);
  assert.ok(!usual.includes("/u/me") && !usual.includes("/u/me/.autodom"), "not the home folder, not the logs");
  // Started from the home folder, above it, or from the root: no project to speak of.
  for (const cwd of ["/u/me", "/u", "/"]) assert.ok(!at({ cwd }).includes(cwd), cwd);
  const more = at({ env: { AUTODOM_FILE_DIRS: ["/data/up", "~/work", "relative", " "].join(delimiter) } });
  assert.ok(more.includes("/data/up") && more.includes("/u/me/work"));
  assert.ok(!more.some((f) => /relative/.test(f)));
});

test("a file is read only from an allowed folder, by its real path", async (t) => {
  const { p, folders } = await box(t);
  assert.equal(await readableFile(p("home/Documents/cv.pdf"), folders), p("home/Documents/cv.pdf"));
  assert.equal(await readableFile(p("home/Downloads/link.pdf"), folders), p("home/Documents/cv.pdf"), "a link inside");
  assert.equal(await readableFile(p("project/src/a.txt"), folders), p("project/src/a.txt"));
  for (const [f, why] of [
    ["outside/a.txt", /outside the folders.*AUTODOM_FILE_DIRS/s],
    ["home/notes.txt", /outside the folders/],
    ["home/Documents/../notes.txt", /outside the folders/],
    ["home/Documents/shared/a.txt", /outside the folders/],
    ["home/Documents/photo.png", /outside the folders|private/],
    ["home/Documents/.env", /hidden|private/],
    ["home/Documents/.hidden/a.txt", /hidden/],
    ["home/Documents/server.pem", /private/],
    ["project/src", /not a file/],
    ["home/Documents/none.txt", /does not exist/],
  ]) {
    await assert.rejects(readableFile(`${p(".")}/${f}`, folders), why, f);
  }
  await assert.rejects(readableFile("cv.pdf", folders), /absolute/);
});

test("names that hold keys and logins are private; ordinary ones are not", () => {
  const ctx = { chrome: { storage: {} }, setTimeout, clearTimeout, URL };
  ctx.globalThis = ctx;
  vm.runInNewContext(readFileSync(new URL("../extension/background/action-gate.js", import.meta.url), "utf8"), ctx);
  const upload = (name) => ctx.AutoDOMActionGate.uploadRefusal({ files: [`/u/me/Documents/${name}`] });
  for (const name of [".env", "id_rsa", "id_ed25519.old", "a.pem", "A.KEY", "b.p12", "c.pfx", "vault.kdbx", "credentials", "credentials.json", "secrets.yaml", "service-account-prod.json", "autodom-bridge-9876.json", "Login Data", "Cookies", "logins.json", "key4.db", "wallet.dat"]) {
    assert.equal(isPrivateName(name), true, name);
    assert.ok(upload(name), `extension: ${name}`);
  }
  for (const name of ["cv.pdf", "keynote.key.pdf", "cookies.txt.png", "monkey.jpg", "secretary.docx", "a.crt", "report.json", "tokens-of-love.mp3"]) {
    assert.equal(isPrivateName(name), false, name);
    assert.equal(upload(name), null, `extension: ${name}`);
  }
  assert.ok(ctx.AutoDOMActionGate.uploadRefusal({ filePath: "/u/me/.ssh/config" }), "a hidden folder");
  assert.ok(ctx.AutoDOMActionGate.uploadRefusal({ files: ["C:\\Users\\me\\.aws\\x.txt"] }), "on Windows too");
});

test("a file is written only in an allowed folder, never over another one unasked", async (t) => {
  const { p, folders } = await box(t);
  const to = p("home/Documents/new/out.json");
  assert.equal(await writableFile(to, folders), to);
  await writeUserFile(to, "1", folders);
  assert.equal(await mode(to), 0o600);
  await assert.rejects(writeUserFile(to, "2", folders), /exists.*overwrite:true/);
  assert.equal(await readFile(to, "utf8"), "1");
  await writeUserFile(to, "2", folders, { overwrite: true });
  assert.equal(await readFile(to, "utf8"), "2");

  for (const [f, why] of [
    ["outside/x.json", /outside the folders/],
    ["home/Documents/shared/x.json", /outside the folders/],
    ["home/Documents/../x.json", /outside the folders/],
    ["project/.vscode/tasks.json", /hidden/],
    ["project/.mcp.json", /hidden/],
  ]) {
    await assert.rejects(writeUserFile(`${p(".")}/${f}`, "x", folders, { overwrite: true }), why, f);
  }
  // A link is replaced, not followed.
  await symlink(p("outside/a.txt"), p("home/Documents/trap.json"));
  await assert.rejects(writeUserFile(p("home/Documents/trap.json"), "x", folders), /exists/);
  await writeUserFile(p("home/Documents/trap.json"), "x", folders, { overwrite: true });
  assert.equal(await readFile(p("outside/a.txt"), "utf8"), "outside/a.txt");
});

test("workflow imports and exports, HARs and traces all follow it", async (t) => {
  const { p, home, folders } = await box(t);
  await writeFile(p("outside/wf.json"), "{}");
  await writeFile(p("project/wf.md"), "# wf");
  await assert.rejects(readRoutineFile(p("outside/wf.json"), folders), /outside the folders/);
  assert.equal(await readRoutineFile(p("project/wf.md"), folders), "# wf");
  await assert.rejects(readRoutineFile(p("project/src/a.txt"), folders), /\.json or \.md/);

  const app = join(home, ".autodom");
  const own = await writeExport({ filename: "wf.md", content: "1" }, app, folders);
  assert.equal(await mode(own), 0o600);
  await writeExport({ filename: "wf.md", content: "2" }, app, folders);
  assert.equal(await readFile(own, "utf8"), "2", "its own export folder keeps the latest");
  await assert.rejects(writeExport({ content: "x", path: p("outside/wf.md") }, app, folders), /outside the folders/);
  await assert.rejects(writeExport({ content: "x", path: p("project/wf.md") }, app, folders), /exists/);
  await writeExport({ content: "x", path: p("project/wf.md"), overwrite: true }, app, folders);
  assert.equal(await readFile(p("project/wf.md"), "utf8"), "x");

  await assert.rejects(writeArtifact("traces", "{}", { path: p("outside/t.json"), ext: ".json", folders }), /outside the folders/);
  assert.equal(await mode(await writeArtifact("traces", "{}", { path: p("project/t.json"), ext: ".json", folders })), 0o600);
  const har = { log: { entries: [], pages: [] } };
  await assert.rejects(writeHarFiles(har, { path: p("outside/a.har"), folders }), /outside the folders/);
  assert.equal(await mode((await writeHarFiles(har, { path: p("project/a.har"), folders })).path), 0o600);
});

test("a check that never ends is given up after its time, or when the call is cancelled", async () => {
  const never = new Promise(() => {});
  assert.equal(await within(Promise.resolve("x"), 1000), "x");
  await assert.rejects(within(Promise.reject(new Error("no")), 1000), /no/);
  assert.equal(await within(never, 10), null);
  const abort = new AbortController();
  const waits = within(never, 60000, abort.signal);
  abort.abort();
  assert.equal(await waits, null);
  assert.equal(await within(Promise.reject(new Error("late")), 1000, abort.signal), null);
});
