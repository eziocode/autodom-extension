// The pure half of step snapshots (extension/background/step-trail.js): which
// calls get a frame, what a frame is allowed to say about the step, and the
// bounded queue / step counters.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(resolve(here, "../extension/background/step-trail.js"), "utf8");
const ctx = { URL, console };
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(src, ctx);
const ST = ctx.AutoDOMStepTrail;
const plain = (v) => JSON.parse(JSON.stringify(v));

const bridge = { origin: "bridge", clientId: "mcp_0123456789abcdef", tabId: 4 };
const ON = { stepCapture: "owned" };

test("shouldCapture: actions from an MCP client, when the flag is on", () => {
  assert.equal(ST.shouldCapture("click", bridge, ON, true), true);
  assert.equal(ST.shouldCapture("navigate", bridge, ON, false), true, "navigate is not observed but is an action");
  for (const t of ["scroll", "upload_file", "open_new_tab", "evaluate_script", "execute_code"]) {
    assert.equal(ST.shouldCapture(t, bridge, ON, false), true, t);
  }
  assert.equal(ST.shouldCapture("get_page_info", bridge, ON, false), false, "reads are not actions");
  assert.equal(ST.shouldCapture("take_snapshot", bridge, ON, false), false);
});

test("shouldCapture: never for the tools that would capture themselves or end the session", () => {
  for (const t of ["take_screenshot", "step_trail", "finish_session", "take_snapshot"]) {
    assert.equal(ST.shouldCapture(t, bridge, ON, true), false, t);
  }
});

test("shouldCapture: off means off, and only MCP clients have a session", () => {
  assert.equal(ST.shouldCapture("click", bridge, { stepCapture: "off" }, true), false);
  assert.equal(ST.shouldCapture("click", bridge, {}, true), false);
  assert.equal(ST.shouldCapture("click", bridge, null, true), false);
  assert.equal(ST.shouldCapture("click", bridge, { stepCapture: "all" }, true), true);
  assert.equal(ST.shouldCapture("click", { ...bridge, origin: "panel" }, ON, true), false, "the chat panel has no client session");
  assert.equal(ST.shouldCapture("click", { ...bridge, origin: "agent" }, ON, true), false);
  assert.equal(ST.shouldCapture("click", { origin: "bridge", tabId: 4 }, ON, true), false, "no clientId, no session");
  assert.equal(ST.shouldCapture("click", null, ON, true), false);
});

test("sanitizeUrl drops query and fragment", () => {
  assert.equal(ST.sanitizeUrl("https://crm.test/lead/7?token=SECRET&x=1#top"), "https://crm.test/lead/7");
  assert.equal(ST.sanitizeUrl("http://localhost:8765/a.html?x=1"), "http://localhost:8765/a.html");
  assert.equal(ST.sanitizeUrl("garbage?secret=1#x"), "garbage");
  assert.equal(ST.sanitizeUrl(undefined), "");
  assert.equal(ST.sanitizeUrl("chrome://extensions/?id=abc"), "chrome://extensions/");
});

test("summarizeTarget: where it acted, never what was typed", () => {
  const s = (tool, p) => ST.summarizeTarget(tool, p);
  assert.equal(s("click", { selector: "#save" }), "#save");
  assert.equal(s("click", { ref: "@e12" }), "@e12");
  assert.equal(s("click_by_index", { index: 7 }), "#7");
  assert.equal(s("click_at_coordinates", { x: 120.4, y: 60.6 }), "(120,61)");
  assert.equal(s("type_text", { selector: "input[name=pw]", text: "hunter2" }), "input[name=pw]");
  assert.equal(s("type_by_index", { index: 3, text: "hunter2" }), "#3");
  assert.equal(s("type_text", { text: "hunter2" }), "text", "no selector: say only that text was involved");
  assert.equal(s("select_option", { selector: "#stage", value: "secret-stage" }), "#stage");
  assert.equal(s("fill_form", { fields: [{ selector: "#a", value: "x" }, { selector: "#b", value: "y" }] }), "2 fields");
  assert.equal(s("fill_form", { fields: [{ selector: "#a", value: "x" }] }), "1 field");
  assert.equal(s("evaluate_script", { script: "document.cookie" }), "script");
  assert.equal(s("execute_code", { code: "fetch('/x?token=1')" }), "script");
  assert.equal(s("click", { text: "john.doe@example.com" }), "text", "a text match is not recorded");
});

