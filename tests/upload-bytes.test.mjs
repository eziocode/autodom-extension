// A Firefox add-on cannot open a path. For a pending upload_file call it asks the bridge
// for the contents (GET_UPLOAD_CONTENTS, by the call's ID), and the bridge reads the paths
// it kept from that call (server/upload-bytes.js). The call frame is the same everywhere.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBridge } from "./helpers/fake-bridge.mjs";
import { linkBrowser } from "./helpers/link.cjs";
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

const ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// What the add-on in Firefox does: asks on a linked socket, by a call's ID.
function askContents(socket, id) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer for ${id}`)), 5000);
    const onMessage = (data) => {
      const message = JSON.parse(String(data));
      if (message.type !== "UPLOAD_CONTENTS" || message.id !== id) return;
      clearTimeout(timer);
      socket.off("message", onMessage);
      resolve(message);
    };
    socket.on("message", onMessage);
    socket.send(JSON.stringify({ type: "GET_UPLOAD_CONTENTS", id }));
  });
}

// On a busy machine a slow check must not reach the server's own limit of 5 s.
const PATIENT = { AUTODOM_UPLOAD_CHECK_MS: "60000" };

// The server with a fake extension that treats uploads as `upload(frame, ask)` says.
async function withUploads(t, upload, env) {
  let bridge;
  bridge = await startBridge((m) => (m.tool === "upload_file" ? upload(m, () => askContents(bridge.ws, m.id)) : { success: true }), { ...PATIENT, ...env });
  t.after(() => bridge.stop());
  return bridge;
}
const asFirefox = async (_, ask) => {
  const { fileData, error } = await ask();
  return error ? { error: `Upload failed: ${error}` } : { success: true, files: fileData.length };
};
const REFUSED = "the AutoDOM server has no files for this call";

// All text the server left in its folder.
function written(at) {
  return readdirSync(at, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath ?? entry.path, entry.name), "latin1"))
    .join("\n");
}
const uploadsAudited = (bridge) => written(join(bridge.home, "audit")).split("\n").filter((l) => l.includes(`"tool":"upload_file"`)).map((l) => JSON.parse(l).decision);

test("the call goes out with its paths; the contents come on request, and are in no log or audit", async (t) => {
  let sent;
  const bridge = await withUploads(t, async (m, ask) => {
    sent = await ask();
    return m.params.selector === "#gone" ? { error: "Upload failed: File input not found: #gone" } : { success: true };
  }, { AUTODOM_AUDIT: "all" });
  const secret = file("minutes.txt", "the secret contents");
  const params = { selector: "#f", files: [secret, file("b.json", "{}")] };
  assert.deepEqual(await bridge.call("upload_file", params), { success: true });
  assert.deepEqual(sent.fileData, [
    { name: "minutes.txt", type: "text/plain", base64: b64("the secret contents") },
    { name: "b.json", type: "application/json", base64: b64("{}") },
  ]);
  assert.match(JSON.stringify(await bridge.call("upload_file", { selector: "#gone", filePath: secret })), /File input not found/);
  assert.deepEqual(bridge.frames[0].params, params);
  // The same keys as any other call's frame.
  await bridge.call("click", { selector: "#go" });
  assert.deepEqual(Object.keys(bridge.frames[0]), Object.keys(bridge.frames.at(-1)));
  assert.equal(JSON.stringify(bridge.frames).includes(b64("the secret contents")), false);

  await pause(200);
  const left = written(bridge.home);
  assert.match(left, /\[upload_file\] Upload failed: File input not found/, "the error log is in this folder");
  assert.deepEqual(uploadsAudited(bridge), ["executed", "error"]);
  for (const text of ["the secret contents", b64("the secret contents"), "fileData"]) assert.equal(left.includes(text), false, text);
});

test("an upload keeps its place before the next call, whatever its size", async (t) => {
  for (const [asks, bytes] of [[false, 1024], [false, 5_000_000], [true, 1024], [true, 5_000_000]]) {
    const bridge = await withUploads(t, asks ? asFirefox : () => ({ success: true }));
    const files = [sized(`order-${bytes}.bin`, bytes)];
    await Promise.all([bridge.call("upload_file", { selector: "#f", files }), bridge.call("click", { selector: "#go" })]);
    assert.deepEqual(bridge.frames.map((f) => f.tool), ["upload_file", "click"], `asks ${asks}, ${bytes} bytes`);
  }
});

// Enough paths that their check takes a while.
const slowly = (path, times = 4000) => Array(times).fill(path);

test("calls keep their order around two uploads, the second one slow", async (t) => {
  const bridge = await withUploads(t, () => ({ success: true }));
  const one = file("one.txt", "x");
  const upload = (files) => bridge.call("upload_file", { selector: "#f", files });
  const click = (selector) => bridge.call("click", { selector });
  await Promise.all([upload(slowly(one, 500)), click("#1"), upload(slowly(one)), click("#2")]);
  assert.deepEqual(bridge.frames.map((f) => f.params.files?.length ?? f.params.selector), [500, "#1", 4000, "#2"]);
});

test("a call that waits for the browser to link again keeps its place before a later upload", async (t) => {
  const bridge = await withUploads(t, () => ({ success: true }));
  bridge.ws.close();
  await pause(200);
  const files = slowly(file("one.txt", "x"), 1000);
  const calls = [bridge.call("click", { selector: "#go" }), bridge.call("upload_file", { selector: "#f", files })];
  await pause(20);
  const again = await linkBrowser(bridge.port, { origin: ORIGIN });
  t.after(() => again.close());
  const tools = [];
  again.on("message", (data) => {
    const m = JSON.parse(String(data));
    if (m.type !== "TOOL_CALL") return;
    tools.push(m.tool);
    again.send(JSON.stringify({ type: "TOOL_RESULT", id: m.id, result: { success: true } }));
  });
  again.send(JSON.stringify({ type: "KEEPALIVE", instanceId: "undo-e2e", features: ["domains", "approvals"] }));
  await Promise.all(calls);
  assert.deepEqual(tools, ["click", "upload_file"]);
});

test("the page of a held upload is asked for before the next call can change it", async (t) => {
  const bridge = await withUploads(t, () => ({ success: true }), { AUTODOM_CONFIRM_MODE: "true" });
  const tools = [];
  bridge.ws.on("message", (data) => {
    const m = JSON.parse(String(data));
    if (m.type === "TOOL_CALL") tools.push(m.tool);
  });
  const [held, click] = await Promise.all([
    bridge.call("upload_file", { selector: "#f", files: slowly(file("one.txt", "x"), 1000) }),
    bridge.call("click", { selector: "#next" }),
  ]);
  assert.equal(click.success, true);
  assert.match(JSON.stringify(held), /confirmRequired/);
  assert.deepEqual(tools, ["__approval_page", "click"]);
});

test("an upload whose check takes too long is an error and is not sent; the others go on", async (t) => {
  const bridge = await withUploads(t, () => ({ success: true }), { AUTODOM_UPLOAD_CHECK_MS: "5" });
  const [late, click] = await Promise.all([
    bridge.call("upload_file", { selector: "#f", files: slowly(file("one.txt", "x"), 20000) }),
    bridge.call("click", { selector: "#submit" }),
  ]);
  assert.match(late.error, /Not uploaded: .*in time.*went first/);
  assert.equal(late.success, undefined);
  assert.equal(click.success, true);
  await pause(1500); // the check goes on, but sends nothing
  assert.deepEqual(bridge.frames.map((f) => f.tool), ["click"]);
});

test("a call that is cancelled while it waits behind an upload is not sent", async (t) => {
  const bridge = await withUploads(t, () => ({ success: true }));
  const upload = bridge.call("upload_file", { selector: "#f", files: slowly(file("one.txt", "x")) });
  const click = bridge.rpc("tools/call", { name: "click", arguments: { selector: "#go" } });
  await bridge.rpc.cancelLast();
  assert.equal((await click).cancelled, true);
  assert.equal((await upload).success, true);
  const cancelled = bridge.rpc("tools/call", { name: "upload_file", arguments: { selector: "#f", files: slowly(file("one.txt", "x")) } });
  await bridge.rpc.cancelLast();
  await cancelled;
  await bridge.call("get_page_info", {});
  assert.deepEqual(bridge.frames.map((f) => f.tool), ["upload_file", "get_page_info"]);
});

test("an upload that is refused does not hold up the next calls", async (t) => {
  const bridge = await withUploads(t, () => ({ success: true }));
  const upload = (path) => bridge.call("upload_file", { selector: "#f", files: [path] });
  const [gone, good, click] = await Promise.all([upload(join(dir, "nowhere.txt")), upload(file("good.txt", "x")), bridge.call("click", { selector: "#go" })]);
  assert.match(gone.error, /Not uploaded/);
  assert.equal(good.success && click.success, true);
  assert.deepEqual(bridge.frames.map((f) => f.tool), ["upload_file", "click"]);
});

test("a file that cannot be sent: the reason comes back, and no contents", async (t) => {
  const bridge = await withUploads(t, asFirefox);
  const error = async (files) => JSON.stringify(await bridge.call("upload_file", { selector: "#f", files }));
  assert.match(await error([join(dir, "nowhere.txt")]), /Not uploaded: .*nowhere\.txt does not exist or cannot be read/);
  assert.match(await error([dir]), /Not uploaded: .* is not a file/);
  assert.match(await error([sized("big.bin", UPLOAD_MAX_BYTES + 1)]), /Upload failed: the files are 20\.1 MB together; .* at most 20 MB/);
});

test("a call the rules refuse gives the rule's text and is audited as blocked", async (t) => {
  const refusal = "Blocked by your approval rule (deny destructive on x.test): upload_file on x.test.";
  const bridge = await withUploads(t, () => ({ error: refusal, blocked: true }), { AUTODOM_AUDIT: "all" });
  const reply = await bridge.call("upload_file", { selector: "#f", files: [file("plain.txt", "x")] });
  assert.match(JSON.stringify(reply), /Blocked by your approval rule/);
  await pause(200);
  assert.deepEqual(uploadsAudited(bridge), ["blocked"]);
});

test("a call held for approval reads nothing until it is approved", async (t) => {
  const late = file("late.txt", "early");
  let sent;
  const bridge = await withUploads(t, async (m, ask) =>
    m.confirmed ? ((sent = await ask()), { success: true, files: sent.fileData.length }) : { approvalRequired: true, tool: "upload_file", tier: "destructive", domain: "x.test", message: "ask" });
  const held = await bridge.call("upload_file", { selector: "#f", files: [late] });
  assert.equal(held.confirmRequired, true, JSON.stringify(held));
  assert.equal((await askContents(bridge.ws, bridge.frames[0].id)).error, REFUSED, "a held call is over");
  writeFileSync(late, "now");
  await bridge.approve(held.confirmId);
  const approved = await bridge.call("confirm_action", { confirmId: held.confirmId });
  assert.deepEqual(approved.result, { success: true, files: 1 });
  assert.equal(sent.fileData[0].base64, b64("now"), "read after the user's yes");
});

test("no contents for an unknown call, a finished call, a second request, another tool or another browser", async (t) => {
  const answers = {};
  let other;
  let bridge;
  const small = file("small.txt", "x");
  bridge = await startBridge(async (m) => {
    if (m.tool !== "upload_file") {
      answers.otherTool = await askContents(bridge.ws, m.id);
      return { success: true };
    }
    answers.otherBrowser = await askContents(other, m.id);
    answers.unknown = await askContents(bridge.ws, m.id + 1);
    answers.first = await askContents(bridge.ws, m.id);
    answers.second = await askContents(bridge.ws, m.id);
    return { success: true };
  });
  t.after(() => bridge.stop());
  other = await linkBrowser(bridge.port, { origin: ORIGIN });
  other.send(JSON.stringify({ type: "KEEPALIVE", instanceId: "other-browser" }));
  await pause(100);
  assert.deepEqual(await bridge.call("upload_file", { selector: "#f", files: [small] }), { success: true });
  answers.finished = await askContents(bridge.ws, bridge.frames[0].id);
  await bridge.call("click", { selector: small });
  other.close();
  assert.equal(answers.first.fileData.length, 1, "another browser asking first does not use it up");
  delete answers.first;
  assert.deepEqual(Object.keys(answers).sort(), ["finished", "otherBrowser", "otherTool", "second", "unknown"]);
  for (const [who, answer] of Object.entries(answers)) {
    assert.equal(answer.error, REFUSED, who);
    assert.equal("fileData" in answer, false, who);
  }
});
