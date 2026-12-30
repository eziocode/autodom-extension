// A Firefox add-on cannot open a path, so for upload_file the bridge reads the files
// and adds their contents to the call frame (server/upload-bytes.js, sendToolCall in
// server/index.js). Chromium still gets the paths alone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBridge } from "./helpers/fake-bridge.mjs";
import { readUploadFiles, uploadPaths, UPLOAD_MAX_BYTES } from "../server/upload-bytes.js";

const dir = mkdtempSync(join(tmpdir(), "autodom-upload-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const file = (name, content = "") => {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
};
const sized = (name, bytes) => {
  const path = file(name);
  truncateSync(path, bytes); // a sparse file: nothing is written
  return path;
};
const b64 = (text) => Buffer.from(text).toString("base64");

test("name, type and contents, in the order given", async () => {
  const files = [file("résumé ✓.PDF", "%PDF"), file("data.csv", "1,2"), file("Makefile", "all:"), file("empty.txt")];
  assert.deepEqual(await readUploadFiles(files), [
    { name: "résumé ✓.PDF", type: "application/pdf", base64: b64("%PDF") },
    { name: "data.csv", type: "text/csv", base64: b64("1,2") },
    { name: "Makefile", type: "", base64: b64("all:") },
    { name: "empty.txt", type: "text/plain", base64: "" },
  ]);
});

test("a missing path, a folder, a relative path and a pipe are refused with the reason", async () => {
  const good = file("good.txt", "x");
  await assert.rejects(readUploadFiles([good, join(dir, "none.txt")]), { message: `there is no file at ${join(dir, "none.txt")}` });
  await assert.rejects(readUploadFiles([dir]), { message: `${dir} is a folder` });
  await assert.rejects(readUploadFiles(["good.txt"]), { message: "good.txt is not an absolute path" });
  if (process.platform !== "win32") {
    const pipe = join(dir, "pipe");
    execFileSync("mkfifo", [pipe]);
    await assert.rejects(readUploadFiles([pipe]), { message: `${pipe} is not a regular file` });
  }
});

test("a file it may not read is refused with the reason", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  const locked = file("locked.txt", "x");
  chmodSync(locked, 0);
  await assert.rejects(readUploadFiles([locked]), { message: `no permission to read ${locked}` });
});

test("20 MB together is the limit, checked before anything is read", async () => {
  assert.equal(UPLOAD_MAX_BYTES, 20 * 1024 * 1024);
  const all = await readUploadFiles([sized("half-a.bin", UPLOAD_MAX_BYTES / 2), sized("half-b.bin", UPLOAD_MAX_BYTES / 2)]);
  assert.equal(all.length, 2);
  const huge = sized("huge.bin", 3 * 1024 ** 3); // more than readFile can hold: reading it would give another error
  await assert.rejects(readUploadFiles([file("small.txt", "x"), huge]), { message: "the files are 3072.1 MB together; an upload to this browser takes at most 20 MB" });
  await assert.rejects(readUploadFiles([join(dir, "half-a.bin"), join(dir, "half-b.bin"), join(dir, "small.txt")]), /at most 20 MB/);
});

test("the paths are the ones the extension would use", () => {
  assert.deepEqual(uploadPaths({ files: ["/a", "/b"], filePath: "/c" }), ["/a", "/b"]);
  assert.deepEqual(uploadPaths({ files: [], filePath: "/c" }), ["/c"]);
  assert.deepEqual(uploadPaths({ selector: "#f" }), []);
});

// ─── Through the real server ─────────────────────────────────

const FIREFOX = { name: "Firefox", engine: "gecko", hasWindow: true };
const upload = { selector: "#f" };

// All text the server left in its home and temp folder.
function written(...roots) {
  const texts = [];
  const walk = (at) => {
    for (const name of existsSync(at) ? readdirSync(at) : []) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else texts.push(readFileSync(path, "latin1"));
    }
  };
  roots.forEach(walk);
  return texts.join("\n");
}

