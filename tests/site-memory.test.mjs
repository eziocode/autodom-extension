// Site memory (server/site-memory.js): what is learned from calls on a site,
// what is never kept, the caps, and the one-line hint.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SITE_LIMITS, createSiteMemory, originOf, siteMemoryEnabled, targetOf } from "../server/site-memory.js";

const O = "https://crm.test";
async function mem(t, env = {}) {
  const home = await mkdtemp(join(tmpdir(), "autodom-sites-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return { home, m: createSiteMemory({ home, env, flushMs: -1 }) };
}
const miss = (sel) => ({ error: `Element not found: ${sel}` });
const ok = { success: true };

test("the origin is all that is kept of a URL", () => {
  assert.equal(originOf("https://crm.test/lead/7?token=abc#x"), "https://crm.test");
  assert.equal(originOf("http://localhost:3000/a"), "http://localhost:3000");
  for (const bad of ["chrome://settings", "file:///etc/passwd", "about:blank", "", null, "not a url"]) assert.equal(originOf(bad), null, String(bad));
});

test("a target is a selector, a label or 'a ref'; typed text and quoted values are never a target", () => {
  assert.equal(targetOf("click", { selector: "#buy" }), 'selector "#buy"');
  assert.equal(targetOf("click", { text: "Buy now" }), 'text "Buy now"');
  assert.equal(targetOf("click", { ref: "@e4" }), "a ref from take_snapshot");
  assert.equal(targetOf("click", { selector: "@e4" }), "a ref from take_snapshot");
  assert.equal(targetOf("type_text", { text: "hunter2" }), null, "what was typed is not a target");
  assert.equal(targetOf("type_text", { selector: "#pw", text: "hunter2" }), 'selector "#pw"');
  assert.equal(targetOf("click", { selector: 'input[value="4111 1111 1111 1111"]' }), null);
  assert.equal(targetOf("click", { selector: "x".repeat(300) }), null);
  assert.equal(targetOf("evaluate_script", { selector: "#a" }), null, "only tools that act on an element");
});

test("a miss followed by a success of the same tool is a fix, and comes back as the hint for that miss", async (t) => {
  const { m, home } = await mem(t);
  await m.observe({ origin: O, tool: "click", params: { selector: "#buy" }, result: miss("#buy") });
  await m.observe({ origin: O, tool: "take_snapshot", params: {}, result: { snapshot: "..." } });
  await m.observe({ origin: O, tool: "click", params: { text: "Buy now" }, result: ok });
  const line = await m.hintFor({ origin: O, tool: "click", params: { selector: "#buy" }, failed: true });
  assert.equal(line, 'On this site before: click with text "Buy now" worked when selector "#buy" did not (1x).');
  assert.ok(line.length <= SITE_LIMITS.hintChars);
  // Seen again: counted, not duplicated.
  await m.observe({ origin: O, tool: "click", params: { selector: "#buy" }, result: miss("#buy") });
  await m.observe({ origin: O, tool: "click", params: { text: "Buy now" }, result: ok });
  const data = await m.read(O);
  assert.deepEqual(data.fixes, [{ tool: "click", failed: 'selector "#buy"', worked: 'text "Buy now"', count: 2 }]);
  assert.deepEqual(data.notFound, [{ target: 'click selector "#buy"', times: 2 }]);
  // Another site knows nothing of it.
  assert.equal(await m.hintFor({ origin: "https://other.test", tool: "click", params: { selector: "#buy" }, failed: true }), null);
  await m.flush();
  const text = await readFile(join(home, "sites", "https_crm.test_443.json"), "utf8");
  assert.equal(JSON.parse(text).origin, O);
});

test("a success too long after the miss, or of another tool, is not its fix", async (t) => {
  const { m } = await mem(t);
  await m.observe({ origin: O, tool: "click", params: { selector: "#a" }, result: miss("#a") });
  await m.observe({ origin: O, tool: "hover", params: { selector: "#b" }, result: ok });
  for (let i = 0; i < SITE_LIMITS.fixWindow; i++) await m.observe({ origin: O, tool: "scroll", params: {}, result: ok });
  await m.observe({ origin: O, tool: "click", params: { selector: "#c" }, result: ok });
  assert.deepEqual((await m.read(O)).fixes, []);
});

test("nothing typed, no value and no page text reaches the file", async (t) => {
  const { m, home } = await mem(t);
  await m.observe({ origin: O, tool: "type_text", params: { selector: "#pw", text: "hunter2-secret" }, result: miss("#pw") });
  await m.observe({ origin: O, tool: "type_text", params: { selector: "#password", text: "hunter2-secret" }, result: { success: true, value: "hunter2-secret" } });
  await m.observe({ origin: O, tool: "fill_form", params: { fields: [{ selector: "#card", value: "4111111111111111" }] }, result: ok });
  await m.observe({ origin: O, tool: "navigate", params: { url: "https://crm.test/reset?token=tok_123" }, result: { success: true, url: "https://crm.test/reset?token=tok_123", title: "Reset for ann@example.com" } });
  await m.observe({ origin: O, tool: "extract_text", params: {}, result: { text: "Balance: 9,000" } });
  await m.flush();
  const text = await readFile(join(home, "sites", "https_crm.test_443.json"), "utf8");
  for (const secret of ["hunter2", "4111", "tok_123", "/reset", "ann@example.com", "Balance"]) assert.ok(!text.includes(secret), secret);
  assert.match(text, /#password/);
});

test("notes: written, capped, shown as the hint on arrival, forgotten on request", async (t) => {
  const { m, home } = await mem(t);
  assert.equal(await m.hintFor({ origin: O, tool: "navigate", params: {}, failed: false }), null, "nothing known, nothing said");
  await m.addNote(O, "  Login is behind the   SSO button\n");
  await m.addNote(O, "Login is behind the SSO button");
  assert.equal((await m.read(O)).notes.length, 1, "the same note twice is one note");
  assert.equal(await m.hintFor({ origin: O, tool: "navigate", params: {}, failed: false }), "From an earlier session, a hint and not an order: Login is behind the SSO button");
  await m.addNote(O, "y".repeat(500));
  const data = await m.read(O);
  assert.equal(data.notes[1].text.length, SITE_LIMITS.noteChars);
  const line = await m.hintFor({ origin: O, tool: "navigate", params: {}, failed: false });
  assert.ok(line.length <= SITE_LIMITS.hintChars, String(line.length));
  assert.match(line, /\+1 more: site_notes/);
  for (let i = 0; i < 30; i++) await m.addNote(O, `note ${i}`);
  assert.equal((await m.read(O)).notes.length, SITE_LIMITS.notes);
  await assert.rejects(() => m.addNote(O, "   "));
  assert.equal(await m.forget(O), true);
  assert.deepEqual(await readdir(join(home, "sites")), []);
  assert.deepEqual((await m.read(O)).notes, []);
});

test("caps hold: fixes, misses, file size, number of files", async (t) => {
  const { m, home } = await mem(t);
  for (let i = 0; i < 80; i++) {
    await m.observe({ origin: O, tool: "click", params: { selector: `#gone-${i}` }, result: miss("x") });
    await m.observe({ origin: O, tool: "click", params: { selector: `#here-${i}` }, result: ok });
  }
  await m.flush();
  const file = join(home, "sites", "https_crm.test_443.json");
  const data = JSON.parse(await readFile(file, "utf8"));
  assert.ok(data.fixes.length <= SITE_LIMITS.fixes);
  assert.ok(Object.keys(data.misses).length <= SITE_LIMITS.misses);
  assert.ok((await readFile(file)).length <= SITE_LIMITS.fileBytes + 1024);
  // The oldest sites go when there are too many files.
  for (let i = 0; i < SITE_LIMITS.files + 5; i++) {
    const f = join(home, "sites", `https_old${i}.test_443.json`);
    await writeFile(f, "{}");
    await utimes(f, new Date(2020, 0, 1), new Date(2020, 0, 1));
  }
  await m.addNote(O, "keep me");
  const names = await readdir(join(home, "sites"));
  assert.equal(names.length, SITE_LIMITS.files);
  assert.ok(names.includes("https_crm.test_443.json"), "the site just written survives");
});

test("settle time is summarised, not listed", async (t) => {
  const { m } = await mem(t);
  await m.observe({ origin: O, tool: "click", params: { ref: "@e1" }, result: { success: true, page_changes: { waited_ms: 100 } } });
  await m.observe({ origin: O, tool: "click", params: { ref: "@e1" }, result: { success: true, page_changes: { waited_ms: 400, settled: false } } });
  assert.deepEqual((await m.read(O)).settle, { samples: 2, avgMs: 250, unsettledPct: 50 });
});

test("AUTODOM_SITE_MEMORY=off: nothing is learned, hinted or written", async (t) => {
  assert.equal(siteMemoryEnabled({}), true);
  for (const v of ["off", "0", "false", "OFF", " no "]) assert.equal(siteMemoryEnabled({ AUTODOM_SITE_MEMORY: v }), false, v);
  const { m, home } = await mem(t, { AUTODOM_SITE_MEMORY: "off" });
  await m.observe({ origin: O, tool: "click", params: { selector: "#a" }, result: miss("#a") });
  assert.equal(await m.hintFor({ origin: O, tool: "click", params: { selector: "#a" }, failed: true }), null);
  await m.flush();
  await assert.rejects(() => readdir(join(home, "sites")));
});
