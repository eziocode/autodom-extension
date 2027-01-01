// print_to_pdf on its way to the client: a small PDF in the reply, a larger one in a file.
// Through the real server, with a stand-in extension that makes the PDF.
import box from "./helpers/isolate.cjs";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startBridge } from "./helpers/fake-bridge.mjs";

const pdf = (bytes) => Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(bytes, 0xe2), Buffer.from("\n%%EOF")]);
const SMALL = pdf(1000);
const LARGE = pdf(60000);
const NOTE = "Base64-encoded PDF. Decode and save as .pdf file.";
const folder = join(box.home, "Downloads", "autodom-pdf");
mkdirSync(join(box.home, "Downloads")); // as every user has one; files go only into folders that are there

let bridge;
let made = SMALL;
before(async () => {
  bridge = await startBridge((msg) => {
    if (msg.tool !== "print_to_pdf") return { ok: true };
    return made instanceof Buffer ? { success: true, data: made.toString("base64"), note: NOTE } : made;
  }, { HOME: box.home, USERPROFILE: box.home });
});
after(() => bridge?.stop());

test("a PDF that fits comes in the reply, with the fields it always had", async () => {
  made = SMALL;
  const reply = await bridge.call("print_to_pdf", {});
  assert.deepEqual(reply, { success: true, data: SMALL.toString("base64"), note: NOTE });
  assert.equal(existsSync(folder), false);
});

test("a larger one is written to the Downloads folder, whole", async () => {
  made = LARGE;
  const reply = await bridge.call("print_to_pdf", {});
  assert.deepEqual(Object.keys(reply), ["success", "path", "bytes"], JSON.stringify(reply).slice(0, 300));
  assert.equal(reply.bytes, LARGE.length);
  assert.ok(reply.path.startsWith(folder) && reply.path.endsWith(".pdf"), reply.path);
  assert.ok(readFileSync(reply.path).equals(LARGE));
});

test("filePath: written there whatever its size, and the page never gets the path", async () => {
  made = SMALL;
  const file = join(box.tmp, "out", "page.pdf");
  const reply = await bridge.call("print_to_pdf", { filePath: file, landscape: true });
  assert.deepEqual(reply, { success: true, path: file, bytes: SMALL.length });
  assert.ok(readFileSync(file).equals(SMALL));
  const sent = bridge.frames.at(-1).params;
  assert.equal(sent.landscape, true);
  assert.deepEqual([sent.filePath, sent.overwrite], [undefined, undefined]);
});

test("nothing is replaced without overwrite, and only an absolute .pdf path is taken", async () => {
  made = LARGE;
  const file = join(box.tmp, "kept.pdf");
  writeFileSync(file, "mine");
  assert.match((await bridge.call("print_to_pdf", { filePath: file })).error, /exists; pass overwrite:true/);
  assert.equal(readFileSync(file, "utf8"), "mine");
  assert.match((await bridge.call("print_to_pdf", { filePath: "page.pdf" })).error, /absolute/);
  assert.match((await bridge.call("print_to_pdf", { filePath: join(box.tmp, "page.txt") })).error, /must end in \.pdf/);
  // A link that leads nowhere yet would lead the PDF out of the folder.
  const elsewhere = join(box.home, "elsewhere.pdf");
  const link = join(box.tmp, "link.pdf");
  symlinkSync(elsewhere, link);
  assert.ok((await bridge.call("print_to_pdf", { filePath: link })).error);
  assert.equal(existsSync(elsewhere), false);
  assert.equal((await bridge.call("print_to_pdf", { filePath: file, overwrite: true })).path, file);
  assert.ok(readFileSync(file).equals(LARGE));
});

test("a script gets the PDF itself, however large", async () => {
  made = LARGE;
  const files = readdirSync(folder).length;
  const reply = await bridge.call("run_code", { code: "const r = await autodom.print_to_pdf({}); return [r.data.length, r.path ?? null];" });
  assert.deepEqual(reply.result, [LARGE.toString("base64").length, null], JSON.stringify(reply).slice(0, 300));
  assert.equal(readdirSync(folder).length, files);
});

test("an error of the browser stays as it is", async () => {
  made = { error: "print_to_pdf is not possible in Firefox: why" };
  assert.deepEqual(await bridge.call("print_to_pdf", { filePath: join(box.tmp, "none.pdf") }), made);
  assert.equal(existsSync(join(box.tmp, "none.pdf")), false);
});

test("with uncut replies (AUTODOM_OUTPUT=full) a larger one stays in the reply too", async () => {
  const full = await startBridge(() => ({ success: true, data: LARGE.toString("base64"), note: NOTE }), { AUTODOM_OUTPUT: "full" });
  try {
    assert.equal((await full.call("print_to_pdf", {})).data, LARGE.toString("base64"));
  } finally {
    await full.stop();
  }
});

test("a PDF the link could not carry is an error, and the link stays", async () => {
  const { ready } = await import("./helpers/sw-harness.mjs");
  const sw = await ready({ cdp: { "Page.printToPDF": () => ({ data: "x".repeat(28 * 1024 * 1024 + 1) }) } });
  const { result } = await sw.tool("print_to_pdf", {});
  assert.match(result.error, /over 21 MB/);
  assert.equal(result.data, undefined);
});