test("summarizeTarget: key names yes, typed characters no", () => {
  assert.equal(ST.summarizeTarget("press_key", { key: "Enter" }), "Enter");
  assert.equal(ST.summarizeTarget("press_key", { key: "Control+A" }), "Control+A");
  assert.equal(ST.summarizeTarget("press_key", { key: "p" }), "key", "one character may be part of a password typed key by key");
});

test("summarizeTarget: urls lose their query, drags show both ends, long labels are cut", () => {
  assert.equal(ST.summarizeTarget("navigate", { url: "https://x.test/p?token=SECRET" }), "https://x.test/p");
  assert.equal(ST.summarizeTarget("navigate", { action: "back" }), "back");
  assert.equal(ST.summarizeTarget("open_new_tab", { url: "https://x.test/?a=1" }), "https://x.test/");
  assert.equal(ST.summarizeTarget("drag_and_drop", { sourceSelector: ".handle", deltaY: -80 }), ".handle → Δ(0,-80)");
  assert.equal(ST.summarizeTarget("drag_and_drop", { sourceRef: "@e1", targetSelector: ".slot" }), "@e1 → .slot");
  assert.equal(ST.summarizeTarget("drag_and_drop", { sourceX: 1, sourceY: 2, targetX: 3, targetY: 4 }), "(1,2) → (3,4)");
  assert.equal(ST.summarizeTarget("scroll", { direction: "down" }), "down");
  assert.ok(ST.summarizeTarget("click", { selector: "x".repeat(900) }).length <= 200);
  assert.equal(ST.summarizeTarget("click", null), "");
});

test("buildFrame: the STEP_FRAME the server stores", () => {
  const f = ST.buildFrame({
    clientId: "mcp_aa",
    n: 3,
    tool: "type_text",
    params: { selector: "#pw", text: "hunter2" },
    result: { success: true, step: 3 },
    tab: { id: 9, url: "https://crm.test/login?next=%2Fa#x", title: "Sign in" },
    snap: { data: "AAAA", w: 480, h: 300 },
    max: 200,
    now: () => 1234,
  });
  assert.deepEqual(plain(f), {
    type: "STEP_FRAME",
    incognito: false,
    clientId: "mcp_aa",
    n: 3,
    tool: "type_text",
    target: "#pw",
    ok: true,
    ts: 1234,
    tabId: 9,
    url: "https://crm.test/login",
    title: "Sign in",
    w: 480,
    h: 300,
    mime: "image/jpeg",
    data: "AAAA",
    max: 200,
  });
  assert.equal(JSON.stringify(f).includes("hunter2"), false);
  assert.equal(JSON.stringify(f).includes("next="), false);
});

test("buildFrame: failures are marked, titles are bounded", () => {
  const base = { clientId: "c", n: 1, tool: "click", params: {}, tab: { id: 1, url: "https://a.test/", title: "t".repeat(500) }, snap: { data: "AA", w: 1, h: 1 }, max: 10 };
  assert.equal(ST.buildFrame({ ...base, result: { error: "Element not found" } }).ok, false);
  assert.equal(ST.buildFrame({ ...base, result: { success: false } }).ok, false);
  assert.equal(ST.buildFrame({ ...base, result: { ok: false, executed: 2, results: [{ result: { ok: true } }, { result: { ok: false } }] } }).ok, false, "a batch with a failed step");
  assert.equal(ST.buildFrame({ ...base, result: { action: "back", loaded: false, note: "It is not known" } }).ok, false);
  assert.equal(ST.buildFrame({ ...base, result: { success: true, action: "back", loaded: false } }).ok, true);
  assert.equal(ST.buildFrame({ ...base, result: { success: true } }).ok, true);
  assert.equal(ST.buildFrame({ ...base, result: {} }).title.length, 120);
  assert.equal(ST.buildFrame({ ...base, result: {}, tab: null }).tabId, null);
});

test("queue: bounded, the oldest frame is the one dropped", () => {
  const q = ST.createQueue(3);
  for (let i = 1; i <= 5; i++) q.push({ clientId: "a", n: i });
  assert.equal(q.length, 3);
  assert.equal(q.shift().n, 3);
  assert.equal(q.shift().n, 4);
  assert.equal(q.shift().n, 5);
  assert.equal(q.shift(), undefined);
  assert.equal(q.push({ n: 1 }), 0);
});