test("a Firefox gets the contents beside the params, and they are in no log or audit", async (t) => {
  const tmp = join(dir, "tmp-a");
  mkdirSync(tmp);
  const bridge = await startBridge((m) => (m.params.selector === "#gone" ? { error: "Upload failed: File input not found: #gone" } : { success: true }), { AUTODOM_AUDIT: "all", TMPDIR: tmp }, { browser: FIREFOX });
  t.after(() => bridge.stop());
  const secret = file("secret.txt", "the secret contents");
  const params = { ...upload, files: [secret, file("b.json", "{}")] };
  assert.deepEqual(await bridge.call("upload_file", params), { success: true });
  const [frame] = bridge.frames;
  assert.deepEqual(frame.params, params);
  assert.deepEqual(frame.fileData, [
    { name: "secret.txt", type: "text/plain", base64: b64("the secret contents") },
    { name: "b.json", type: "application/json", base64: b64("{}") },
  ]);
  const failed = await bridge.call("upload_file", { selector: "#gone", filePath: secret });
  assert.match(JSON.stringify(failed), /File input not found/);

  await bridge.call("click", { selector: "#go" });
  assert.equal("fileData" in bridge.frames.at(-1), false, "no other tool gets any");

  await new Promise((r) => setTimeout(r, 200));
  const errorLog = "/tmp/autodom-tool-errors.log"; // not in the temporary folder: the path is fixed in the server
  const left = written(bridge.home, tmp) + (existsSync(errorLog) ? readFileSync(errorLog, "latin1") : "");
  assert.match(left, /"tool":"upload_file"/, "the call itself is audited");
  assert.match(left, /secret\.txt/);
  for (const text of ["the secret contents", b64("the secret contents"), "fileData"]) assert.equal(left.includes(text), false, text);
});

test("a file that cannot be sent never reaches the browser; the reply says why", async (t) => {
  const bridge = await startBridge(() => ({ success: true }), {}, { browser: FIREFOX });
  t.after(() => bridge.stop());
  const error = async (files) => JSON.stringify(await bridge.call("upload_file", { ...upload, files }));
  assert.match(await error([join(dir, "nowhere.txt")]), /Upload failed: there is no file at .*nowhere\.txt/);
  assert.match(await error([dir]), /Upload failed: .* is a folder/);
  assert.match(await error([sized("big.bin", UPLOAD_MAX_BYTES + 1)]), /Upload failed: the files are 20\.1 MB together; .* at most 20 MB/);
  assert.equal(bridge.frames.length, 0);
  // Without a path the extension answers, as in Chromium.
  await bridge.call("upload_file", upload);
  assert.deepEqual([bridge.frames.length, "fileData" in bridge.frames[0]], [1, false]);
});

test("the call frame for a Chromium is unchanged, also for a path that does not exist", async (t) => {
  for (const browser of [undefined, { name: "Chrome", hasWindow: true }, { name: "Chrome", engine: "chromium", hasWindow: true }]) {
    const bridge = await startBridge(() => ({ success: true }), {}, { browser });
    t.after(() => bridge.stop());
    const params = { ...upload, files: [file("a.txt", "x"), "/nowhere/at/all"] };
    const texts = [];
    bridge.ws.on("message", (data) => texts.push(String(data)));
    await bridge.call("upload_file", params);
    const text = texts.find((x) => x.includes("TOOL_CALL"));
    const { id, clientId, timeoutMs, ...rest } = JSON.parse(text);
    assert.deepEqual(Object.keys(JSON.parse(text)).slice(0, 6), ["type", "clientId", "id", "tool", "params", "timeoutMs"]);
    assert.deepEqual(rest.params, params);
    assert.equal(text.includes("fileData"), false);
    // The same keys as any other call.
    await bridge.call("click", { selector: "#go" });
    assert.deepEqual(Object.keys(JSON.parse(text)), Object.keys(JSON.parse(texts.findLast((x) => x.includes("TOOL_CALL")))));
  }
});
