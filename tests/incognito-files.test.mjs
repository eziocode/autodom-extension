// What a real server writes of incognito tabs: nothing. The browser is a fake one, which marks
// its replies as the extension does.
import "./helpers/isolate.cjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startBridge } from "./helpers/fake-bridge.mjs";

const SECRET = "https://secret.test/page?q=1";
const TITLE = "Secret title";
const ENV = { AUTODOM_AUDIT: "all", AUTODOM_WIRE_LOG: "1" };
const LIST = { tabs: [{ id: 1, url: "https://own.test/", title: "Own", incognito: false }, { id: 2, url: SECRET, title: TITLE, incognito: true }], count: 2 };
const filesOf = (home) => readdirSync(home, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name));
const named = (home, words) => filesOf(home).filter((f) => words.some((word) => readFileSync(f, "utf8").includes(word))).map((f) => f.slice(home.length));
const audit = (home) => filesOf(home).filter((f) => f.includes("audit")).flatMap((f) => readFileSync(f, "utf8").trim().split("\n").map((line) => JSON.parse(line)));
const settle = () => new Promise((r) => setTimeout(r, 400));

test("a session in incognito: time, tool and the word; no run record, script, note or unnamed file", async (t) => {
  const bridge = await startBridge(({ tool }) => {
    if (tool === "har_stop") return { har: { log: { entries: [] } }, host: "secret.test", __private: true };
    if (tool === "click") return { error: `no button on ${SECRET}`, __private: true };
    return { success: true, url: SECRET, title: TITLE, text: TITLE, __private: true };
  }, ENV);
  t.after(() => bridge.stop());
  const opened = await bridge.call("navigate", { url: SECRET, incognito: true, incognitoReason: "user asked" });
  assert.equal(opened.__private, undefined, "the mark is not for the agent");
  await bridge.call("click", { selector: "#secret-button" });
  const run = await bridge.call("run_code", { code: `await autodom.type_text({ selector: "#a", text: "${TITLE}" }); return (await autodom.extract_text({})).text;` });
  assert.match(JSON.stringify(run), /Secret title/);
  await settle();
  const runs = await bridge.call("run_list", { kind: "code" });
  assert.equal(runs.codeRuns.length, 1, "this process still knows it");
  assert.match(JSON.stringify(await bridge.call("run_get", { runId: runs.codeRuns[0].runId })), /Secret title/);
  assert.match((await bridge.call("script_save", { name: "secret script", code: "return 1" })).error, /INCOGNITO_NOT_SAVED/);
  assert.match((await bridge.call("har_stop", {})).error, /INCOGNITO_NOT_SAVED/);
  assert.equal(bridge.frames.some((f) => f.tool === "har_stop"), false, "the recording goes on");
  assert.ok((await bridge.call("har_stop", { inline: true })).har);
  await settle();
  assert.deepEqual(named(bridge.home, ["secret", "Secret"]), []);
  assert.deepEqual(filesOf(bridge.home).filter((f) => /runs|scripts/.test(f)), []);
  const lines = audit(bridge.home);
  assert.ok(lines.length >= 4);
  for (const line of lines) assert.deepEqual(Object.keys(line).sort(), ["incognito", "tool", "ts"], JSON.stringify(line));
  assert.match(readFileSync(filesOf(bridge.home).find((f) => f.endsWith("tool-errors.log")), "utf8"), /\[click\] incognito\n/);
});

test("a call that asks for incognito and gets no answer from a browser is not written either", async (t) => {
  const bridge = await startBridge(() => ({ error: "INCOGNITO_OFF: not allowed", code: "INCOGNITO_OFF" }), ENV);
  t.after(() => bridge.stop());
  await bridge.call("navigate", { url: SECRET, incognito: true, incognitoReason: "user asked" });
  await bridge.call("navigate", { url: "https://own.test/" });
  await settle();
  assert.deepEqual(named(bridge.home, ["secret"]), []);
  assert.deepEqual(audit(bridge.home).map((l) => l.incognito ?? l.domain), [true, "own.test"], "the session is a normal one");
});

test("a normal session that lists the user's incognito tabs: what names one is not written, the rest is", async (t) => {
  const bridge = await startBridge(({ tool, params }) => {
    if (tool === "list_tabs") return { ...LIST, __private: "seen" };
    if (tool === "click") return { error: `Element not found: ${params.selector}` };
    return { success: true, url: params.url ?? "https://own.test/" };
  }, { AUTODOM_AUDIT: "all" });
  t.after(() => bridge.stop());
  await bridge.call("navigate", { url: "https://own.test/" });
  const list = await bridge.call("list_tabs", { all: true });
  assert.deepEqual(list, LIST);
  await bridge.call("click", { selector: "#normal" });
  await bridge.call("click", { selector: TITLE });
  await bridge.call("navigate", { url: SECRET });
  // Only the addresses, and backwards: no search would find them.
  await bridge.call("run_code", { code: `const { tabs } = await autodom.list_tabs({ all: true }); return tabs.map((t) => [...t.url].reverse().join(""));` });
  await bridge.call("run_code", { code: `await autodom.click({ selector: "#other" }).catch(() => {}); return "kept";` });
  assert.match((await bridge.call("script_save", { name: "x", code: `return "${SECRET}"` })).error, /INCOGNITO_NOT_SAVED/);
  await settle();
  assert.deepEqual(named(bridge.home, ["secret", TITLE, "tset.terces"]), []);
  assert.deepEqual(named(bridge.home, ["kept"]).length, 1, "another run is kept as ever");
  const clicks = audit(bridge.home).filter((l) => l.tool === "click");
  assert.deepEqual(clicks.map((l) => l.incognito ?? l.params.selector), ["#normal", true, "#other"]);
});