test("queue: dropClient removes only that client's frames; clear empties", () => {
  const q = ST.createQueue(8);
  q.push({ clientId: "a", n: 1 });
  q.push({ clientId: "b", n: 1 });
  q.push({ clientId: "a", n: 2 });
  assert.equal(q.dropClient("a"), 2);
  assert.equal(q.length, 1);
  assert.equal(q.shift().clientId, "b");
  q.push({ clientId: "a", n: 9 });
  q.clear();
  assert.equal(q.length, 0);
});

test("seq: per client, survives a restart through snapshot/seed, never goes backwards", () => {
  const a = ST.createSeq();
  assert.equal(a.next("c1"), 1);
  assert.equal(a.next("c1"), 2);
  assert.equal(a.next("c2"), 1);
  const saved = plain(a.snapshot());
  assert.deepEqual(saved, { c1: 2, c2: 1 });
  const b = ST.createSeq();
  b.seed(saved);
  assert.equal(b.next("c1"), 3, "a restarted worker continues instead of overwriting frame 1");
  b.seed({ c1: 1 });
  assert.equal(b.peek("c1"), 3, "seeding an older number does not rewind");
  b.seed({ c3: "x", c4: -1, c5: 1.5 });
  assert.equal(b.peek("c3"), 0);
  assert.equal(b.peek("c4"), 0);
  assert.equal(b.peek("c5"), 0);
  b.seed(null);
  b.drop("c1");
  assert.equal(b.next("c1"), 1, "a new session starts again at 1");
  assert.deepEqual(plain(b.clients().sort()), ["c1", "c2"]);
  b.clear();
  assert.deepEqual(plain(b.clients()), []);
});

test("sanitizeUrl keeps only the scheme of a URL that is not an address: its body is content", () => {
  const u = ST.sanitizeUrl;
  assert.equal(u("data:text/html,<input value=secret>?a=1#f"), "data:…");
  assert.equal(u("javascript:alert(document.cookie)"), "javascript:…");
  assert.equal(u("blob:https://crm.test/3f5d-uuid"), "blob:…");
  assert.equal(u("mailto:jane@example.com?subject=salary"), "mailto:…");
  assert.equal(u("tel:+15551234567"), "tel:…");
  assert.equal(u("view-source:https://crm.test/a?t=1"), "view-source:…");
  assert.equal(u("about:blank"), "about:blank");
  assert.equal(u("file:///Users/jane/notes.txt?x=1"), "file:///Users/jane/notes.txt");
  assert.equal(u("chrome-extension://abcdef/popup.html?x=1#y"), "chrome-extension://abcdef/popup.html");
  assert.equal(u("ftp://files.test/a/b?token=1"), "ftp://files.test/a/b");
  // unparseable but obviously a scheme
  assert.equal(u("javascript:alert(1)//"), "javascript:…");
  assert.equal(u("DATA:text/plain,hello"), "data:…");
});

test("sanitizeUrl is bounded", () => {
  const long = "https://crm.test/" + "a".repeat(2000) + "?q=1";
  assert.ok(ST.sanitizeUrl(long).length <= 300);
  assert.ok(ST.sanitizeUrl("x".repeat(5000)).length <= 300);
});

test("a data: or javascript: page never reaches a frame, in the url or the target", () => {
  const tab = { id: 1, url: "data:text/html,<input value=hunter2>", title: "t" };
  const f = ST.buildFrame({ clientId: "c", n: 1, tool: "navigate", params: { url: "javascript:fetch('/x?token=SECRET')" }, result: {}, tab, snap: { data: "AA", w: 1, h: 1 }, max: 10 });
  assert.equal(f.url, "data:…");
  assert.equal(f.target, "javascript:…");
  assert.equal(JSON.stringify(f).includes("hunter2"), false);
  assert.equal(JSON.stringify(f).includes("SECRET"), false);
});

test("shouldCapture skips the chat panel's and scheduled scripts' client ids: nobody can read their frames", () => {
  assert.equal(ST.shouldCapture("click", { origin: "bridge", clientId: "mcp_0123456789abcdef:chat" }, ON, true), false);
  assert.equal(ST.shouldCapture("click", { origin: "bridge", clientId: "mcp_0123456789abcdef:script:4" }, ON, true), false);
  assert.equal(ST.shouldCapture("click", { origin: "bridge", clientId: "mcp_0123456789abcdef" }, ON, true), true);
});
